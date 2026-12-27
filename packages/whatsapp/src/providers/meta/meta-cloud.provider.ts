import {
  type AccountPresence,
  type ChatPresence,
  type DownloadedMedia,
  type SendVoiceInput,
  WhatsAppProviderError,
  type NormalizedEvent,
  type SendMediaInput,
  type SendResult,
  type SendTextInput,
  type SessionSnapshot,
  type WebhookConfig,
  type WebhookVerificationInput,
  type WhatsAppProviderKind,
} from '../../types';
import type { WhatsAppProvider } from '../../interfaces/whatsapp-provider.interface';

/**
 * Meta WhatsApp Cloud API adapter - INTERFACE PARITY ONLY (Phase 2).
 *
 * It exists so the rest of the platform is already written against the
 * abstraction, and so `WHATSAPP_PROVIDER=META_CLOUD` fails loudly and clearly
 * instead of silently behaving like WAHA.
 *
 * Implementing it later means: webhook verification with X-Hub-Signature-256
 * (HMAC-SHA256 of the raw body with META_APP_SECRET), the Graph API message
 * shape (messaging[] entries, entry[].changes[].value.messages[]), and media
 * by media-id instead of a URL. No business logic outside this file changes.
 */
export class MetaCloudProvider implements WhatsAppProvider {
  readonly kind: WhatsAppProviderKind = 'META_CLOUD';

  private notImplemented(operation: string): never {
    throw new WhatsAppProviderError(
      `Meta Cloud API provider is not implemented yet (operation: ${operation}). ` +
        'Set WHATSAPP_PROVIDER=WAHA or complete packages/whatsapp/src/providers/meta.',
      'META_NOT_IMPLEMENTED',
      false,
    );
  }

  verifyWebhook(_input: WebhookVerificationInput): boolean {
    // Fails closed: an unimplemented provider must never accept a payload.
    return false;
  }

  parseWebhook(_rawBody: Buffer): NormalizedEvent {
    return this.notImplemented('parseWebhook');
  }

  sendMessage(_input: SendTextInput): Promise<SendResult> {
    return this.notImplemented('sendMessage');
  }

  sendMedia(_input: SendMediaInput): Promise<SendResult> {
    return this.notImplemented('sendMedia');
  }

  markMessageAsRead(_input: { session: string; chatId: string; messageId: string }): Promise<void> {
    return this.notImplemented('markMessageAsRead');
  }

  sendVoice(_input: SendVoiceInput): Promise<SendResult> {
    return this.notImplemented('sendVoice');
  }

  downloadMedia(_session: string, _url: string): Promise<DownloadedMedia> {
    return this.notImplemented('downloadMedia');
  }

  // Presence is cosmetic: an unimplemented provider must not take the API down over it.
  setPresence(_session: string, _presence: AccountPresence): Promise<void> {
    return Promise.resolve();
  }

  supportsChatPresence(): boolean {
    return false;
  }

  sendChatPresence(_session: string, _chatId: string, _presence: ChatPresence): Promise<boolean> {
    return Promise.resolve(false);
  }

  listSessions(): Promise<SessionSnapshot[]> {
    return this.notImplemented('listSessions');
  }

  getSessionInformation(_session: string): Promise<SessionSnapshot> {
    return this.notImplemented('getSessionInformation');
  }

  getConnectionStatus(_session: string): Promise<SessionSnapshot> {
    return this.notImplemented('getConnectionStatus');
  }

  startSession(_session: string): Promise<SessionSnapshot> {
    return this.notImplemented('startSession');
  }

  stopSession(_session: string): Promise<SessionSnapshot> {
    return this.notImplemented('stopSession');
  }

  updateWebhookConfig(_session: string, _config: WebhookConfig): Promise<void> {
    return this.notImplemented('updateWebhookConfig');
  }
}
