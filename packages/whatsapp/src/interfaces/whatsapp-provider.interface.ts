import type {
  AccountPresence,
  ChatPresence,
  DownloadedMedia,
  SendVoiceInput,
  NormalizedEvent,
  SendMediaInput,
  SendResult,
  SendTextInput,
  SessionSnapshot,
  WebhookConfig,
  WebhookVerificationInput,
  WhatsAppProviderKind,
  MessageCappingState,
  ReachoutTimelockState,
} from '../types';

/** DI token - application code depends on this, never on a concrete provider. */
export const WHATSAPP_PROVIDER = Symbol('WHATSAPP_PROVIDER');

/**
 * The only contract the rest of the platform knows about WhatsApp.
 *
 * Swapping WAHA for the Meta Cloud API means implementing this interface and
 * changing one environment variable: the agent, the tools and the conversation
 * logic must not change at all.
 */
export interface WhatsAppProvider {
  readonly kind: WhatsAppProviderKind;

  // --- inbound -------------------------------------------------------------
  /** Verify the request actually came from the provider (HMAC / signature). */
  verifyWebhook(input: WebhookVerificationInput): boolean;
  /** Parse a provider payload into the normalized event model. */
  parseWebhook(rawBody: Buffer): NormalizedEvent;

  // --- outbound ------------------------------------------------------------
  sendMessage(input: SendTextInput): Promise<SendResult>;
  sendMedia(input: SendMediaInput): Promise<SendResult>;
  /** Sends a real WhatsApp voice note (OGG/Opus). */
  sendVoice(input: SendVoiceInput): Promise<SendResult>;
  /** Fetches an inbound attachment the provider told us about (media.url). */
  downloadMedia(session: string, url: string): Promise<DownloadedMedia>;
  markMessageAsRead(input: { session: string; chatId: string; messageId: string }): Promise<void>;

  // --- presence ------------------------------------------------------------
  /**
   * Advertise the linked account as online/offline. This is what makes WhatsApp
   * show an "online" dot under the business name instead of "last seen ...".
   */
  setPresence(session: string, presence: AccountPresence): Promise<void>;
  /**
   * Show or clear the "typing..." bubble in one chat.
   *
   * Returns false when the engine cannot do it (WAHA's WEBJS engine answers 501
   * Not Implemented - measured). Presence is cosmetic: a false return must never
   * abort a send.
   */
  sendChatPresence(session: string, chatId: string, presence: ChatPresence): Promise<boolean>;
  /** Whether this provider/engine can render a typing bubble at all (probe result). */
  supportsChatPresence(): boolean;
  /**
   * Ask the provider which engine/what it can do, once, at boot.
   * Optional: a provider with a fixed feature set has nothing to probe.
   */
  detectCapabilities?(): Promise<{ engine: string; chatPresence: boolean }>;

  // --- session lifecycle ---------------------------------------------------
  listSessions(): Promise<SessionSnapshot[]>;
  getSessionInformation(session: string): Promise<SessionSnapshot>;
  getConnectionStatus(session: string): Promise<SessionSnapshot>;
  startSession(session: string): Promise<SessionSnapshot>;
  stopSession(session: string): Promise<SessionSnapshot>;
  /** Register this platform as a webhook receiver for a session. */
  updateWebhookConfig(session: string, config: WebhookConfig): Promise<void>;
  /**
   * WhatsApp reachout-timelock state (463). Optional: a provider without the concept
   * returns null, and the platform falls back to the error it saw on the send.
   */
  getReachoutTimelock?(session: string): Promise<ReachoutTimelockState | null>;
  /** WhatsApp message-capping state (475). Optional, same contract as above. */
  getMessageCapping?(session: string): Promise<MessageCappingState | null>;

  // --- identity ------------------------------------------------------------
  /**
   * Resolve a WhatsApp `@lid` identity to a phone number, when the provider can.
   *
   * WhatsApp increasingly hides the phone number behind a LID. WAHA exposes WhatsApp's
   * own mapping (GET /api/{session}/lids/{lid}); Meta's Cloud API does not. Returning
   * null means "unknown", which must never be read as "verified".
   */
  resolveLidIdentity?(session: string, lid: string): Promise<{ phoneDigits: string | null }>;
}
