import { Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { OutboundDispatcher } from './outbound.dispatcher';

/**
 * A human colleague answering through the API, before the Phase 10 dashboard exists.
 *
 * Same effects as a human replying from the WhatsApp app: the message goes out on whatever
 * channel the conversation lives on, the thread is marked HUMAN_ACTIVE (so the AI stops
 * answering), and the write is audited. Resuming is the existing admin endpoint
 * `POST /conversations/:id/resume` - the status machine is not duplicated here.
 */
@Injectable()
export class HumanReplyService {
  private readonly logger = new Logger(HumanReplyService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly outbound: OutboundDispatcher,
  ) {}

  async reply(input: {
    tenantId: string;
    conversationId: string;
    text: string;
    senderUserId?: string | null;
    ip?: string;
  }): Promise<{ messageId: string; channel: string; conversationStatus: string }> {
    const conversation = await this.prisma.db.conversation.findFirst({
      where: { id: input.conversationId, tenantId: input.tenantId },
      select: { id: true, channel: true, status: true },
    });
    if (!conversation) {
      throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' });
    }

    const sent = await this.outbound.send(input.tenantId, conversation.id, {
      kind: 'text',
      text: input.text,
      senderType: 'AGENT',
      senderUserId: input.senderUserId ?? null,
    });

    const updated = await this.prisma.db.conversation.update({
      where: { id: conversation.id },
      data: { status: 'HUMAN_ACTIVE', lastMessageAt: new Date() },
      select: { status: true },
    });

    await this.prisma.db.auditLog
      .create({
        data: {
          tenantId: input.tenantId,
          actorType: 'HUMAN_AGENT',
          actorId: input.senderUserId ?? null,
          action: 'conversation.human_reply',
          resourceType: 'conversation',
          resourceId: conversation.id,
          metadata: { channel: conversation.channel, messageId: sent.messageId },
          ipAddress: input.ip ?? null,
        },
      })
      .catch((err: unknown) =>
        this.logger.warn(`Audit write failed for human reply: ${err instanceof Error ? err.message : err}`),
      );

    this.logger.log(
      `Human reply on ${conversation.channel} conversation ${conversation.id} (message ${sent.messageId})`,
    );
    return { messageId: sent.messageId, channel: sent.channel, conversationStatus: updated.status };
  }
}
