/** Provider-neutral WhatsApp types. Nothing here may leak a vendor payload shape. */

export type WhatsAppProviderKind = 'WAHA' | 'META_CLOUD';

/** Normalized session status (WAHA's SCAN_QR_CODE is mapped to SCAN_QR here). */
export type WhatsAppSessionState =
  | 'STOPPED'
  | 'STARTING'
  | 'SCAN_QR'
  | 'PASSKEY_REQUIRED'
  | 'PASSKEY_CONFIRMATION_REQUIRED'
  | 'WORKING'
  | 'FAILED'
  | 'UNKNOWN';

export type IdentityKind = 'PHONE' | 'LID' | 'GROUP' | 'BROADCAST' | 'UNKNOWN';

export type InboundMessageType =
  | 'TEXT'
  | 'IMAGE'
  | 'VIDEO'
  | 'AUDIO'
  | 'DOCUMENT'
  | 'LOCATION'
  | 'STICKER'
  | 'UNKNOWN';

export interface MediaDescriptor {
  url: string | null;
  mimetype: string | null;
  filename: string | null;
  error: string | null;
}

export interface NormalizedInboundMessage {
  /** Provider message id - the idempotency key for Message rows. */
  externalId: string;
  sessionExternalId: string;
  /** Chat the message belongs to (may be a @lid privacy id). */
  chatId: string;
  /** True when the message was sent by the WhatsApp account itself. */
  fromMe: boolean;
  identityKind: IdentityKind;
  /** E.164 digits when the sender is resolvable to a phone number, else null. */
  senderPhoneDigits: string | null;
  /** Raw provider identity string, kept for audits (never used for authorization). */
  senderIdentity: string;
  text: string | null;
  hasMedia: boolean;
  media: MediaDescriptor | null;
  type: InboundMessageType;
  occurredAt: Date;
}

export interface SessionSnapshot {
  externalId: string;
  state: WhatsAppSessionState;
  rawState: string;
  phoneNumber: string | null;
  pushName: string | null;
}

/** WhatsApp's reachout-timelock state (error 463 while sending to new contacts). */
export interface ReachoutTimelockState {
  enforcementType: string | null;
  isActive: boolean;
  /** Unix seconds when the restriction ends, when WhatsApp reports it. */
  timeEnforcementEnds: number | null;
}

/** WhatsApp's per-cycle new-contact quota state (error 475 when CAPPED). */
export interface MessageCappingState {
  /** NONE | FIRST_WARNING | SECOND_WARNING | CAPPED (open set - WhatsApp may add values). */
  cappingStatus: string;
  totalQuota: number | null;
  usedQuota: number | null;
  cycleStart: number | null;
  cycleEnd: number | null;
}

export type NormalizedEvent =
  | {
      kind: 'message';
      sessionExternalId: string;
      dedupeKey: string;
      occurredAt: Date;
      message: NormalizedInboundMessage;
    }
  | {
      kind: 'session_status';
      sessionExternalId: string;
      dedupeKey: string;
      occurredAt: Date;
      state: WhatsAppSessionState;
      rawState: string;
      phoneNumber: string | null;
      /** Carried on WORKING events when WhatsApp reports a restriction/capping state. */
      reachoutTimelock?: ReachoutTimelockState | null;
      messageCapping?: MessageCappingState | null;
    }
  | {
      kind: 'message_ack';
      sessionExternalId: string;
      dedupeKey: string;
      occurredAt: Date;
      messageExternalId: string | null;
      ack: number | null;
    }
  | {
      kind: 'ignored';
      sessionExternalId: string;
      dedupeKey: string;
      occurredAt: Date;
      eventName: string;
    };

export interface SendTextInput {
  session: string;
  chatId: string;
  text: string;
  /** Reply to this provider message id, when supported. */
  replyTo?: string;
}

export interface SendMediaInput {
  session: string;
  chatId: string;
  url?: string;
  base64?: string;
  mimetype?: string;
  filename?: string;
  caption?: string;
}

export interface SendResult {
  providerMessageId: string | null;
  /** Unix seconds, as returned by the provider. */
  timestamp: number | null;
}

export interface SendVoiceInput {
  session: string;
  chatId: string;
  /** OGG/Opus bytes - WhatsApp's own voice-note format. */
  base64: string;
  mimetype: string;
}

export interface DownloadedMedia {
  bytes: Buffer;
  mimetype: string;
}

export interface WebhookConfig {
  url: string;
  events: string[];
  hmacKey?: string;
}

/**
 * Account-level presence: whether the linked number shows as online.
 * WhatsApp expires it when the device goes idle, so it has to be refreshed.
 */
export type AccountPresence = 'online' | 'offline';

/**
 * Chat-level presence: the "typing..." bubble the customer sees while we compose.
 * Not every engine can render it - treat "false" as "this build cannot", never as
 * "the send failed".
 *
 * The wire value is `typing` (WhatsApp's internal name `composing` is NOT accepted by
 * WAHA: it answers 501 "engine doesn't support 'composing' presence" - measured).
 */
export type ChatPresence = 'typing' | 'paused';

export interface WebhookVerificationInput {
  headers: Record<string, string | string[] | undefined>;
  rawBody: Buffer;
}

export class WhatsAppProviderError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly retryable: boolean,
    readonly providerStatus?: number,
  ) {
    super(message);
    this.name = 'WhatsAppProviderError';
  }
}
