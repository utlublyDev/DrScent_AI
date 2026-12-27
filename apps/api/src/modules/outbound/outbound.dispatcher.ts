import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@drscent/database';
import { PrismaService } from '../../common/prisma/prisma.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { WebchatService } from '../webchat/webchat.service';

/** What the agent (or a human colleague) wants to say, independent of transport. */
export type OutboundPayload =
  | {
      kind: 'text';
      text: string;
      senderType: 'AI' | 'AGENT' | 'SYSTEM';
      senderUserId?: string | null;
      /** Cards/chips for the web widget; ignored by WhatsApp (it is a text transport). */
      metadata?: Prisma.InputJsonValue | null;
    }
  | {
      kind: 'voice';
      base64: string;
      mimetype: string;
      senderType: 'AI' | 'AGENT';
    };

export interface OutboundResult {
  messageId: string;
  channel: 'WHATSAPP' | 'WEB';
  providerMessageId: string | null;
}

/**
 * The single exit point for outbound replies.
 *
 * Phase 12 rule: the agent never talks to a transport. It hands a conversation and a payload to
 * this dispatcher, which looks at the conversation's channel and either calls WAHA or persists a
 * web message that the SSE stream delivers. That is what makes "one brain, two channels" true
 * in the code rather than in a diagram.
 *
 * Voice stays WhatsApp-only: a browser never receives a voice note, so a voice payload aimed at
 * a WEB conversation is refused loudly instead of silently degrading.
 */
@Injectable()
export class OutboundDispatcher {
  private readonly logger = new Logger(OutboundDispatcher.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsappService,
    private readonly webchat: WebchatService,
  ) {}

  /** True when this channel can carry a voice note. Callers use it to skip synthesis entirely. */
  supportsVoice(channel: string): boolean {
    return channel === 'WHATSAPP';
  }

  async send(tenantId: string, conversationId: string, payload: OutboundPayload): Promise<OutboundResult> {
    const conversation = await this.prisma.db.conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { id: true, channel: true },
    });
    // Another tenant's conversation is indistinguishable from a missing one.
    if (!conversation) {
      throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' });
    }

    if (conversation.channel === 'WEB') {
      if (payload.kind === 'voice') {
        throw new BadRequestException({
          code: 'VOICE_NOT_SUPPORTED_ON_WEB',
          message: 'Voice replies are WhatsApp-only; send text for a website conversation',
        });
      }
      const delivered = await this.webchat.deliver({
        tenantId,
        conversationId: conversation.id,
        body: payload.text,
        senderType: payload.senderType,
        senderUserId: payload.senderUserId ?? null,
        metadata: payload.metadata ?? null,
      });
      this.logger.log(`Web reply stored ${delivered.messageId} for conversation ${conversation.id}`);
      return { messageId: delivered.messageId, channel: 'WEB', providerMessageId: null };
    }

    if (payload.kind === 'voice') {
      const sent = await this.whatsapp.sendVoiceToConversation({
        tenantId,
        conversationId: conversation.id,
        base64: payload.base64,
        mimetype: payload.mimetype,
        senderType: payload.senderType,
      });
      return { messageId: sent.messageId, channel: 'WHATSAPP', providerMessageId: sent.providerMessageId };
    }

    const sent = await this.whatsapp.sendToConversation({
      tenantId,
      conversationId: conversation.id,
      text: payload.text,
      senderType: payload.senderType,
      senderUserId: payload.senderUserId ?? null,
    });
    return { messageId: sent.messageId, channel: 'WHATSAPP', providerMessageId: sent.providerMessageId };
  }
}
