import { BadRequestException, Inject, Injectable, Logger } from '@nestjs/common';
import { WHATSAPP_PROVIDER, WhatsAppProviderError, type WhatsAppProvider, type SessionSnapshot } from '@drscent/whatsapp';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AppConfig } from '../../config/app-config.service';
import { ConversationsService } from '../conversations/conversations.service';
import { SessionsService } from './sessions.service';
import { isNoLidUserError, normalizeChatId, resolveOutboundAddress, type OutboundAddress } from './outbound-address';
import { OutboundGuardService } from './outbound-guard.service';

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
    private readonly guard: OutboundGuardService,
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
      address: { chatId, fallbackChatId: null },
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
    // Reply to the exact `from` the customer wrote from (rule 2): `waIdentity` is that chat
    // id, including `@lid`. The phone identity is only the fallback for a WAHA "No LID for
    // user" refusal - never the primary address.
    const address = resolveOutboundAddress(conversation.customer);
    if (!address) {
      throw new BadRequestException({ code: 'INVALID_CHAT_ID', message: 'Conversation has no usable WhatsApp address' });
    }
    const session = await this.resolveSession(input.tenantId, undefined);
    return this.sendToResolvedTarget({
      tenantId: input.tenantId,
      conversationId: conversation.id,
      sessionExternalId: session.externalId,
      address,
      text: input.text,
      senderType: input.senderType ?? 'SYSTEM',
      senderUserId: input.senderUserId ?? null,
    });
  }

  private async sendToResolvedTarget(input: {
    tenantId: string;
    conversationId: string;
    sessionExternalId: string;
    address: OutboundAddress;
    text: string;
    senderType: 'AI' | 'AGENT' | 'SYSTEM';
    senderUserId: string | null;
  }): Promise<{ messageId: string; providerMessageId: string | null; status: string }> {
    // Compliance gate (opt-out, caps, restriction): checked before anything leaves.
    await this.guard.assertCanSend({ tenantId: input.tenantId, conversationId: input.conversationId });

    // 1) Talk to the provider FIRST. Only a provider failure means "not sent".
    let result;
    try {
      result = await this.atAddress(input.address, (chatId) =>
        this.provider.sendMessage({ session: input.sessionExternalId, chatId, text: input.text }),
      );
    } catch (err) {
      // 463/475/capping warnings: pause outreach + alert; the session is left untouched.
      await this.guard
        .recordFailure({ tenantId: input.tenantId, sessionExternalId: input.sessionExternalId, error: err })
        .catch(() => undefined);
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
    await this.guard.assertCanSend({ tenantId: input.tenantId, conversationId: conversation.id });
    const address = resolveOutboundAddress(conversation.customer);
    if (!address) {
      throw new BadRequestException({ code: 'INVALID_CHAT_ID', message: 'Conversation has no usable WhatsApp address' });
    }
    const session = await this.resolveSession(input.tenantId, undefined);
    let result;
    try {
      result = await this.atAddress(address, (chatId) =>
        this.provider.sendVoice({
          session: session.externalId,
          chatId,
          base64: input.base64,
          mimetype: input.mimetype,
        }),
      );
    } catch (err) {
      await this.guard
        .recordFailure({ tenantId: input.tenantId, sessionExternalId: session.externalId, error: err })
        .catch(() => undefined);
      throw err;
    }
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

  /**
   * Sends to `address.chatId` (the exact `from`). Only if WAHA refuses a bare `@lid`
   * with "No LID for user" does the reply retry at the phone fallback, and that fallback
   * is logged so the refusal stays visible instead of silently changing the route.
   */
  private async atAddress<T>(address: OutboundAddress, attempt: (chatId: string) => Promise<T>): Promise<T> {
    try {
      return await attempt(address.chatId);
    } catch (err) {
      if (address.fallbackChatId && isNoLidUserError(err)) {
        this.logger.warn(
          `WAHA refused ${address.chatId} ("No LID for user") - retrying at phone fallback ${address.fallbackChatId}`,
        );
        return attempt(address.fallbackChatId);
      }
      throw err;
    }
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
    const byIdentity = await this.prisma.db.customer.findFirst({
      where: { tenantId: tid, identityKey },
      select: { id: true, preferredLanguage: true },
    });
    if (byIdentity) {
      return this.conversations.getOrCreateOpenConversation(tid, byIdentity.id, sessionId, byIdentity.preferredLanguage);
    }
    // A @lid address is not a phone number: the customer's identityKey is "lid:<digits>",
    // so the chat id it was first seen with (`waIdentity`) is how the row is found.
    if (/@lid$/.test(chatId)) {
      const byLid = await this.prisma.db.customer.findFirst({
        where: { tenantId: tid, waIdentity: chatId },
        select: { id: true, preferredLanguage: true },
      });
      if (byLid) {
        return this.conversations.getOrCreateOpenConversation(tid, byLid.id, sessionId, byLid.preferredLanguage);
      }
    }
    return null;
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

/** Re-exported so existing imports keep working; the rules live in outbound-address.ts. */
export { normalizeChatId };
