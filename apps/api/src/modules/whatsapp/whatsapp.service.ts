import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { WHATSAPP_PROVIDER, WhatsAppProviderError, type WhatsAppProvider, type SessionSnapshot } from '@drscent/whatsapp';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AppConfig } from '../../config/app-config.service';
import { ConversationsService } from '../conversations/conversations.service';
import { SessionsService } from './sessions.service';

export interface SendTextCommand {
  tenantId: string;
  sessionExternalId?: string;
  chatId: string;
  text: string;
  senderType?: 'AI' | 'AGENT' | 'SYSTEM';
  senderUserId?: string | null;
}

@Injectable()
export class WhatsappService {
  private readonly logger = new Logger(WhatsappService.name);

  constructor(
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly sessions: SessionsService,
    private readonly conversations: ConversationsService,
  ) {}

  async providerSessions(): Promise<SessionSnapshot[]> {
    return this.provider.listSessions();
  }

  /** Sends a WhatsApp message and records it, or records the failure honestly. */
  async sendText(cmd: SendTextCommand): Promise<{ messageId: string; providerMessageId: string | null; status: string }> {
    const session = await this.resolveSession(cmd.tenantId, cmd.sessionExternalId);
    const chatId = normalizeChatId(cmd.chatId);
    if (!chatId) throw new BadRequestException({ code: 'INVALID_CHAT_ID', message: 'chatId must be a WhatsApp id like 9715xxxx@c.us' });

    const conversation = await this.conversationFor(tenantId(cmd), session.id, chatId);
    if (!conversation) {
      throw new BadRequestException({
        code: 'UNKNOWN_RECIPIENT',
        message: 'No customer/conversation for this chatId in the tenant',
      });
    }

    return this.sendToResolvedTarget({
      tenantId: cmd.tenantId,
      conversationId: conversation.id,
      sessionExternalId: session.externalId,
      chatId,
      text: cmd.text,
      senderType: cmd.senderType ?? 'SYSTEM',
      senderUserId: cmd.senderUserId ?? null,
    });
  }

  /**
   * Sends to a conversation we already hold (the agent path).
   *
   * `sendText` resolves the recipient from a chatId; a customer whose identity key is a
   * phone number but whose WhatsApp chat address is a `@lid` is not findable that way
   * (measured: "No customer/conversation for this chatId in the tenant"). Here the
   * conversation is the source of truth and the chat id is only the transport address.
   */
  async sendToConversation(input: {
    tenantId: string;
    conversationId: string;
    text: string;
    senderType?: 'AI' | 'AGENT' | 'SYSTEM';
    senderUserId?: string | null;
  }): Promise<{ messageId: string; providerMessageId: string | null; status: string }> {
    const conversation = await this.prisma.db.conversation.findFirst({
      where: { id: input.conversationId, tenantId: input.tenantId },
      include: { customer: { select: { identityKey: true, waIdentity: true } } },
    });
    if (!conversation) {
      throw new BadRequestException({ code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found in this tenant' });
    }
    // Measured: WAHA answers 500 "No LID for user" when a send is addressed to a bare
    // `@lid`, while the phone number works (it resolves to the LID itself). So a verified
    // phone identity is the transport address; the LID is only a fallback.
    const identityKey = conversation.customer.identityKey ?? '';
    const phoneKey = /^[1-9]\d{7,14}$/.test(identityKey) ? identityKey : null;
    const chatId = normalizeChatId(phoneKey ?? conversation.customer.waIdentity ?? identityKey);
    if (!chatId) {
      throw new BadRequestException({ code: 'INVALID_CHAT_ID', message: 'Conversation has no usable WhatsApp address' });
    }
    const session = await this.resolveSession(input.tenantId, undefined);
    return this.sendToResolvedTarget({
      tenantId: input.tenantId,
      conversationId: conversation.id,
      sessionExternalId: session.externalId,
      chatId,
      text: input.text,
      senderType: input.senderType ?? 'SYSTEM',
      senderUserId: input.senderUserId ?? null,
    });
  }

  private async sendToResolvedTarget(input: {
    tenantId: string;
    conversationId: string;
    sessionExternalId: string;
    chatId: string;
    text: string;
    senderType: 'AI' | 'AGENT' | 'SYSTEM';
    senderUserId: string | null;
  }): Promise<{ messageId: string; providerMessageId: string | null; status: string }> {
    // 1) Talk to the provider FIRST. Only a provider failure means "not sent".
    let result;
    try {
      result = await this.provider.sendMessage({ session: input.sessionExternalId, chatId: input.chatId, text: input.text });
    } catch (err) {
      // The send failed: keep the evidence in the conversation instead of dropping it.
      await this.conversations
        .appendOutboundMessage({
          tenantId: input.tenantId,
          conversationId: input.conversationId,
          senderType: input.senderType,
          senderUserId: input.senderUserId,
          body: input.text,
          externalId: null,
          status: 'FAILED',
        })
        .catch(() => undefined);
      if (err instanceof WhatsAppProviderError) {
        throw new BadRequestException({ code: err.code, message: err.message });
      }
      throw err;
    }

    // 2) The message is OUT. Persisting it must never turn a delivery into an error:
    // WhatsApp echoes our own send back as `message.any`, and that echo regularly
    // arrives before this insert (measured), so the write has to be idempotent.
    const stored = await this.conversations.appendOutboundMessageIdempotent({
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      senderType: input.senderType,
      senderUserId: input.senderUserId,
      body: input.text,
      externalId: result.providerMessageId,
      status: 'SENT',
    });
    await this.conversations.touchConversationById(input.conversationId, new Date());
    this.logger.log(`Outbound message stored ${stored.id} (provider id ${result.providerMessageId ?? 'n/a'})`);
    return { messageId: stored.id, providerMessageId: result.providerMessageId, status: 'SENT' };
  }

  /**
   * Sends an AI reply as a real WhatsApp voice note (OGG/Opus) to a conversation.
   * Addressed exactly like `sendToConversation`, so the @lid/phone rules stay in one place.
   */
  async sendVoiceToConversation(input: {
    tenantId: string;
    conversationId: string;
    base64: string;
    mimetype: string;
    senderType?: 'AI' | 'AGENT' | 'SYSTEM';
  }): Promise<{ messageId: string; providerMessageId: string | null }> {
    const conversation = await this.prisma.db.conversation.findFirst({
      where: { id: input.conversationId, tenantId: input.tenantId },
      include: { customer: { select: { identityKey: true, waIdentity: true } } },
    });
    if (!conversation) {
      throw new BadRequestException({ code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found in this tenant' });
    }
    const identityKey = conversation.customer.identityKey ?? '';
    const phoneKey = /^[1-9]\d{7,14}$/.test(identityKey) ? identityKey : null;
    const chatId = normalizeChatId(phoneKey ?? conversation.customer.waIdentity ?? identityKey);
    if (!chatId) {
      throw new BadRequestException({ code: 'INVALID_CHAT_ID', message: 'Conversation has no usable WhatsApp address' });
    }
    const session = await this.resolveSession(input.tenantId, undefined);
    const result = await this.provider.sendVoice({
      session: session.externalId,
      chatId,
      base64: input.base64,
      mimetype: input.mimetype,
    });
    const stored = await this.conversations.appendOutboundMessageIdempotent({
      tenantId: input.tenantId,
      conversationId: conversation.id,
      senderType: input.senderType ?? 'AI',
      senderUserId: null,
      body: '[voice note]',
      externalId: result.providerMessageId,
      status: 'SENT',
    });
    await this.conversations.touchConversationById(conversation.id, new Date());
    this.logger.log(`Voice note sent for conversation ${conversation.id} (${result.providerMessageId ?? 'no id'})`);
    return { messageId: stored.id, providerMessageId: result.providerMessageId };
  }

  private async resolveSession(tenantId: string, externalId?: string) {
    const session = await this.prisma.db.whatsAppSession.findFirst({
      where: { tenantId, ...(externalId ? { externalId } : {}) },
      orderBy: [{ lastConnectedAt: 'desc' }, { createdAt: 'asc' }],
    });
    if (session) return session;

    // No row yet (fresh install): adopt the live provider session for this tenant.
    const live = await this.provider.listSessions();
    const pick = externalId ? live.find((s) => s.externalId === externalId) : live.find((s) => s.state === 'WORKING') ?? live[0];
    if (!pick) throw new BadRequestException({ code: 'NO_SESSION', message: 'No WhatsApp session available in the provider' });

    const bound = await this.sessions.resolveOrBind(pick.externalId);
    if (!bound || bound.tenantId !== tenantId) {
      throw new BadRequestException({ code: 'SESSION_NOT_BOUND', message: 'Provider session is not bound to this tenant' });
    }
    await this.sessions.applySnapshot(bound, pick);
    return bound;
  }

  private async conversationFor(tid: string, sessionId: string, chatId: string) {
    const identityKey = chatId.replace(/@(c\.us|s\.whatsapp\.net)$/, '');
    const customer = await this.prisma.db.customer.findFirst({
      where: { tenantId: tid, identityKey },
      select: { id: true, preferredLanguage: true },
    });
    if (!customer) return null;
    return this.conversations.getOrCreateOpenConversation(tid, customer.id, sessionId, customer.preferredLanguage);
  }

  /** Applies the webhook configuration to a live provider session. */
  async wireWebhooks(sessionExternalId: string): Promise<{ url: string; events: string[] }> {
    const url = this.config.wahaWebhookUrl;
    const events = ['message', 'message.any', 'session.status', 'message.ack'];
    await this.provider.updateWebhookConfig(sessionExternalId, {
      url,
      events,
      ...(this.config.wahaWebhookSecret ? { hmacKey: this.config.wahaWebhookSecret } : {}),
    });
    return { url, events };
  }
}

function tenantId(cmd: SendTextCommand): string {
  return cmd.tenantId;
}

/** Accepts "+9715...", "9715...", "9715...@c.us" and returns the WAHA chat id. */
export function normalizeChatId(input: string): string | null {
  const raw = (input ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (/@(c\.us|s\.whatsapp\.net)$/.test(raw)) {
    const digits = raw.replace(/@(c\.us|s\.whatsapp\.net)$/, '').replace(/[^0-9]/g, '');
    return digits.length >= 8 && digits.length <= 15 ? `${digits}@c.us` : null;
  }
  const digits = raw.replace(/[^0-9]/g, "");
  return digits.length >= 8 && digits.length <= 15 ? `${digits}@c.us` : null;
}
