import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { CustomerServiceGraph, type AgentMessage, type AgentRequest, type AgentResult } from '@drscent/ai';
import type { Prisma } from '@drscent/database';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AppConfig } from '../../config/app-config.service';
import { CommerceService } from '../commerce/commerce.service';
import { KnowledgeService } from '../knowledge/knowledge.service';
import { MediaService } from '../media/media.service';
import { OutboundDispatcher } from '../outbound/outbound.dispatcher';
import { stripEmoji } from '../../common/text';

export interface AgentReplyOutcome {
  decision: AgentResult['decision'];
  intent: AgentResult['intent'];
  confidence: number;
  language: AgentResult['language'];
  reply: string;
  escalationReason: string | null;
  latencyMs: number;
  model: string;
  usage: AgentResult['usage'];
  /** null when the reply was only computed (dry run). */
  sentMessageId: string | null;
  conversationStatus: string;
  /** Which transport answered: WHATSAPP (WAHA) or WEB (SSE stream). */
  channel: string;
}

/** How many turns of the customer's other channel a web request is given as context. */
const CROSS_CHANNEL_TURNS = 4;

@Injectable()
export class AgentService {
  private readonly logger = new Logger(AgentService.name);
  private readonly graph: CustomerServiceGraph;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly outbound: OutboundDispatcher,
    private readonly commerce: CommerceService,
    private readonly media: MediaService,
    private readonly knowledge: KnowledgeService,
  ) {
    this.graph = new CustomerServiceGraph({
      llm: config.llmConnection,
      confidenceThreshold: config.agentConfidenceThreshold,
      // With commerce wired the graph may call a real lookup; without it every factual
      // question keeps escalating, exactly as before.
      ...(commerce.enabled ? { commerce } : {}),
      // Phase 16: product/policy knowledge retrieval (Qdrant, per-tenant collection).
      ...(knowledge.enabled ? { knowledge } : {}),
    });
  }

  /**
   * Runs the supervisor on the latest customer message of a conversation.
   *
   * `send=false` computes the answer without sending anything - that is how the agent is
   * inspected before auto-replies are enabled.
   *
   * Phase 12: nothing here knows which channel it is answering on. The reply goes to the
   * OutboundDispatcher, which looks at the conversation's channel; the channel only changes
   * the extra context (page context, cross-channel recall) and whether a voice note is allowed.
   */
  async replyTo(
    tenantId: string,
    conversationId: string,
    options: {
      send: boolean;
      asVoice?: boolean;
      /**
       * Runs after the reply is composed and immediately before the transport send.
       * The WhatsApp path uses it to finish the human pacing (wait out the typing delay
       * and clear the bubble) so "stop typing" always precedes "send".
       */
      beforeSend?: (draft: { text: string; kind: 'text' | 'voice' }) => Promise<void>;
    },
  ): Promise<AgentReplyOutcome> {
    const conversation = await this.prisma.db.conversation.findFirst({
      where: { id: conversationId, tenantId },
      include: { customer: true, session: true },
    });
    // A conversation id from another tenant is indistinguishable from a missing one.
    if (!conversation) throw new NotFoundException({ code: 'CONVERSATION_NOT_FOUND', message: 'Conversation not found' });
    if (conversation.status === 'HUMAN_ACTIVE') {
      throw new BadRequestException({
        code: 'HUMAN_OWNS_CONVERSATION',
        message: 'A human agent owns this conversation; the AI will not reply until it is returned to AI mode',
      });
    }

    const recent = await this.prisma.db.message.findMany({
      where: { tenantId, conversationId },
      orderBy: { createdAt: 'desc' },
      take: this.config.agentMaxHistory,
      select: { direction: true, senderType: true, body: true, createdAt: true },
    });
    const historyDesc = recent.slice().reverse();

    const lastCustomerMessage = [...historyDesc].reverse().find((m) => m.senderType === 'CUSTOMER');
    if (!lastCustomerMessage?.body) {
      throw new BadRequestException({ code: 'NO_CUSTOMER_MESSAGE', message: 'Conversation has no customer message to answer' });
    }

    const totalConversations = await this.prisma.db.conversation.count({
      where: { tenantId, customerId: conversation.customerId },
    });

    const channel = conversation.channel === 'WEB' ? ('WEB' as const) : ('WHATSAPP' as const);

    // Website context is re-read from the session row, never taken from the request: a client
    // could otherwise claim to be on a product page it is not, and steer the answer.
    const pageContext =
      channel === 'WEB'
        ? await this.webContext(tenantId, conversation.id)
        : undefined;

    // Cross-channel recall: a web visitor who has linked their WhatsApp number gets the recent
    // WhatsApp turns as context, so "the one I asked about yesterday" still means something.
    // The WhatsApp path is untouched - it never reads web history.
    const crossChannel = channel === 'WEB' ? await this.crossChannelHistory(tenantId, conversation.customerId, conversationId) : [];

    const history: AgentMessage[] = [
      ...crossChannel,
      ...historyDesc
        .filter((m) => m.body)
        .map((m) => ({
          role: m.senderType === 'CUSTOMER' ? ('customer' as const) : m.senderType === 'AI' ? ('agent' as const) : ('human' as const),
          content: m.body as string,
          at: m.createdAt.toISOString(),
          via: null,
        })),
    ];

    const request: AgentRequest = {
      tenantId,
      conversationId,
      message: lastCustomerMessage.body,
      language: (conversation.customer.preferredLanguage === 'en' ? 'en' : 'ar') as 'ar' | 'en',
      channel,
      ...(pageContext ? { pageContext } : {}),
      customer: {
        customerId: conversation.customerId,
        displayName: conversation.customer.fullName,
        // WhatsApp: only a human-verified (ACTIVE) identity counts. Web: a verified email is an
        // equally real backend proof for an anonymous visitor, and it is the exact fact the order
        // tool gates on - so the classifier must not be told "unverified" and escalate anyway.
        verified:
          conversation.customer.status === 'ACTIVE' ||
          (channel === 'WEB' && Boolean(conversation.customer.emailVerifiedAt)),
        preferredLanguage: (conversation.customer.preferredLanguage === 'en' ? 'en' : 'ar') as 'ar' | 'en',
        tags: conversation.customer.tags,
        totalConversations,
        lastInteractionAt: conversation.customer.lastInteractionAt?.toISOString() ?? null,
        // Backend-derived identity - never parsed from the message text.
        phoneDigits:
          conversation.customer.normalizedPhone ??
          (/^[1-9]\d{7,14}$/.test(conversation.customer.identityKey)
            ? conversation.customer.identityKey
            : null),
        email: conversation.customer.email,
        // Verification is a backend fact (EmailChallenge), never something the model infers.
        emailVerified: Boolean(conversation.customer.emailVerifiedAt),
      },
      history,
      // Policies and refunds still have no source of truth; products and orders do.
      availableTools: [
        ...(this.commerce.enabled ? ['product_search', 'order_status'] : []),
        ...(this.knowledge.enabled ? ['knowledge_search'] : []),
      ],
    };

    const result = await this.graph.invoke(request);

    // Decision journal: cheap, queryable observability until Langfuse lands (Phase 9).
    await this.prisma.db.auditLog.create({
      data: {
        tenantId,
        actorType: 'AGENT',
        actorId: 'customer-service-supervisor',
        action: 'agent.decision',
        resourceType: 'conversation',
        resourceId: conversationId,
        metadata: {
          decision: result.decision,
          intent: result.intent,
          confidence: Number(result.confidence.toFixed(3)),
          escalationReason: result.escalationReason,
          language: result.language,
          model: result.model,
          latencyMs: result.latencyMs,
          calls: result.usage.calls,
          promptTokens: result.usage.promptTokens,
          completionTokens: result.usage.completionTokens,
          sent: options.send,
          channel,
          historyTurns: history.length,
          crossChannelTurns: crossChannel.length,
          cards: result.cards?.length ?? 0,
          // What the tool actually returned: the difference between "answered from real store
          // data" and "holding reply" has to be queryable after the fact (Phase 12 acceptance).
          factCount: result.factCount ?? 0,
          factsKind: result.factsKind ?? null,
          // Which rule routed the turn (Phase 14, Fix B): the escalation rate is only
          // reviewable if the journal says whether the planner or the classifier decided.
          planReason: result.planReason ?? null,
          // What a policy answer quoted (Phase 15): fee, free-over, ETA, COD switch and the
          // Medusa fields that answered - so "no card provider is configured" is auditable.
          policy: result.policy ?? null,
          // Phase 16: retrieved chunk ids/sources/scores + any policy conflict (both values).
          knowledge: result.knowledge ?? null,
        },
      },
    });

    let sentMessageId: string | null = null;
    let status: string = conversation.status;

    if (result.decision === 'escalate') {
      const updated = await this.prisma.db.conversation.update({
        where: { id: conversationId },
        data: { status: 'WAITING_FOR_HUMAN' },
        select: { status: true },
      });
      status = updated.status;
    } else {
      // The AI answered, so the ball is with the customer. Measured bug: a conversation
      // parked for a human stayed WAITING_FOR_HUMAN even after the agent replied, which
      // made the queue lie about who owns the thread.
      const updated = await this.prisma.db.conversation.update({
        where: { id: conversationId },
        data: { status: 'WAITING_FOR_CUSTOMER', lastMessageAt: new Date() },
        select: { status: true },
      });
      status = updated.status;
    }

    // The model is not trusted to obey the "no emoji" rule, and a voice engine reads an
    // emoji out loud. Strip once here so both the text and the voice path are clean.
    const reply = stripEmoji(result.reply);
    if (reply !== result.reply) {
      this.logger.debug(`Stripped emoji from the reply for conversation ${conversationId}`);
    }

    // Cards/chips ride along with the web message; WhatsApp ignores them (plain text transport).
    const metadata: Prisma.InputJsonValue | null =
      result.cards?.length || result.chips?.length
        ? {
            ...(result.cards?.length ? { cards: result.cards as unknown as Prisma.InputJsonValue } : {}),
            ...(result.chips?.length ? { chips: result.chips as unknown as Prisma.InputJsonValue } : {}),
          }
        : null;

    if (options.send) {
      // Voice stays WhatsApp-only: mirroring a voice note is meaningless in a browser, and the
      // dispatcher refuses it rather than silently degrading, so the decision is made here.
      // The TTS voices are Arabic and English only: another language is sent as text rather
      // than read aloud with the wrong voice.
      const voiceLanguage = result.language === 'ar' || result.language === 'en';
      if (options.asVoice && voiceLanguage && this.outbound.supportsVoice(conversation.channel)) {
        const voice = await this.media.synthesize(reply, result.language as 'ar' | 'en');
        if (voice) {
          await options.beforeSend?.({ text: reply, kind: 'voice' });
          const sent = await this.outbound.send(tenantId, conversationId, {
            kind: 'voice',
            base64: voice.base64,
            mimetype: voice.mimetype,
            senderType: 'AI',
          });
          sentMessageId = sent.messageId;
        } else {
          this.logger.warn(`Voice synthesis failed for conversation ${conversationId} - falling back to text`);
        }
      }
    }

    if (options.send && !sentMessageId) {
      await options.beforeSend?.({ text: reply, kind: 'text' });
      const delivered = await this.outbound.send(tenantId, conversationId, {
        kind: 'text',
        text: reply,
        senderType: 'AI',
        metadata,
      });
      sentMessageId = delivered.messageId;
    }

    this.logger.log(
      `agent ${result.decision}/${result.intent} conf=${result.confidence.toFixed(2)} ` +
        `${result.latencyMs}ms calls=${result.usage.calls} channel=${channel} sent=${Boolean(sentMessageId)}`,
    );

    return {
      decision: result.decision,
      intent: result.intent,
      confidence: result.confidence,
      language: result.language,
      reply,
      escalationReason: result.escalationReason,
      latencyMs: result.latencyMs,
      model: result.model,
      usage: result.usage,
      sentMessageId,
      conversationStatus: status,
      channel,
    };
  }

  /** Page context for a web conversation, read from the session row (backend-derived). */
  private async webContext(tenantId: string, conversationId: string) {
    const session = await this.prisma.db.webSession.findFirst({
      where: { tenantId, conversationId },
      orderBy: { lastSeenAt: 'desc' },
      select: { pageContext: true, market: true, cartId: true },
    });
    if (!session) return undefined;

    const raw = (session.pageContext ?? {}) as {
      path?: unknown;
      productHandle?: unknown;
      cartId?: unknown;
      market?: unknown;
      currency?: unknown;
    };
    const str = (v: unknown, max: number): string | undefined =>
      typeof v === 'string' && v.length > 0 ? v.slice(0, max) : undefined;

    const context = {
      ...(str(raw.path, 200) ? { path: str(raw.path, 200) } : {}),
      ...(str(raw.productHandle, 120) ? { productHandle: str(raw.productHandle, 120) } : {}),
      ...(str(session.cartId ?? raw.cartId, 128) ? { cartId: str(session.cartId ?? raw.cartId, 128) } : {}),
      ...(str(session.market ?? raw.market, 8) ? { market: str(session.market ?? raw.market, 8)?.toUpperCase() } : {}),
      ...(str(raw.currency, 3) ? { currency: str(raw.currency, 3)?.toLowerCase() } : {}),
    };
    return Object.keys(context).length > 0 ? context : undefined;
  }

  /**
   * The customer's recent turns from the OTHER channel (Phase 12).
   *
   * Only used when answering on the web, and only from an already-linked customer (the call is
   * keyed by customerId, so an anonymous visitor simply has nothing else). It gives the agent
   * continuity without changing one byte of the WhatsApp reply path.
   */
  private async crossChannelHistory(
    tenantId: string,
    customerId: string,
    conversationId: string,
  ): Promise<AgentMessage[]> {
    const rows = await this.prisma.db.message.findMany({
      where: {
        tenantId,
        conversationId: { not: conversationId },
        body: { not: null },
        conversation: { customerId },
      },
      orderBy: { createdAt: 'desc' },
      take: CROSS_CHANNEL_TURNS,
      select: { senderType: true, body: true, createdAt: true, channel: true },
    });
    return rows
      .slice()
      .reverse()
      .map((m) => ({
        role: m.senderType === 'CUSTOMER' ? ('customer' as const) : m.senderType === 'AI' ? ('agent' as const) : ('human' as const),
        content: m.body as string,
        at: m.createdAt.toISOString(),
        via: m.channel === 'WEB' ? ('web' as const) : ('whatsapp' as const),
      }));
  }
}
