import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { normalizePhone } from '@drscent/shared';
import {
  type AccountPresence,
  type ChatPresence,
  WhatsAppProviderError,
  type DownloadedMedia,
  type SendVoiceInput,
  type IdentityKind,
  type InboundMessageType,
  type MediaDescriptor,
  type NormalizedEvent,
  type NormalizedInboundMessage,
  type SendMediaInput,
  type SendResult,
  type SendTextInput,
  type SessionSnapshot,
  type WebhookConfig,
  type WebhookVerificationInput,
  type WhatsAppProviderKind,
  type WhatsAppSessionState,
  type MessageCappingState,
  type ReachoutTimelockState,
} from '../../types';
import type { WhatsAppProvider } from '../../interfaces/whatsapp-provider.interface';
import { classifyWhatsAppRestriction } from '../../errors';
import { wahaEventEnvelopeSchema, wahaMessageSchema, wahaSendResponseSchema, wahaSessionSchema } from './waha.schemas';

export interface WahaProviderOptions {
  baseUrl: string;
  apiKey: string;
  /** HMAC key configured on the WAHA webhook (same value we verify against). */
  webhookSecret?: string;
  /** Per-request timeout in ms. */
  timeoutMs?: number;
}

const STATE_MAP: Record<string, WhatsAppSessionState> = {
  STOPPED: 'STOPPED',
  STARTING: 'STARTING',
  SCAN_QR_CODE: 'SCAN_QR',
  PASSKEY_REQUIRED: 'PASSKEY_REQUIRED',
  PASSKEY_CONFIRMATION_REQUIRED: 'PASSKEY_CONFIRMATION_REQUIRED',
  WORKING: 'WORKING',
  FAILED: 'FAILED',
};

export class WahaProvider implements WhatsAppProvider {
  readonly kind: WhatsAppProviderKind = 'WAHA';
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly webhookSecret: string | undefined;
  private readonly timeoutMs: number;
  /** Set once the engine answers 501/400 - stops us re-probing a capability that cannot work. */
  private chatPresenceUnsupported = false;

  constructor(options: WahaProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.apiKey = options.apiKey;
    this.webhookSecret = options.webhookSecret;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  // ---------------------------------------------------------------- inbound

  /**
   * HMAC-SHA512 over the RAW body, delivered in `X-Webhook-Hmac` together with
   * `X-Webhook-Hmac-Algorithm: sha512`. Fails closed: no secret or no header
   * means "not from WAHA".
   */
  verifyWebhook({ headers, rawBody }: WebhookVerificationInput): boolean {
    if (!this.webhookSecret) return false;
    const header = pickHeader(headers, 'x-webhook-hmac');
    const algorithm = pickHeader(headers, 'x-webhook-hmac-algorithm') ?? 'sha512';
    if (!header || algorithm.toLowerCase() !== 'sha512') return false;
    if (rawBody.length === 0) return false;

    const expected = createHmac('sha512', this.webhookSecret).update(rawBody).digest('hex');
    const a = Buffer.from(expected, 'utf8');
    const b = Buffer.from(header.toLowerCase(), 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  }

  parseWebhook(rawBody: Buffer): NormalizedEvent {
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new WhatsAppProviderError('Webhook body is not valid JSON', 'INVALID_PAYLOAD', false, 400);
    }

    const parsed = wahaEventEnvelopeSchema.safeParse(json);
    if (!parsed.success) {
      throw new WhatsAppProviderError(
        `Unrecognized WAHA payload: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
        'INVALID_PAYLOAD',
        false,
        400,
      );
    }
    const env = parsed.data;
    const dedupeKey = env.id ? `waha:${env.id}` : `waha:sha256:${createHash('sha256').update(rawBody).digest('hex')}`;
    const occurredAt = toDate(env.timestamp) ?? new Date();

    if (env.event === 'message' || env.event === 'message.any') {
      const msg = wahaMessageSchema.safeParse(env.payload);
      if (!msg.success) {
        throw new WhatsAppProviderError('message payload is malformed', 'INVALID_PAYLOAD', false, 400);
      }
      return {
        kind: 'message',
        sessionExternalId: env.session,
        dedupeKey,
        occurredAt,
        message: this.normalizeMessage(msg.data, env.session),
      };
    }

    if (env.event === 'session.status') {
      const payload = env.payload as { status?: unknown; name?: unknown; data?: unknown };
      const raw = payload.status;
      const rawState = typeof raw === 'string' ? raw : 'UNKNOWN';
      const me = env.payload as { data?: { me?: { id?: string } } };
      const phone = me?.data?.me?.id ? normalizePhone(me.data.me.id)?.digits ?? null : null;
      // WORKING events may carry WhatsApp's restriction/capping state in `data`
      // (WAHA docs: Reachout Timelock / Message Capping).
      const data = payload.data && typeof payload.data === 'object' ? (payload.data as Record<string, unknown>) : {};
      const reachoutTimelock = parseTimelock(data.reachoutTimelock);
      const messageCapping = parseCapping(data.messageCapping);
      return {
        kind: 'session_status',
        sessionExternalId: env.session,
        dedupeKey,
        occurredAt,
        state: STATE_MAP[rawState] ?? 'UNKNOWN',
        rawState,
        phoneNumber: phone,
        ...(reachoutTimelock ? { reachoutTimelock } : {}),
        ...(messageCapping ? { messageCapping } : {}),
      };
    }

    if (env.event === 'message.ack') {
      const ack = (env.payload as { ack?: unknown }).ack;
      const id = (env.payload as { id?: unknown }).id;
      return {
        kind: 'message_ack',
        sessionExternalId: env.session,
        dedupeKey,
        occurredAt,
        messageExternalId: typeof id === 'string' ? id : null,
        ack: typeof ack === 'number' ? ack : null,
      };
    }

    return { kind: 'ignored', sessionExternalId: env.session, dedupeKey, occurredAt, eventName: env.event };
  }

  private normalizeMessage(msg: unknown, session: string): NormalizedInboundMessage {
    const m = wahaMessageSchema.parse(msg);
    const chatId = m.from ?? m.to ?? '';
    const { kind, digits } = identify(chatId);

    const media: MediaDescriptor | null = m.media
      ? {
          url: m.media.url ?? null,
          mimetype: m.media.mimetype ?? null,
          filename: m.media.filename ?? null,
          error: m.media.error ? String(m.media.error) : null,
        }
      : null;

    return {
      externalId: m.id,
      sessionExternalId: session,
      chatId,
      fromMe: m.fromMe ?? false,
      identityKind: kind,
      senderPhoneDigits: digits,
      senderIdentity: chatId,
      text: m.body ?? null,
      hasMedia: m.hasMedia ?? false,
      media,
      type: classify(m.type, media),
      occurredAt: toDate(m.timestamp) ?? new Date(),
    };
  }

  // --------------------------------------------------------------- outbound

  async sendMessage(input: SendTextInput): Promise<SendResult> {
    const body: Record<string, unknown> = { session: input.session, chatId: input.chatId, text: input.text };
    if (input.replyTo) body.reply_to = input.replyTo;
    return this.parseSend(await this.request('POST', '/api/sendText', body));
  }

  async sendMedia(input: SendMediaInput): Promise<SendResult> {
    const file: Record<string, unknown> = {};
    if (input.url) file.url = input.url;
    if (input.base64) {
      file.data = input.base64;
      file.mimetype = input.mimetype ?? 'application/octet-stream';
      if (input.filename) file.filename = input.filename;
    }
    const isImage = (input.mimetype ?? '').startsWith('image/');
    const path = isImage ? '/api/sendImage' : '/api/sendFile';
    const body: Record<string, unknown> = {
      session: input.session,
      chatId: input.chatId,
      file,
      caption: input.caption ?? '',
    };
    return this.parseSend(await this.request('POST', path, body));
  }

  async markMessageAsRead(input: { session: string; chatId: string; messageId: string }): Promise<void> {
    await this.request('POST', '/api/sendSeen', { session: input.session, chatId: input.chatId });
  }

  /**
   * Sends a real voice note. WAHA converts/proxies the file and WhatsApp shows it as a
   * playable audio message - the format has to be OGG/Opus, which the media service
   * produces with ffmpeg.
   */
  async sendVoice(input: SendVoiceInput): Promise<SendResult> {
    return this.parseSend(
      await this.request('POST', '/api/sendVoice', {
        session: input.session,
        chatId: input.chatId,
        file: { data: input.base64, mimetype: input.mimetype },
      }),
    );
  }

  /**
   * Downloads an inbound attachment. The webhook gives an absolute URL
   * (`/api/files/{session}/{file}`) that points at the WAHA container; from the host the
   * same path is reachable on the published port, so we fetch it with the API key.
   */
  async downloadMedia(session: string, url: string): Promise<DownloadedMedia> {
    let target = url;
    // WAHA advertises localhost:3010 from inside the container - rewrite to our base URL.
    if (!url.startsWith(this.baseUrl)) {
      const path = url.replace(/^https?:\/\/[^/]+/, '');
      target = `${this.baseUrl}${path}`;
    }
    const response = await fetch(target, {
      headers: { 'X-Api-Key': this.apiKey },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) {
      throw new WhatsAppProviderError(`Media download failed (${response.status})`, 'PROVIDER_ERROR', response.status >= 500, response.status);
    }
    const mimetype = response.headers.get('content-type') ?? 'application/octet-stream';
    return { bytes: Buffer.from(await response.arrayBuffer()), mimetype };
  }

  // --------------------------------------------------------------- presence

  /**
   * Account-level presence. WAHA accepts `{presence}` with no chatId and it is the
   * only form WEBJS implements (measured: 201, and `/api/sessions` flips to
   * `presence: "online"`). WhatsApp drops it again when the device goes idle, so
   * callers must refresh it - see PresenceService.
   */
  async setPresence(session: string, presence: AccountPresence): Promise<void> {
    await this.request('POST', `/api/${encodeURIComponent(session)}/presence`, { presence });
  }

  supportsChatPresence(): boolean {
    return !this.chatPresenceUnsupported;
  }

  /**
   * `/api/version` reports the engine. Measured: WEBJS has no chat presence (501 on
   * 'composing'), NOWEB does. Probing at boot makes the platform report the truth
   * instead of promising a typing bubble it cannot draw.
   */
  async detectCapabilities(): Promise<{ engine: string; chatPresence: boolean }> {
    try {
      const raw = (await this.request('GET', '/api/version')) as { engine?: unknown };
      const engine = typeof raw.engine === 'string' ? raw.engine : 'UNKNOWN';
      if (engine.toUpperCase() === 'WEBJS') this.chatPresenceUnsupported = true;
      return { engine, chatPresence: !this.chatPresenceUnsupported };
    } catch {
      return { engine: 'UNKNOWN', chatPresence: this.supportsChatPresence() };
    }
  }

  /**
   * Typing bubble. The value is `typing` - WAHA answers 501 "engine doesn't support
   * 'composing' presence" for WhatsApp's internal name (measured on both WEBJS and
   * NOWEB), and 201 for `typing` on NOWEB. The first 501 is remembered so we stop
   * paying for a request that cannot work, and it is never an error for the caller:
   * a missing bubble must not break a reply.
   */
  async sendChatPresence(session: string, chatId: string, presence: ChatPresence): Promise<boolean> {
    if (this.chatPresenceUnsupported) return false;
    try {
      await this.request('POST', `/api/${encodeURIComponent(session)}/presence`, { chatId, presence });
      return true;
    } catch (err) {
      if (err instanceof WhatsAppProviderError && (err.providerStatus === 501 || err.providerStatus === 400)) {
        this.chatPresenceUnsupported = true;
      }
      return false;
    }
  }

  // ---------------------------------------------------------------- sessions

  async listSessions(): Promise<SessionSnapshot[]> {
    const raw = await this.request('GET', '/api/sessions');
    if (!Array.isArray(raw)) return [];
    return raw.map((s) => this.toSnapshot(s));
  }

  /**
   * WAHA exposes WhatsApp's own LID -> phone mapping. Not every build has it (it 404s
   * on older ones), and a missing mapping is not an error: we simply stay unverified.
   */
  async resolveLidIdentity(session: string, lid: string): Promise<{ phoneDigits: string | null }> {
    try {
      const raw = await this.request('GET', `/api/${encodeURIComponent(session)}/lids/${encodeURIComponent(lid)}`);
      const pn = raw && typeof raw === 'object' ? (raw as { pn?: unknown }).pn : null;
      const digits = typeof pn === 'string' ? pn.replace(/\D/g, '') : '';
      // Never treat a short/garbage match as an identity: stay unverified instead.
      return { phoneDigits: digits.length >= 8 && digits.length <= 15 ? digits : null };
    } catch {
      // 404 on builds without the endpoint, or the LID genuinely cannot be mapped.
      return { phoneDigits: null };
    }
  }

  async getSessionInformation(session: string): Promise<SessionSnapshot> {
    return this.toSnapshot(await this.request('GET', `/api/sessions/${encodeURIComponent(session)}`));
  }

  async getConnectionStatus(session: string): Promise<SessionSnapshot> {
    return this.getSessionInformation(session);
  }

  async startSession(session: string): Promise<SessionSnapshot> {
    await this.request('POST', `/api/sessions/${encodeURIComponent(session)}/start`, {});
    return this.getSessionInformation(session);
  }

  async stopSession(session: string): Promise<SessionSnapshot> {
    await this.request('POST', `/api/sessions/${encodeURIComponent(session)}/stop`, {});
    return this.getSessionInformation(session);
  }

  /**
   * Reachout timelock (463). WhatsApp does not always push changes, so this is the
   * authoritative on-demand read (WAHA docs: GET /api/sessions/{session}/timelock).
   * Null when the build does not expose the endpoint - never an error.
   */
  async getReachoutTimelock(session: string): Promise<ReachoutTimelockState | null> {
    try {
      return parseTimelock(await this.request('GET', `/api/sessions/${encodeURIComponent(session)}/timelock`));
    } catch {
      return null;
    }
  }

  /** Message capping (475): GET /api/sessions/{session}/capping. Null when unsupported. */
  async getMessageCapping(session: string): Promise<MessageCappingState | null> {
    try {
      return parseCapping(await this.request('GET', `/api/sessions/${encodeURIComponent(session)}/capping`));
    } catch {
      return null;
    }
  }

  /** Creates or updates the session config; keeps the session running. */
  async updateWebhookConfig(session: string, config: WebhookConfig): Promise<void> {
    const webhook: Record<string, unknown> = { url: config.url, events: config.events };
    if (config.hmacKey) webhook.hmac = { key: config.hmacKey };
    webhook.retries = { policy: 'exponential', delaySeconds: 2, attempts: 8 };
    webhook.customHeaders = [{ name: 'X-Platform', value: 'drscent-ai' }];

    // WAHA updates an existing session with PUT (POST returns
    // "Session already exists. Use PUT to update it." - the docs table says POST).
    await this.request('PUT', `/api/sessions/${encodeURIComponent(session)}`, {
      name: session,
      config: { webhooks: [webhook], metadata: { platform: 'drscent-ai' } },
    });
  }

  // ----------------------------------------------------------------- helpers

  private toSnapshot(rawInput: unknown): SessionSnapshot {
    const s = wahaSessionSchema.parse(rawInput);
    const meId = s.me?.id ?? null;
    return {
      externalId: s.name,
      rawState: s.status,
      state: STATE_MAP[s.status] ?? 'UNKNOWN',
      phoneNumber: meId ? normalizePhone(meId)?.e164 ?? null : null,
      pushName: s.me?.pushName ?? null,
    };
  }

  private parseSend(raw: unknown): SendResult {
    const parsed = wahaSendResponseSchema.safeParse(raw);
    if (!parsed.success) return { providerMessageId: null, timestamp: null };

    // NOWEB: { key: { remoteJid, fromMe, id }, messageTimestamp, status }
    // The id the provider later echoes back as `message.any` is
    // "<fromMe>_<chatId>_<id>", and the echo uses @c.us where NOWEB says
    // @s.whatsapp.net - both have to be normalised or dedupe never matches.
    const key = parsed.data.key;
    if (key?.id) {
      const jid = (key.remoteJid ?? '').replace(/@s\.whatsapp\.net$/i, '@c.us');
      const ts = parsed.data.messageTimestamp;
      return {
        providerMessageId: jid ? `${key.fromMe ? 'true' : 'false'}_${jid}_${key.id}` : key.id,
        timestamp: typeof ts === 'number' ? ts : ts ? Number(ts) || null : null,
      };
    }

    const id = parsed.data.id;
    const providerMessageId =
      typeof id === 'string'
        ? id
        : id?._serialized ??
          (id?.id ? `${id.fromMe ? 'true' : 'false'}_${id.remote ?? ''}_${id.id}` : null);

    const ts = parsed.data.timestamp ?? parsed.data.t;
    return {
      providerMessageId,
      timestamp: typeof ts === 'number' ? ts : ts ? Number(ts) || null : null,
    };
  }

  private async request(method: string, path: string, body?: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', 'X-Api-Key': this.apiKey },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Network/timeout: retryable - the caller may back off.
      throw new WhatsAppProviderError(
        `WAHA request failed (${method} ${path}): ${err instanceof Error ? err.message : String(err)}`,
        'PROVIDER_UNREACHABLE',
        true,
      );
    }

    const text = await response.text();
    const payload = text ? safeJson(text) : null;

    if (!response.ok) {
      const message =
        payload && typeof payload === 'object' && 'message' in payload
          ? String((payload as { message: unknown }).message)
          : text.slice(0, 200) || response.statusText;
      // 463 / 475 / capping warnings get their own code so the dispatcher can pause
      // outreach without restarting a healthy session (WAHA docs: "do NOT restart").
      const restriction =
        classifyWhatsAppRestriction(message) ?? classifyWhatsAppRestriction(text.slice(0, 1000));
      throw new WhatsAppProviderError(
        `WAHA ${method} ${path} -> ${response.status}: ${message}`,
        restriction ?? (response.status === 401 || response.status === 403 ? 'PROVIDER_UNAUTHORIZED' : 'PROVIDER_ERROR'),
        // A restriction is a state, not a transient fault: retrying the same send is useless.
        response.status >= 500 && !restriction,
        response.status,
      );
    }
    return payload ?? {};
  }
}

/** Parses WAHA's timelock payload (`{enforcementType, isActive, timeEnforcementEnds}`). */
function parseTimelock(raw: unknown): ReachoutTimelockState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.isActive !== 'boolean') return null;
  const ends =
    typeof r.timeEnforcementEnds === 'number' && Number.isFinite(r.timeEnforcementEnds)
      ? r.timeEnforcementEnds
      : null;
  return {
    enforcementType: typeof r.enforcementType === 'string' ? r.enforcementType : null,
    isActive: r.isActive,
    timeEnforcementEnds: ends,
  };
}

/** Parses WAHA's capping payload (`{cappingStatus, totalQuota, usedQuota, cycleStart, cycleEnd}`). */
function parseCapping(raw: unknown): MessageCappingState | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.cappingStatus !== 'string') return null;
  const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
  return {
    cappingStatus: r.cappingStatus,
    totalQuota: num(r.totalQuota),
    usedQuota: num(r.usedQuota),
    cycleStart: num(r.cycleStart),
    cycleEnd: num(r.cycleEnd),
  };
}

function pickHeader(headers: Record<string, string | string[] | undefined>, name: string): string | null {
  const direct = headers[name] ?? headers[name.toLowerCase()];
  const value = Array.isArray(direct) ? direct[0] : direct;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toDate(value: unknown): Date | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // WAHA sends milliseconds on the envelope and seconds on messages.
    return new Date(value > 1e12 ? value : value * 1000);
  }
  if (typeof value === 'string' && value) {
    const n = Number(value);
    if (Number.isFinite(n)) return new Date(n > 1e12 ? n : n * 1000);
  }
  return null;
}

/** Chat id -> (identity kind, E.164 digits when it is a phone). */
export function identify(chatId: string): { kind: IdentityKind; digits: string | null } {
  const id = (chatId ?? '').trim().toLowerCase();
  if (!id) return { kind: 'UNKNOWN', digits: null };
  if (id.endsWith('@lid')) return { kind: 'LID', digits: null };
  if (id.endsWith('@g.us')) return { kind: 'GROUP', digits: null };
  if (id === 'status@broadcast' || id.endsWith('@broadcast')) return { kind: 'BROADCAST', digits: null };
  if (id.endsWith('@c.us') || id.endsWith('@s.whatsapp.net')) {
    const normalized = normalizePhone(id);
    return normalized ? { kind: 'PHONE', digits: normalized.digits } : { kind: 'UNKNOWN', digits: null };
  }
  const normalized = normalizePhone(id);
  return normalized ? { kind: 'PHONE', digits: normalized.digits } : { kind: 'UNKNOWN', digits: null };
}

function classify(type: string | undefined, media: MediaDescriptor | null): InboundMessageType {
  if (type === 'location') return 'LOCATION';
  if (!media) return 'TEXT';
  const mime = media.mimetype ?? '';
  if (mime.startsWith('image/')) return mime.includes('webp') ? 'STICKER' : 'IMAGE';
  if (mime.startsWith('video/')) return 'VIDEO';
  if (mime.startsWith('audio/')) return 'AUDIO';
  if (mime) return 'DOCUMENT';
  return 'UNKNOWN';
}
