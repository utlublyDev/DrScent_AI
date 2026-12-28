import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  UnauthorizedException,
} from '@nestjs/common';
import type { Response } from 'express';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Queue } from 'bullmq';
import type { Conversation, Message, Prisma } from '@drscent/database';
import { normalizePhone, type WebchatMessageInput, type WebchatSessionInput } from '@drscent/shared';
import { INBOUND_QUEUE } from '../../common/queue/queue.module';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { AppConfig } from '../../config/app-config.service';
import { ConversationsService } from '../conversations/conversations.service';
import { CustomersService } from '../customers/customers.service';
import { VerificationService } from '../verification/verification.service';
import { issueCode, matchesCode } from '../verification/code-hash';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { emailCodeSentText, greetingChips, greetingFor, phoneCodeSentText, phoneLinkCodeText } from './web-copy';

/** What the widget renders for one message. Cards/chips are null on WhatsApp-only extras. */
export interface WebMessageView {
  id: string;
  direction: string;
  senderType: string;
  body: string | null;
  createdAt: string;
  cards?: unknown[];
  chips?: string[];
}

interface SessionRow {
  id: string;
  tenantId: string;
  customerId: string | null;
  conversationId: string | null;
  locale: string;
  market: string | null;
  cartId: string | null;
  pageContext: Prisma.JsonValue;
  expiresAt: Date;
  lastSeenAt: Date;
}

/**
 * The website channel.
 *
 * One brain, two channels: this service owns only what is *web-specific* - the bearer-token
 * session, the SSE stream, and the identity proofs a browser can perform (email OTP, phone
 * OTP over WhatsApp). Every message it stores is a normal Message row with channel=WEB, so
 * the agent, the status machine (WAITING_FOR_HUMAN / HUMAN_ACTIVE) and the audit trail are
 * the same ones WhatsApp uses.
 *
 * Security posture:
 *   * the browser holds a 256-bit token; only its SHA-256 lives in the database;
 *   * tenant, customer and conversation are resolved from that token - never from the body;
 *   * an anonymous visitor can chat and browse the catalogue, but order data stays gated on a
 *     backend-verified email (packages/ai gather node), so no prompt can unlock it;
 *   * phone linking marks the PHONE customer verified only after a code was delivered over
 *     WhatsApp and echoed back, then reuses the Phase 3 merge.
 */
@Injectable()
export class WebchatService implements OnModuleDestroy {
  private readonly logger = new Logger(WebchatService.name);
  /** How many turns of the visitor's own thread the widget reloads on resume. */
  private static readonly HISTORY_LIMIT = 50;
  /**
   * Teardown callbacks for every open SSE stream. Long-lived response timers are the one
   * thing that can keep the event loop alive after app.close(); without this the process
   * lingers as a zombie that has already lost its Prisma client and HTTP listener.
   */
  private readonly streams = new Set<() => void>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly redis: RedisService,
    @Inject(INBOUND_QUEUE) private readonly queue: Queue,
    private readonly conversations: ConversationsService,
    private readonly customers: CustomersService,
    private readonly verification: VerificationService,
    private readonly whatsapp: WhatsappService,
  ) {}

  // ---------------------------------------------------------------- sessions

  /**
   * Creates a session, or resumes the one the token points at.
   *
   * Resume is deliberately lenient: an unknown or expired token mints a fresh session instead
   * of erroring, because a visitor whose 24h session lapsed should get a usable widget rather
   * than a dead one. The endpoints that carry data (messages, stream, verification) are strict.
   */
  async createOrResume(
    input: WebchatSessionInput,
    meta: { ip?: string; userAgent?: string },
  ): Promise<Record<string, unknown>> {
    if (input.token) {
      const existing = await this.findSession(input.token);
      if (existing) {
        const refresh = await this.prisma.db.webSession.update({
          where: { id: existing.id },
          data: {
            lastSeenAt: new Date(),
            locale: input.locale,
            ...(input.market ? { market: input.market } : {}),
            ...(input.cartId ? { cartId: input.cartId } : {}),
            ...(input.pageContext ? { pageContext: input.pageContext as Prisma.InputJsonValue } : {}),
          },
        });
        return this.sessionView(refresh, { greeting: false });
      }
    }

    await this.rateLimit(
      `rl:websession:${meta.ip ?? 'unknown'}`,
      this.config.webchatSessionRateLimit,
      3_600,
      'Too many chat sessions from this address, try again later',
    );

    const tenant = await this.resolveTenant();
    const token = randomBytes(32).toString('base64url');
    const tokenHash = this.hashToken(token);

    const customer = await this.prisma.db.customer.create({
      data: {
        tenantId: tenant.id,
        // Opaque, backend-generated identity - the visitor never supplies it and cannot guess it.
        identityKey: `web:${randomUUID()}`,
        identityKind: 'WEB',
        preferredLanguage: input.locale,
        // Anonymous until proven: no order data may be released for a PENDING web identity.
        status: 'PENDING',
        tags: ['web-anonymous'],
        notes: 'Created by the website chat widget (anonymous visitor).',
      },
      select: { id: true },
    });

    const conversation = await this.conversations.getOrCreateOpenConversation(
      tenant.id,
      customer.id,
      null,
      input.locale,
      'WEB',
    );

    const session = await this.prisma.db.webSession.create({
      data: {
        tenantId: tenant.id,
        customerId: customer.id,
        conversationId: conversation.id,
        tokenHash,
        locale: input.locale,
        // The widget may declare the market either at the top level or inside page context.
        market: input.market ?? input.pageContext?.market ?? null,
        cartId: input.cartId ?? input.pageContext?.cartId ?? null,
        pageContext: (input.pageContext ?? {}) as Prisma.InputJsonValue,
        userAgent: meta.userAgent?.slice(0, 256) ?? null,
        expiresAt: new Date(Date.now() + this.config.webchatSessionTtlHours * 3_600_000),
      },
    });

    await this.audit({
      tenantId: tenant.id,
      actorType: 'CUSTOMER_WEB',
      actorId: session.id,
      action: 'webchat.session_created',
      resourceType: 'conversation',
      resourceId: conversation.id,
      metadata: { locale: input.locale, market: input.market ?? null },
      ip: meta.ip,
    });

    return this.sessionView(session, { greeting: true, token });
  }

  /** Full history for a resuming widget. */
  async history(token: string): Promise<Record<string, unknown>> {
    const session = await this.requireSession(token);
    return this.sessionView(session, { greeting: false });
  }

  // ---------------------------------------------------------------- messages

  /**
   * Stores one visitor message and queues the agent.
   *
   * 202, not 200: the reply arrives on the stream. `clientMessageId` is the idempotency key,
   * so a retried POST after a dropped response returns the row it already created instead of
   * asking the agent twice.
   */
  async postMessage(
    token: string,
    input: WebchatMessageInput,
    meta: { ip?: string },
  ): Promise<{ messageId: string; conversationId: string; duplicate: boolean; status: string }> {
    const session = await this.requireSession(token);
    await this.rateLimit(
      `rl:webmsg:${session.id}`,
      this.config.webchatMessageRateLimit,
      60,
      'Too many messages - slow down a moment',
    );

    const conversation = await this.conversationFor(session);

    // Page context is stored, not trusted at reply time: the agent re-reads it from this row.
    if (input.pageContext) {
      await this.prisma.db.webSession.update({
        where: { id: session.id },
        data: {
          lastSeenAt: new Date(),
          pageContext: input.pageContext as Prisma.InputJsonValue,
          ...(input.pageContext.market ? { market: input.pageContext.market } : {}),
          ...(input.pageContext.cartId ? { cartId: input.pageContext.cartId } : {}),
        },
      });
    } else {
      await this.prisma.db.webSession.update({ where: { id: session.id }, data: { lastSeenAt: new Date() } });
    }

    const appended = await this.conversations.appendWebInboundMessage({
      tenantId: session.tenantId,
      conversation,
      body: input.text,
      externalId: input.clientMessageId,
    });

    if (session.customerId) {
      await this.prisma.db.customer
        .update({ where: { id: session.customerId }, data: { lastInteractionAt: new Date() } })
        .catch(() => undefined);
    }

    // The queue is shared with WhatsApp: the job payload says which channel to run.
    if (appended.created && this.config.webchatAutoReplyEnabled) {
      await this.queue.add(
        'inbound',
        { webMessageId: appended.message.id },
        { jobId: `web-${appended.message.id}`, removeOnComplete: { age: 3_600, count: 5_000 } },
      );
      this.logger.log(`Web message ${appended.message.id} queued for conversation ${conversation.id}`);
    }

    return {
      messageId: appended.message.id,
      conversationId: conversation.id,
      duplicate: !appended.created,
      status: appended.conversation.status,
    };
  }

/** The raw row a web job points at, for the inbound pipeline (which owns the agent call). */
  async findWebMessage(messageId: string) {
    const message = await this.prisma.db.message.findUnique({
      where: { id: messageId },
      include: { conversation: { include: { customer: true } } },
    });
    if (!message || message.channel !== 'WEB' || message.direction !== 'INBOUND') return null;
    return message;
  }

  // ------------------------------------------------------------------ stream

  /**
   * Server-sent events for one conversation.
   *
   * Implemented as a short DB poll rather than an in-process bus: the agent can run in a
   * different worker/process, and a poll of an indexed (conversationId, createdAt) range costs
   * almost nothing at one tick per second. EventSource cannot set headers, so the token rides
   * the query string.
   */
  async stream(
    token: string,
    after: string | undefined,
    res: Response,
    onClose: (cb: () => void) => void,
  ): Promise<void> {
    const session = await this.requireSession(token);
    const conversation = await this.conversationFor(session);

    let cursor = new Date();
    if (after) {
      const anchor = await this.prisma.db.message.findFirst({
        where: { id: after, tenantId: session.tenantId, conversationId: conversation.id },
        select: { createdAt: true },
      });
      if (anchor) cursor = anchor.createdAt;
    }

    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
    });
    const write = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    write('ready', {
      sessionId: session.id,
      conversationId: conversation.id,
      status: conversation.status,
      locale: session.locale,
    });

    let busy = false;
    let lastStatus = conversation.status;
    let typing = false;

    const tick = async (): Promise<void> => {
      if (busy) return;
      busy = true;
      try {
        const rows = await this.prisma.db.message.findMany({
          where: { tenantId: session.tenantId, conversationId: conversation.id, createdAt: { gt: cursor } },
          orderBy: { createdAt: 'asc' },
          take: 50,
          select: {
            id: true,
            direction: true,
            senderType: true,
            body: true,
            createdAt: true,
            metadata: true,
          },
        });
        for (const row of rows) {
          cursor = row.createdAt;
          write('message', toView(row));
        }

        const current = await this.prisma.db.conversation.findFirst({
          where: { id: conversation.id, tenantId: session.tenantId },
          select: { status: true },
        });
        if (current && current.status !== lastStatus) {
          lastStatus = current.status;
          write('status', { status: current.status });
        }

        // "typing…" while the agent is composing: the visitor wrote last and nobody owns the thread.
        const last = await this.prisma.db.message.findFirst({
          where: { tenantId: session.tenantId, conversationId: conversation.id },
          orderBy: { createdAt: 'desc' },
          select: { direction: true },
        });
        const shouldType =
          last?.direction === 'INBOUND' &&
          this.config.webchatAutoReplyEnabled &&
          ['NEW', 'AI_ACTIVE', 'WAITING_FOR_CUSTOMER'].includes(lastStatus);
        if (shouldType !== typing) {
          typing = shouldType;
          write('typing', { on: typing });
        }
      } catch (err) {
        this.logger.warn(`Stream poll failed for ${conversation.id}: ${err instanceof Error ? err.message : err}`);
      } finally {
        busy = false;
      }
    };

    const streams = this.streams;
    const stop = (): void => {
      if (!streams.delete(stop)) return;
      clearInterval(poll);
      clearInterval(beat);
      if (!res.writableEnded) res.end();
    };
    const poll = setInterval(() => void tick(), 1_000);
    const beat = setInterval(() => res.write(': ping\n\n'), 15_000);
    // Neither timer should ever be the last handle holding the process open.
    poll.unref?.();
    beat.unref?.();
    // Registered before the request-close hook so a shutdown ends the response too: the
    // browser EventSource reconnects, and the process can actually exit.
    this.streams.add(stop);
    onClose(stop);
    void tick();
  }

  /**
   * Ends every open SSE stream and clears its timers. Runs inside app.close() before the
   * HTTP server completes shutdown, so SIGTERM no longer leaves a half-dead process whose
   * Prisma client is gone but whose poll intervals keep firing.
   */
  onModuleDestroy(): void {
    if (this.streams.size === 0) return;
    this.logger.log(`Closing ${this.streams.size} open webchat stream(s) for shutdown`);
    for (const stop of [...this.streams]) {
      try {
        stop();
      } catch (err) {
        this.logger.warn(`Stream teardown failed: ${err instanceof Error ? err.message : err}`);
      }
    }
    this.streams.clear();
  }

  // ------------------------------------------------------------- verification

  /**
   * Starts the email OTP for the visiting customer. VerificationService owns the code, the
   * hash and the mail transport; this method only scopes it to the session's own customer.
   */
  async startEmailVerification(token: string, email: string, meta: { ip?: string }) {
    const session = await this.requireSession(token);
    const customerId = await this.requireCustomerId(session);
    await this.rateLimit(`rl:webotp:${session.id}`, 5, 600, 'Too many verification attempts - try again later');

    const started = await this.verification.start(session.tenantId, customerId, email);
    await this.audit({
      tenantId: session.tenantId,
      actorType: 'CUSTOMER_WEB',
      actorId: session.id,
      action: 'customer.web_email_otp_requested',
      resourceType: 'customer',
      resourceId: customerId,
      metadata: { reused: started.reused },
      ip: meta.ip,
    });

    return {
      requested: true,
      reused: started.reused,
      expiresAt: started.expiresAt,
      message: emailCodeSentText(session.locale === 'ar' ? 'ar' : 'en', this.config.otpValidityMinutes, started.reused),
    };
  }

  /** Confirms the email code. Only VerificationService decides whether it is valid. */
  async confirmEmailVerification(token: string, code: string, meta: { ip?: string }) {
    const session = await this.requireSession(token);
    const customerId = await this.requireCustomerId(session);
    const outcome = await this.verification.verify(session.tenantId, customerId, code);

    if (outcome === 'verified') {
      await this.audit({
        tenantId: session.tenantId,
        actorType: 'CUSTOMER_WEB',
        actorId: session.id,
        action: 'customer.email_verified',
        resourceType: 'customer',
        resourceId: customerId,
        metadata: { channel: 'web', method: 'email_otp' },
        ip: meta.ip,
      });
    }
    return { outcome, emailVerified: outcome === 'verified' };
  }

  /**
   * Sends a code over WhatsApp to the phone customer this visitor claims.
   *
   * The response is identical whether or not that number has an account (no existence oracle
   * for an anonymous browser), and the code is delivered by the platform's own WhatsApp
   * session - proving control of the number is what makes the later link safe.
   */
  async startPhoneLink(token: string, phoneNumber: string, meta: { ip?: string }) {
    const session = await this.requireSession(token);
    const normalized = normalizePhone(phoneNumber);
    if (!normalized) {
      throw new BadRequestException({
        code: 'PHONE_UNVERIFIABLE',
        message: 'That phone number could not be understood - send it with the country code',
      });
    }
    await this.rateLimit(`rl:webphone:${session.id}`, 5, 600, 'Too many verification attempts - try again later');

    const expiresAt = new Date(Date.now() + this.config.otpValidityMinutes * 60_000);
    const phoneCustomer = await this.prisma.db.customer.findFirst({
      where: {
        tenantId: session.tenantId,
        deletedAt: null,
        OR: [{ identityKey: normalized.digits }, { normalizedPhone: normalized.digits }],
      },
      select: { id: true, preferredLanguage: true, status: true },
    });

    const locale = session.locale === 'ar' ? 'ar' : 'en';
    if (!phoneCustomer) {
      // Nothing to link. Say the same thing we would say if it worked.
      this.logger.log(`Phone link requested for an unknown number in tenant ${session.tenantId}`);
      return { requested: true, expiresAt, message: phoneCodeSentText(locale) };
    }

    const { code, codeHash } = issueCode();
    const challenge = await this.prisma.db.phoneChallenge.create({
      data: {
        tenantId: session.tenantId,
        webSessionId: session.id,
        phoneCustomerId: phoneCustomer.id,
        phoneDigits: normalized.digits,
        codeHash,
        expiresAt,
      },
    });

    try {
      await this.whatsapp.sendText({
        tenantId: session.tenantId,
        chatId: `${normalized.digits}@c.us`,
        text: phoneLinkCodeText(code, this.config.otpValidityMinutes),
        senderType: 'SYSTEM',
      });
    } catch (err) {
      // Never leave a code alive that the customer cannot receive.
      await this.prisma.db.phoneChallenge
        .update({ where: { id: challenge.id }, data: { consumedAt: new Date() } })
        .catch(() => undefined);
      this.logger.error(
        `Phone OTP delivery failed for customer ${phoneCustomer.id}: ${err instanceof Error ? err.message : err}`,
      );
      throw new BadRequestException({
        code: 'WHATSAPP_DELIVERY_FAILED',
        message: 'We could not send the WhatsApp code to that number right now',
      });
    }

    await this.audit({
      tenantId: session.tenantId,
      actorType: 'CUSTOMER_WEB',
      actorId: session.id,
      action: 'customer.web_phone_otp_sent',
      resourceType: 'customer',
      resourceId: phoneCustomer.id,
      metadata: { channel: 'whatsapp' },
      ip: meta.ip,
    });

    return { requested: true, expiresAt, message: phoneCodeSentText(locale) };
  }

  /**
   * Confirms the WhatsApp code and folds this anonymous web identity into the phone customer.
   *
   * Receiving the code proves control of that WhatsApp account, so the PHONE customer is marked
   * ACTIVE (audited) and the Phase 3 merge moves the web conversation, memories and preferences
   * onto it. The session is then repointed; nothing is ever merged without a proven code.
   */
  async confirmPhoneLink(token: string, code: string, meta: { ip?: string }) {
    const session = await this.requireSession(token);
    const challenge = await this.prisma.db.phoneChallenge.findFirst({
      where: { tenantId: session.tenantId, webSessionId: session.id, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!challenge) return { outcome: 'no_challenge' as const, linked: false };

    if (challenge.expiresAt.getTime() < Date.now()) {
      await this.prisma.db.phoneChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });
      return { outcome: 'expired' as const, linked: false };
    }
    if (challenge.attempts >= this.config.otpMaxAttempts) {
      await this.prisma.db.phoneChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });
      return { outcome: 'too_many_attempts' as const, linked: false };
    }
    if (!matchesCode(challenge.codeHash, code)) {
      const updated = await this.prisma.db.phoneChallenge.update({
        where: { id: challenge.id },
        data: { attempts: { increment: 1 } },
        select: { attempts: true },
      });
      if (updated.attempts >= this.config.otpMaxAttempts) {
        await this.prisma.db.phoneChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });
        return { outcome: 'too_many_attempts' as const, linked: false };
      }
      return { outcome: 'wrong_code' as const, linked: false };
    }

    const phoneCustomer = await this.prisma.db.customer.findFirst({
      where: { id: challenge.phoneCustomerId, tenantId: session.tenantId, deletedAt: null },
      select: { id: true, status: true },
    });
    if (!phoneCustomer) return { outcome: 'no_customer' as const, linked: false };

    await this.prisma.db.$transaction(async (tx) => {
      await tx.phoneChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });
      if (phoneCustomer.status !== 'ACTIVE') {
        // Proven control of the WhatsApp account is a verified identity.
        await tx.customer.update({
          where: { id: phoneCustomer.id },
          data: { status: 'ACTIVE', tags: { push: 'otp-verified' } },
        });
      }
      await tx.auditLog.create({
        data: {
          tenantId: session.tenantId,
          actorType: 'CUSTOMER_WEB',
          actorId: session.id,
          action: 'customer.phone_verified',
          resourceType: 'customer',
          resourceId: phoneCustomer.id,
          metadata: { channel: 'whatsapp', method: 'phone_otp' },
          ipAddress: meta.ip ?? null,
        },
      });
    });

    const sourceCustomerId = session.customerId;
    let movedConversations = 0;
    if (sourceCustomerId && sourceCustomerId !== phoneCustomer.id) {
      const merged = await this.customers.merge(
        session.tenantId,
        phoneCustomer.id,
        { sourceCustomerId, reason: 'Website chat session linked by WhatsApp OTP' },
        { ip: meta.ip },
      );
      movedConversations = merged.movedConversations;
    }

    // The merge deleted the anonymous row, so the session's pointer was nulled by the FK rule.
    const conversation = await this.conversationFor({ ...session, customerId: phoneCustomer.id });
    await this.prisma.db.webSession.update({
      where: { id: session.id },
      data: { customerId: phoneCustomer.id, conversationId: conversation.id },
    });

    await this.audit({
      tenantId: session.tenantId,
      actorType: 'CUSTOMER_WEB',
      actorId: session.id,
      action: 'customer.web_linked',
      resourceType: 'customer',
      resourceId: phoneCustomer.id,
      metadata: { movedConversations, conversationId: conversation.id },
      ip: meta.ip,
    });

    return {
      outcome: 'linked' as const,
      linked: true,
      customerId: phoneCustomer.id,
      conversationId: conversation.id,
      movedConversations,
    };
  }

  // --------------------------------------------------------------- delivery

  /**
   * Persists an outbound web message. This is what OutboundDispatcher calls; the SSE poll
   * picks it up, so delivery is durable (a dropped stream never loses the reply).
   */
  async deliver(input: {
    tenantId: string;
    conversationId: string;
    body: string;
    senderType: 'AI' | 'AGENT' | 'SYSTEM';
    senderUserId?: string | null;
    metadata?: Prisma.InputJsonValue | null;
  }): Promise<{ messageId: string; providerMessageId: null }> {
    const stored = await this.conversations.appendOutboundMessage({
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      senderType: input.senderType,
      senderUserId: input.senderUserId ?? null,
      body: input.body,
      externalId: null,
      status: 'SENT',
      channel: 'WEB',
      metadata: input.metadata ?? null,
    });
    await this.conversations.touchConversationById(input.conversationId, new Date());
    return { messageId: stored.id, providerMessageId: null };
  }

  // ------------------------------------------------------------------ helpers

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  private async resolveTenant(): Promise<{ id: string; defaultLanguage: string }> {
    const tenant = await this.prisma.db.tenant.findFirst({
      where: { slug: this.config.webchatTenantSlug, deletedAt: null, status: 'ACTIVE' },
      select: { id: true, defaultLanguage: true },
    });
    if (!tenant) {
      throw new NotFoundException({
        code: 'WEBCHAT_TENANT_NOT_CONFIGURED',
        message: 'The website chat is not configured for any active tenant',
      });
    }
    return tenant;
  }

  /** Strict lookup: expired, revoked and unknown tokens are all the same 401. */
  private async requireSession(token: string): Promise<SessionRow> {
    const session = await this.findSession(token);
    if (!session) {
      throw new UnauthorizedException({
        code: 'INVALID_SESSION',
        message: 'Unknown, expired or revoked chat session - start a new one',
      });
    }
    return session;
  }

  private async findSession(token: string): Promise<SessionRow | null> {
    return this.prisma.db.webSession.findFirst({
      where: { tokenHash: this.hashToken(token), revokedAt: null, expiresAt: { gt: new Date() } },
      select: {
        id: true,
        tenantId: true,
        customerId: true,
        conversationId: true,
        locale: true,
        market: true,
        cartId: true,
        pageContext: true,
        expiresAt: true,
        lastSeenAt: true,
      },
    });
  }

  /** The customer this session speaks for, creating one if the link flow nulled it. */
  private async requireCustomerId(session: SessionRow): Promise<string> {
    if (session.customerId) return session.customerId;
    const customer = await this.prisma.db.customer.create({
      data: {
        tenantId: session.tenantId,
        identityKey: `web:${randomUUID()}`,
        identityKind: 'WEB',
        preferredLanguage: session.locale === 'ar' ? 'ar' : 'en',
        status: 'PENDING',
        tags: ['web-anonymous'],
        notes: 'Re-created for an existing web session.',
      },
      select: { id: true },
    });
    await this.prisma.db.webSession.update({ where: { id: session.id }, data: { customerId: customer.id } });
    session.customerId = customer.id;
    return customer.id;
  }

  /** The session's open WEB conversation; a resolved/closed thread starts a new one. */
  private async conversationFor(session: SessionRow): Promise<Conversation> {
    if (session.conversationId) {
      const current = await this.prisma.db.conversation.findFirst({
        where: { id: session.conversationId, tenantId: session.tenantId },
      });
      if (current && current.status !== 'RESOLVED' && current.status !== 'CLOSED') return current;
    }
    const customerId = await this.requireCustomerId(session);
    const conversation = await this.conversations.getOrCreateOpenConversation(
      session.tenantId,
      customerId,
      null,
      session.locale === 'ar' ? 'ar' : 'en',
      'WEB',
    );
    await this.prisma.db.webSession.update({
      where: { id: session.id },
      data: { conversationId: conversation.id, customerId },
    });
    session.conversationId = conversation.id;
    return conversation;
  }

  private async sessionView(
    session: SessionRow,
    options: { greeting: boolean; token?: string },
  ): Promise<Record<string, unknown>> {
    const conversationId = session.conversationId;
    const rows = conversationId
      ? await this.prisma.db.message.findMany({
          where: { tenantId: session.tenantId, conversationId },
          orderBy: { createdAt: 'desc' },
          take: WebchatService.HISTORY_LIMIT,
          select: { id: true, direction: true, senderType: true, body: true, createdAt: true, metadata: true },
        })
      : [];

    const history = rows.slice().reverse().map((row) => toView(row));
    const conversation = conversationId
      ? await this.prisma.db.conversation.findFirst({
          where: { id: conversationId, tenantId: session.tenantId },
          select: { status: true },
        })
      : null;
    const customer = session.customerId
      ? await this.prisma.db.customer.findFirst({
          where: { id: session.customerId, tenantId: session.tenantId },
          select: { email: true, emailVerifiedAt: true, identityKind: true, status: true },
        })
      : null;

    const locale = session.locale === 'ar' ? 'ar' : 'en';
    return {
      sessionId: session.id,
      ...(options.token ? { token: options.token } : {}),
      conversationId,
      locale,
      market: session.market,
      // Cart + page context travel back so the widget can restore its own state on reload.
      cartId: session.cartId,
      pageContext: session.pageContext,
      expiresAt: session.expiresAt,
      status: conversation?.status ?? 'NEW',
      greeting: options.greeting && history.length === 0 ? greetingFor(locale) : null,
      chips: greetingChips(locale),
      history,
      identity: {
        // Phone ownership was proven when the account was linked by OTP.
        linked: Boolean(customer && customer.identityKind === 'PHONE'),
        emailVerified: Boolean(customer?.emailVerifiedAt),
        email: customer?.emailVerifiedAt ? customer.email : null,
      },
    };
  }

  private async rateLimit(key: string, limit: number, windowSeconds: number, message: string): Promise<void> {
    const bucket = Math.floor(Date.now() / (windowSeconds * 1000));
    const redisKey = `${key}:${bucket}`;
    const client = await this.redis.ready();
    const count = await client.incr(redisKey);
    if (count === 1) await client.expire(redisKey, windowSeconds + 15);
    if (count > limit) {
      this.logger.warn(`Webchat rate limit hit on ${key} (${count}/${limit} per ${windowSeconds}s)`);
      throw new HttpException({ code: 'RATE_LIMITED', message }, HttpStatus.TOO_MANY_REQUESTS);
    }
  }

  private async audit(input: {
    tenantId: string;
    actorType: string;
    actorId: string | null;
    action: string;
    resourceType: string;
    resourceId: string;
    metadata?: Record<string, unknown>;
    ip?: string;
  }): Promise<void> {
    await this.prisma.db.auditLog
      .create({
        data: {
          tenantId: input.tenantId,
          actorType: input.actorType,
          actorId: input.actorId,
          action: input.action,
          resourceType: input.resourceType,
          resourceId: input.resourceId,
          metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
          ipAddress: input.ip ?? null,
        },
      })
      .catch((err: unknown) =>
        this.logger.warn(`Audit write failed (${input.action}): ${err instanceof Error ? err.message : err}`),
      );
  }
}

/** Message row -> widget view. Cards/chips travel inside `metadata`. */
function toView(row: {
  id: string;
  direction: string;
  senderType: string;
  body: string | null;
  createdAt: Date;
  metadata?: Prisma.JsonValue;
}): WebMessageView {
  const meta = (row.metadata ?? null) as { cards?: unknown[]; chips?: string[] } | null;
  return {
    id: row.id,
    direction: row.direction,
    senderType: row.senderType,
    body: row.body,
    createdAt: row.createdAt.toISOString(),
    ...(meta?.cards?.length ? { cards: meta.cards } : {}),
    ...(meta?.chips?.length ? { chips: meta.chips } : {}),
  };
}
