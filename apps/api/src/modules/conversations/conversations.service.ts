import { ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import type { Conversation, Message, Prisma } from '@drscent/database';
import { PrismaService } from '../../common/prisma/prisma.service';
import type { NormalizedInboundMessage } from '@drscent/whatsapp';

export interface AppendedMessage {
  message: Message;
  conversation: Conversation;
  /** False when the provider message id had already been stored (idempotency hit). */
  created: boolean;
}

@Injectable()
export class ConversationsService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * One conversation per customer that is still open; a new one starts when the
   * previous was RESOLVED/CLOSED. The LangGraph thread id is derived from the
   * conversation id so checkpoints can never cross customers.
   */
  async getOrCreateOpenConversation(
    tenantId: string,
    customerId: string,
    sessionId: string | null,
    language: string,
    /** Phase 12: a website thread. Defaults to WhatsApp so every existing caller is unchanged. */
    channel: 'WHATSAPP' | 'WEB' = 'WHATSAPP',
  ): Promise<Conversation> {
    const open = await this.prisma.db.conversation.findFirst({
      where: { tenantId, customerId, status: { notIn: ['RESOLVED', 'CLOSED'] } },
      orderBy: { createdAt: 'desc' },
    });
    if (open) return open;

    return this.prisma.db.conversation.create({
      data: {
        tenantId,
        customerId,
        sessionId,
        channel,
        status: 'NEW',
        language,
        threadId: '', // filled below once the row id exists
      },
    }).then(async (created) => {
      // threadId is unique per tenant; using the row id keeps it stable and opaque.
      return this.prisma.db.conversation.update({
        where: { id: created.id },
        data: { threadId: `conv-${created.id}` },
      });
    });
  }

  /**
   * Stores an inbound message idempotently: the unique (tenantId, externalId)
   * constraint is the final authority, so a webhook retry cannot duplicate a row.
   */
  /**
   * Hands a conversation back to the AI. Refuses while a human actively owns it unless
   * forced, so an AI reply can never silently overtake a colleague who is typing.
   */
  async resumeAi(tenantId: string, conversationId: string, force: boolean): Promise<{ id: string; status: string }> {
    const conversation = await this.prisma.db.conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { id: true, status: true },
    });
    if (!conversation) {
      throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found in this tenant' });
    }
    if (conversation.status === 'HUMAN_ACTIVE' && !force) {
      throw new ConflictException({
        code: 'HUMAN_ACTIVE',
        message: 'A human agent owns this conversation; pass force=true to hand it back to the AI',
      });
    }
    return this.prisma.db.conversation.update({
      where: { id: conversation.id },
      data: { status: 'AI_ACTIVE' },
      select: { id: true, status: true },
    });
  }

  async appendInboundMessage(
    params: {
      tenantId: string;
      conversation: Conversation;
      message: NormalizedInboundMessage;
    },
  ): Promise<AppendedMessage> {
    const { tenantId, conversation, message } = params;

    try {
      const stored = await this.prisma.db.message.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          direction: 'INBOUND',
          senderType: 'CUSTOMER',
          externalId: message.externalId,
          type: message.type,
          body: message.text,
          mediaUrl: message.media?.url ?? null,
          status: 'DELIVERED',
          // Engine internals are dropped: large, engine-specific, no business value.
          raw: { identityKind: message.identityKind, senderIdentity: message.senderIdentity } as Prisma.InputJsonValue,
          sentAt: message.occurredAt,
        },
      });
      // The thread becomes AI_ACTIVE unless a human already owns it or it is parked for a
      // human (Phase 16B): flipping WAITING_FOR_HUMAN to AI_ACTIVE here erased the "parked"
      // fact before the answer-policy check could read it, so a thread with a human in it
      // looked like a normal AI thread.
      const nextStatus =
        conversation.status === 'WAITING_FOR_HUMAN' || conversation.status === 'HUMAN_ACTIVE'
          ? conversation.status
          : 'AI_ACTIVE';
      const updated = await this.touchConversation(conversation, message.occurredAt, nextStatus);
      return { message: stored, conversation: updated, created: true };
    } catch (err) {
      if (isUniqueViolation(err)) {
        const existing = await this.prisma.db.message.findFirst({
          where: { tenantId, externalId: message.externalId },
        });
        if (existing) {
          return { message: existing, conversation, created: false };
        }
      }
      throw err;
    }
  }

  /**
   * Same as appendOutboundMessage but idempotent: WhatsApp echoes our own sends back
   * as `message.any`, so the same provider id can arrive twice. The unique
   * (tenantId, externalId) index is the guard; a duplicate returns the stored row.
   */
  async appendOutboundMessageIdempotent(params: Parameters<ConversationsService['appendOutboundMessage']>[0]): Promise<Message> {
    try {
      return await this.appendOutboundMessage(params);
    } catch (err) {
      if (isUniqueViolation(err) && params.externalId) {
        const existing = await this.prisma.db.message.findFirst({
          where: { tenantId: params.tenantId, externalId: params.externalId },
        });
        if (existing) return existing;
      }
      throw err;
    }
  }

  async appendOutboundMessage(params: {
    tenantId: string;
    conversationId: string;
    senderType: 'AI' | 'AGENT' | 'SYSTEM';
    senderUserId?: string | null;
    body: string;
    externalId: string | null;
    status: 'SENT' | 'FAILED' | 'PENDING';
    type?: 'TEXT';
    /** Phase 12: defaults to WhatsApp, so an existing caller writes exactly the row it used to. */
    channel?: 'WHATSAPP' | 'WEB';
    /** Cards/chips the web widget renders with this message. */
    metadata?: Prisma.InputJsonValue | null;
  }): Promise<Message> {
    return this.prisma.db.message.create({
      data: {
        tenantId: params.tenantId,
        conversationId: params.conversationId,
        channel: params.channel ?? 'WHATSAPP',
        direction: 'OUTBOUND',
        senderType: params.senderType,
        senderUserId: params.senderUserId ?? null,
        externalId: params.externalId,
        type: params.type ?? 'TEXT',
        body: params.body,
        status: params.status,
        ...(params.metadata === undefined || params.metadata === null ? {} : { metadata: params.metadata }),
        sentAt: new Date(),
      },
    });
  }

  /**
   * Stores an inbound website message. Same idempotency contract as WhatsApp: the unique
   * (tenantId, externalId) index is the authority, and the client's UUID is the external id,
   * so a retried POST after a dropped response returns the row it already created.
   */
  async appendWebInboundMessage(params: {
    tenantId: string;
    conversation: Conversation;
    body: string;
    externalId: string;
    metadata?: Prisma.InputJsonValue | null;
    at?: Date;
  }): Promise<AppendedMessage> {
    const { tenantId, conversation } = params;
    const at = params.at ?? new Date();
    try {
      const stored = await this.prisma.db.message.create({
        data: {
          tenantId,
          conversationId: conversation.id,
          channel: 'WEB',
          direction: 'INBOUND',
          senderType: 'CUSTOMER',
          externalId: params.externalId,
          type: 'TEXT',
          body: params.body,
          status: 'DELIVERED',
          ...(params.metadata === undefined || params.metadata === null ? {} : { metadata: params.metadata }),
          sentAt: at,
        },
      });
      // Same rule as WhatsApp (Phase 16B): the thread becomes AI_ACTIVE unless a human owns
      // it or it is parked for a human - the answer policy needs the real status, not a
      // pre-flipped AI_ACTIVE.
      const nextStatus =
        conversation.status === 'WAITING_FOR_HUMAN' || conversation.status === 'HUMAN_ACTIVE'
          ? conversation.status
          : 'AI_ACTIVE';
      const updated = await this.touchConversation(conversation, at, nextStatus);
      return { message: stored, conversation: updated, created: true };
    } catch (err) {
      if (isUniqueViolation(err)) {
        const existing = await this.prisma.db.message.findFirst({
          where: { tenantId, externalId: params.externalId },
        });
        if (existing) return { message: existing, conversation, created: false };
      }
      throw err;
    }
  }

  /** Sets lastMessageAt without needing the full row (used by the send path). */
  async touchConversationById(conversationId: string, at: Date): Promise<void> {
    await this.prisma.db.conversation.update({ where: { id: conversationId }, data: { lastMessageAt: at } });
  }

  async touchConversation(conversation: Conversation, at: Date, status?: Conversation['status']): Promise<Conversation> {
    return this.prisma.db.conversation.update({
      where: { id: conversation.id },
      data: {
        lastMessageAt: at,
        // A human agent owns the conversation: the AI must not flip it back.
        ...(status && conversation.status !== 'HUMAN_ACTIVE' ? { status } : {}),
      },
    });
  }

  async findConversation(tenantId: string, conversationId: string): Promise<Conversation | null> {
    return this.prisma.db.conversation.findFirst({ where: { id: conversationId, tenantId } });
  }

  /**
   * Message history for one conversation. The conversation is looked up by
   * (id, tenantId) first, so an id belonging to another tenant is indistinguishable
   * from a non-existent one - that is the ownership check.
   */
  async listMessages(
    tenantId: string,
    conversationId: string,
    params: { limit: number; cursor?: string },
  ): Promise<{
    conversation: { id: string; status: string; language: string; threadId: string; customerId: string };
    items: Array<{
      id: string;
      direction: string;
      senderType: string;
      type: string;
      body: string | null;
      mediaUrl: string | null;
      status: string;
      sentAt: Date | null;
      createdAt: Date;
    }>;
    nextCursor: string | null;
  }> {
    const conversation = await this.prisma.db.conversation.findFirst({
      where: { id: conversationId, tenantId },
      select: { id: true, status: true, language: true, threadId: true, customerId: true },
    });
    if (!conversation) {
      throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' });
    }

    const rows = await this.prisma.db.message.findMany({
      where: { tenantId, conversationId },
      orderBy: { createdAt: 'asc' },
      take: params.limit + 1,
      ...(params.cursor ? { cursor: { id: params.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        direction: true,
        senderType: true,
        type: true,
        body: true,
        mediaUrl: true,
        status: true,
        sentAt: true,
        createdAt: true,
      },
    });

    const hasMore = rows.length > params.limit;
    const page = hasMore ? rows.slice(0, params.limit) : rows;
    return {
      conversation,
      items: page,
      nextCursor: hasMore ? (page[page.length - 1]?.id ?? null) : null,
    };
  }

  /** Conversations of one customer, newest first, with a message count. */
  async listForCustomer(tenantId: string, customerId: string, limit = 20) {
    const customer = await this.prisma.db.customer.findFirst({
      where: { id: customerId, tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!customer) throw new NotFoundException({ code: 'CUSTOMER_NOT_FOUND', message: 'Customer not found' });

    const conversations = await this.prisma.db.conversation.findMany({
      where: { tenantId, customerId },
      orderBy: [{ lastMessageAt: 'desc' }, { createdAt: 'desc' }],
      take: limit,
      select: {
        id: true,
        status: true,
        language: true,
        subject: true,
        lastMessageAt: true,
        createdAt: true,
        threadId: true,
        _count: { select: { messages: true } },
        messages: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: { body: true, direction: true, createdAt: true },
        },
      },
    });

    return {
      items: conversations.map((c) => ({
        id: c.id,
        status: c.status,
        language: c.language,
        subject: c.subject,
        lastMessageAt: c.lastMessageAt,
        createdAt: c.createdAt,
        threadId: c.threadId,
        messageCount: c._count.messages,
        lastMessage: c.messages[0] ?? null,
      })),
    };
  }
}

export function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && (err as { code?: string }).code === 'P2002';
}
