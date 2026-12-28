import { Inject, Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { WHATSAPP_PROVIDER, type IdentityKind, type NormalizedInboundMessage, type WhatsAppProvider } from '@drscent/whatsapp';
import { INBOUND_QUEUE } from '../../common/queue/queue.module';
import { PrismaService } from '../../common/prisma/prisma.service';
import { ConversationsService, isUniqueViolation } from '../conversations/conversations.service';
import { AppConfig } from '../../config/app-config.service';
import { AgentService } from '../agents/agent.service';
import { SessionsService } from '../whatsapp/sessions.service';
import { WhatsappService } from '../whatsapp/whatsapp.service';
import { OutboundGuardService } from '../whatsapp/outbound-guard.service';
import { VerificationService, looksLikeEmailAttempt } from '../verification/verification.service';
import { otpReply } from '../verification/otp-replies';
import { MediaService } from '../media/media.service';
import { WebchatService } from '../webchat/webchat.service';
import { detectLanguageFromText } from '@drscent/ai';
import { remainingTypingMs, sleep, typingDelayMs } from '../whatsapp/human-pacing';
import { isOptOutMessage } from '../whatsapp/opt-out';
import { mayAiAnswer } from './answer-policy';

@Injectable()
export class InboundService {
  private readonly logger = new Logger(InboundService.name);

  constructor(
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    @Inject(INBOUND_QUEUE) private readonly queue: Queue,
    private readonly prisma: PrismaService,
    private readonly sessions: SessionsService,
    private readonly conversations: ConversationsService,
    private readonly config: AppConfig,
    private readonly agents: AgentService,
    private readonly whatsapp: WhatsappService,
    private readonly guard: OutboundGuardService,
    private readonly verification: VerificationService,
    private readonly media: MediaService,
    private readonly webchat: WebchatService,
  ) {}

  /**
   * Runs the shared agent for one stored website message (Phase 12).
   *
   * Same brain, same status machine, same decision journal as `process()` - the only differences
   * are the transport (the dispatcher stores a WEB message that the SSE stream delivers) and the
   * absence of WhatsApp-only steps (read receipts, typing bubbles, media downloads, and the
   * in-chat email OTP flow: on the web, identity proofs are explicit API calls).
   *
   * Silence rules are identical to WhatsApp: a thread parked for a human, owned by a human, or
   * belonging to a blocked customer never gets an AI reply.
   */
  async processWebMessage(webMessageId: string): Promise<void> {
    const message = await this.webchat.findWebMessage(webMessageId);
    if (!message) {
      this.logger.warn(`Web message ${webMessageId} is missing or not an inbound web message - skipping`);
      return;
    }
    const conversation = message.conversation;

    if (!this.config.webchatAutoReplyEnabled) {
      this.logger.log(`Web auto-reply disabled - message ${message.id} stored, waiting for a human`);
      return;
    }
    const humanInThread =
      conversation.status === 'WAITING_FOR_HUMAN'
        ? (await this.prisma.db.message.count({
            where: { tenantId: conversation.tenantId, conversationId: conversation.id, senderType: 'AGENT' },
          })) > 0
        : false;
    if (!mayAiAnswer(conversation.status, humanInThread)) {
      this.logger.log(`Web conversation ${conversation.id} is ${conversation.status} - the AI stays silent`);
      return;
    }
    if (conversation.customer.status === 'BLOCKED') {
      this.logger.warn(`Web customer ${conversation.customerId} is BLOCKED - not answering`);
      return;
    }

    try {
      const outcome = await this.agents.replyTo(conversation.tenantId, conversation.id, { send: true });
      this.logger.log(
        `Web auto-reply sent for conversation ${conversation.id}: ${outcome.decision}/${outcome.intent}`,
      );
    } catch (err) {
      // The visitor's message is already stored; a failed model call must never lose it.
      this.logger.error(
        `Web auto-reply failed for conversation ${conversation.id}: ${err instanceof Error ? err.message : err}`,
      );
    }
  }

  /**
   * Processes one stored webhook event. Safe to call twice: the message insert is
   * idempotent and the event is marked PROCESSED only after the work commits.
   */
  async process(webhookEventId: string): Promise<void> {
    const event = await this.prisma.db.webhookEvent.findUnique({ where: { id: webhookEventId } });
    if (!event) {
      this.logger.warn(`Webhook event ${webhookEventId} no longer exists - skipping`);
      return;
    }
    if (event.status === 'PROCESSED') {
      this.logger.log(`Webhook event ${webhookEventId} already processed - skipping`);
      return;
    }

    try {
      // Re-parse from the stored payload: one parsing implementation, and it also
      // proves the stored payload is complete enough to replay.
      const normalized = this.provider.parseWebhook(Buffer.from(JSON.stringify(event.payload)));
      const session = await this.sessions.resolveOrBind(normalized.sessionExternalId);

      if (!session) {
        await this.mark(event.id, 'FAILED', 'session could not be bound to a tenant');
        return;
      }

      if (normalized.kind === 'session_status') {
        await this.sessions.applySnapshot(session, {
          externalId: normalized.sessionExternalId,
          state: normalized.state,
          rawState: normalized.rawState,
          phoneNumber: normalized.phoneNumber ? `+${normalized.phoneNumber}` : null,
          pushName: null,
        });
        // A WORKING event may carry reachout-timelock / message-capping state: persist the
        // pause/warning (never a restart) so outbound stops before WhatsApp starts refusing.
        await this.guard.applySessionStatus(session.tenantId, session.externalId, {
          reachoutTimelock: normalized.reachoutTimelock ?? null,
          messageCapping: normalized.messageCapping ?? null,
        });
        await this.mark(event.id, 'PROCESSED');
        return;
      }

      if (normalized.kind === 'message_ack') {
        if (normalized.messageExternalId) {
          await this.prisma.db.message.updateMany({
            where: { tenantId: session.tenantId, externalId: normalized.messageExternalId },
            data: { status: ackToStatus(normalized.ack) },
          });
        }
        await this.mark(event.id, 'PROCESSED');
        return;
      }

      if (normalized.kind === 'ignored') {
        await this.mark(event.id, 'PROCESSED');
        return;
      }

      // ---- message -------------------------------------------------------
      let msg = normalized.message;
      if (msg.identityKind === 'GROUP' || msg.identityKind === 'BROADCAST') {
        // Groups and status broadcasts are out of scope for the customer-service agent.
        this.logger.log(`Ignoring ${msg.identityKind} message from ${msg.chatId}`);
        await this.mark(event.id, 'PROCESSED');
        return;
      }

      const customer = await this.resolveCustomer(
        session.tenantId,
        msg.identityKind,
        msg.senderPhoneDigits,
        msg.chatId,
        session.externalId,
      );
      const conversation = await this.conversations.getOrCreateOpenConversation(
        session.tenantId,
        customer.id,
        session.id,
        customer.preferredLanguage,
      );

      // The address a presence/read update has to be sent to. A verified phone is the
      // one that works: WAHA rejects a bare `@lid` target ("No LID for user").
      const address = this.addressFor(customer, msg.chatId);

      // ---- voice notes and images become text before anything else reads them ----
      // Done after the conversation exists so the "could not understand" reply has an
      // address to go to. The original type is kept, so the answer can mirror the medium.
      const understood = await this.understandMedia(msg, session.externalId);
      if (understood.failed) {
        await this.markSendingRead(session.externalId, address, msg.externalId);
        await this.sendPacedReply({
          sessionExternalId: session.externalId,
          address,
          tenantId: session.tenantId,
          conversationId: conversation.id,
          text: otpReply(understood.kind === 'AUDIO' ? 'audio_unclear' : 'image_unclear', customer.preferredLanguage === 'en' ? 'en' : 'ar'),
        }).catch((err: unknown) => this.logger.error(`Unclear-media reply failed: ${err instanceof Error ? err.message : err}`));
        await this.mark(event.id, 'PROCESSED');
        return;
      }
      msg = understood.message;
      const replyAsVoice = understood.asVoice;

      if (msg.fromMe) {
        // WhatsApp echoes every message we send back as `message.any` with fromMe=true.
        // If we already stored this provider id, it is our own outbound echo - not a
        // human taking over from the phone. (Without this check, every AI reply would
        // flip its conversation into HUMAN_ACTIVE.)
        const echo = await this.prisma.db.message.findFirst({
          where: { tenantId: session.tenantId, externalId: msg.externalId },
          select: { id: true, senderType: true },
        });
        if (echo) {
          await this.mark(event.id, 'PROCESSED');
          this.logger.log(`Outbound echo of ${echo.senderType} message ${echo.id} ignored (no takeover)`);
          return;
        }

        // Engine-agnostic safety net. WEBJS echoes "<fromMe>_<chatId>_<id>" while NOWEB's
        // send response nests the id under `key` - one mismatch and our own reply looks
        // like a human taking over from the phone, which silently parks the conversation.
        // If we sent this exact text seconds ago, it is our echo whatever the id says.
        const twin = msg.text
          ? await this.prisma.db.message.findFirst({
              where: {
                tenantId: session.tenantId,
                conversationId: conversation.id,
                direction: 'OUTBOUND',
                senderType: { in: ['AI', 'AGENT', 'SYSTEM'] },
                body: msg.text,
                createdAt: { gte: new Date(Date.now() - 3 * 60_000) },
              },
              select: { id: true, senderType: true, externalId: true },
            })
          : null;
        if (twin) {
          if (!twin.externalId) {
            // Backfill the provider id so the next echo of this message matches directly.
            await this.prisma.db.message
              .update({ where: { id: twin.id }, data: { externalId: msg.externalId } })
              .catch(() => undefined);
          }
          await this.mark(event.id, 'PROCESSED');
          this.logger.log(
            `Outbound echo matched by body to ${twin.senderType} message ${twin.id} (no takeover, id backfilled)`,
          );
          return;
        }

        // Genuinely sent from the linked phone: a human owns this conversation.
        await this.conversations.appendOutboundMessageIdempotent({
          tenantId: session.tenantId,
          conversationId: conversation.id,
          senderType: 'AGENT',
          body: msg.text ?? '',
          externalId: msg.externalId,
          status: 'SENT',
        });
        await this.prisma.db.conversation.update({
          where: { id: conversation.id },
          data: { status: 'HUMAN_ACTIVE', lastMessageAt: msg.occurredAt },
        });
        await this.mark(event.id, 'PROCESSED');
        this.logger.log(`Human takeover detected on conversation ${conversation.id}`);
        return;
      }

      const appended = await this.conversations.appendInboundMessage({
        tenantId: session.tenantId,
        conversation,
        message: msg,
      });

      // ---- opt-out (compliance rule 7): honor immediately, record it, never message again ----
      // Checked before the read receipt and before any reply: an opt-out is not answered.
      if (isOptOutMessage(msg.text)) {
        await this.recordOptOut(session.tenantId, customer.id, conversation.id, msg.text);
        await this.prisma.db.conversation.update({
          where: { id: conversation.id },
          data: { status: 'CLOSED', closedAt: new Date() },
        });
        await this.mark(event.id, 'PROCESSED');
        this.logger.log(`Customer ${customer.id} opted out of WhatsApp messages - conversation ${conversation.id} closed, no reply sent`);
        return;
      }

      // Already opted out and writing again (anything that is not an opt-out word): store
      // the message for a human to read, but never send anything back.
      if (customer.optedOutAt) {
        await this.prisma.db.conversation.update({ where: { id: conversation.id }, data: { status: 'CLOSED' } });
        await this.mark(event.id, 'PROCESSED');
        this.logger.log(`Customer ${customer.id} is opted out - inbound message stored, no reply sent`);
        return;
      }

      // Blue ticks as soon as the message is ours, so the customer sees it was received
      // while the model is still composing. Cosmetic: a failure must never lose a message.
      await this.markSendingRead(session.externalId, address, msg.externalId);

      await this.prisma.db.customer.update({
        where: { id: customer.id },
        data: { lastInteractionAt: msg.occurredAt },
      });

      // ---- email OTP: deterministic, before any model is involved --------------
      // A message that is a 6-digit code, or that contains an email address, belongs to the
      // identity flow. The decision "this code is valid" is made here by
      // VerificationService - the agent never sees the code and can never approve one.
      const otpText = await this.handleVerificationMessage(session.tenantId, conversation.id, customer, msg.text);
      if (otpText) {
        const language = this.replyLanguage(msg.text, customer.preferredLanguage);
        await this.sendPacedReply({
          sessionExternalId: session.externalId,
          address,
          tenantId: session.tenantId,
          conversationId: conversation.id,
          text: otpText,
        }).catch((err: unknown) =>
          this.logger.error(`OTP reply failed: ${err instanceof Error ? err.message : err}`),
        );
        await this.mark(event.id, 'PROCESSED');
        this.logger.log(`OTP flow handled for conversation ${conversation.id} (${language}) - agent skipped`);
        return;
      }

      // The customer did try to give an address, but in a shape we cannot safely use
      // ("name at gmail dot com", "name @ gmail . com"). Ask for it typed exactly - the model
      // must never invent an address or claim that a code went out.
      if (looksLikeEmailAttempt(msg.text)) {
        const language = this.replyLanguage(msg.text, customer.preferredLanguage);
        await this.sendPacedReply({
          sessionExternalId: session.externalId,
          address,
          tenantId: session.tenantId,
          conversationId: conversation.id,
          text: otpReply('need_email', language),
        }).catch((err: unknown) =>
          this.logger.error(`Email clarification failed: ${err instanceof Error ? err.message : err}`),
        );
        await this.mark(event.id, 'PROCESSED');
        this.logger.log(
          `Email-shaped message from ${customer.id} could not be parsed - asked for a typed address (${language})`,
        );
        return;
      }

      // Every customer number gets the AI. A brand-new number is created PENDING, and a
      // privacy-preserving sender arrives as a LID - both used to be parked for a human and
      // never answered at all, so any number other than the owner's looked dead. Order data
      // stays protected by the email OTP check inside the agent (identity is verified there,
      // not by refusing to answer a greeting).
      if (customer.identityKind !== 'PHONE' || customer.status !== 'ACTIVE') {
        this.logger.log(
          `Answering unverified identity on conversation ${conversation.id}: identity=${customer.identityKind} customerStatus=${customer.status}`,
        );
      }

      await this.mark(event.id, 'PROCESSED');
      this.logger.log(
        `Stored ${appended.created ? 'new' : 'existing'} message ${appended.message.id} on conversation ${conversation.id}`,
      );

      // Auto-reply is opt-in (AGENT_AUTO_REPLY_ENABLED). When it is off the message is
      // simply stored and the conversation waits for a human - which is the safe default.
      // Once a conversation is parked for a human (or a human owns it), the AI must not
      // jump back in on the next message - that decision belongs to the human.
      //
      // WAITING_FOR_CUSTOMER means the AI spoke last and the ball is with the customer:
      // that is the NORMAL state of a healthy AI thread, so it must stay answerable.
      // Excluding it was measured to make the agent answer exactly one message per
      // conversation and then go silent on every follow-up - the customer's next question
      // was stored and dropped with no reply at all.
      //
      // WAITING_FOR_HUMAN is normally hands-off, but an *escalation* parks a conversation
      // there with no human in it yet. Measured: an Arabic order-status question escalated,
      // the customer asked again, and the message was stored in silence - the number looked
      // dead. So the AI stays out only once a human has actually written in the thread.
      const humanInThread =
        conversation.status === 'WAITING_FOR_HUMAN'
          ? (await this.prisma.db.message.count({
              where: { tenantId: session.tenantId, conversationId: conversation.id, senderType: 'AGENT' },
            })) > 0
          : false;
      const aiMayAnswer = mayAiAnswer(conversation.status, humanInThread);
      if (this.config.agentAutoReplyEnabled && appended.created && aiMayAnswer) {
        // "typing..." while the agent composes: without it the customer sits in silence
        // for the length of two model calls and reads it as a dead number.
        const typingStartedAt = Date.now();
        let typing = await this.beginTyping(session.externalId, address);
        try {
          const outcome = await this.agents.replyTo(session.tenantId, conversation.id, {
            send: true,
            asVoice: replyAsVoice,
            // WAHA compliance order: seen -> typing -> wait (scaled to the reply, random)
            // -> stop typing -> send. The wait runs here, after composing, so the bubble
            // has been visible for the humanized interval; "paused" always precedes
            // the message leaving.
            beforeSend: async (draft) => {
              const target = typingDelayMs(draft.text, this.typingOptions());
              const wait = remainingTypingMs(target, Date.now() - typingStartedAt);
              if (wait > 0) await sleep(wait);
              if (typing) {
                await this.endTyping(session.externalId, address);
                typing = false;
              }
            },
          });
          this.logger.log(`Auto-reply sent for conversation ${conversation.id}: ${outcome.decision}/${outcome.intent}`);
        } catch (err) {
          // A failed auto-reply must never lose the inbound message (already stored).
          this.logger.error(`Auto-reply failed for conversation ${conversation.id}: ${err instanceof Error ? err.message : err}`);
        } finally {
          // Only when nothing was sent (escalation, error): clear a bubble left on.
          if (typing) await this.endTyping(session.externalId, address);
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.mark(event.id, 'FAILED', message.slice(0, 500));
      throw err; // let BullMQ retry with backoff
    }
  }

  /**
   * Crash recovery: a webhook event is stored before it is enqueued, so a process
   * that dies between those two steps leaves work stranded. Re-enqueue everything
   * still RECEIVED after a short grace period (job ids are the event ids, so this
   * is idempotent with jobs that are already waiting).
   */
  async reconcilePending(graceMs = 15_000): Promise<number> {
    const cutoff = new Date(Date.now() - graceMs);
    const stranded = await this.prisma.db.webhookEvent.findMany({
      where: { status: 'RECEIVED', receivedAt: { lt: cutoff } },
      select: { id: true, dedupeKey: true },
      take: 200,
    });

    for (const event of stranded) {
      try {
        await this.queue.add('inbound', { webhookEventId: event.id }, { jobId: event.id });
      } catch (err) {
        this.logger.warn(`Could not re-enqueue ${event.dedupeKey}: ${err instanceof Error ? err.message : err}`);
      }
    }
    if (stranded.length > 0) this.logger.log(`Re-queued ${stranded.length} unprocessed webhook event(s)`);
    return stranded.length;
  }

  private async resolveCustomer(
    tenantId: string,
    identityKind: IdentityKind,
    phoneDigits: string | null,
    chatId: string,
    sessionExternalId: string,
  ) {
    // A `@lid` sender is opaque, but WhatsApp often still knows the phone number and the
    // provider can hand it over. When it resolves we adopt the PHONE identity: that is
    // the identity a human can verify, and the one the AI is allowed to answer.
    // Measured: a real customer wrote from `16347299840037@lid`, WAHA resolved it to
    // 971525735310@c.us, and the message was parked for a human for no good reason.
    if (identityKind === 'LID') {
      // We may already know this LID from our own data: a phone customer keeps the LID
      // it was first seen with in `waIdentity`. Check that BEFORE asking the provider,
      // because the provider lookup needs a NOWEB store (`config.noweb.store.enabled`)
      // and answers 400 without one - measured: a returning verified customer was parked
      // as an unverified `lid:` stranger and got no reply at all.
      const linked = await this.prisma.db.customer.findFirst({
        where: { tenantId, waIdentity: chatId },
      });
      if (linked) {
        this.logger.log(`LID ${chatId} matches known customer ${linked.id} by waIdentity (no provider lookup needed)`);
        return linked;
      }

      const resolved = await this.resolveLidPhone(sessionExternalId, chatId);
      if (resolved) {
        const phoneCustomer = await this.prisma.db.customer.findFirst({
          where: { tenantId, identityKey: resolved },
        });
        if (phoneCustomer) {
          if (phoneCustomer.waIdentity !== chatId) {
            await this.prisma.db.customer.update({
              where: { id: phoneCustomer.id },
              data: { waIdentity: chatId },
            });
            this.logger.log(`Linked LID ${chatId} to customer ${phoneCustomer.id} (phone ${resolved})`);
          }
          return phoneCustomer;
        }
        this.logger.log(`LID ${chatId} resolved to an unknown phone ${resolved}; adopting the phone identity`);
        identityKind = 'PHONE';
        phoneDigits = resolved;
      }
    }

    const identityKey = phoneDigits ?? `lid:${chatId.replace(/@lid$/, '')}`;

    const existing = await this.prisma.db.customer.findFirst({ where: { tenantId, identityKey } });
    if (existing) return existing;

    const tenant = await this.prisma.db.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { defaultLanguage: true },
    });

    try {
      return await this.prisma.db.customer.create({
        data: {
          tenantId,
          identityKey,
          identityKind: identityKind === 'LID' ? 'LID' : 'PHONE',
          normalizedPhone: phoneDigits,
          waIdentity: chatId,
          preferredLanguage: tenant.defaultLanguage,
          // Never AUTO-verify a stranger's identity: a human confirms it first.
          status: 'PENDING',
          tags: identityKind === 'LID' ? ['unverified-identity'] : ['auto-discovered'],
          notes: 'Created automatically from an inbound WhatsApp message.',
        },
      });
    } catch (err) {
      // Two messages from the same brand-new sender can arrive on parallel workers.
      // The unique index decides; the loser reads back the winner's row instead of
      // failing the job (measured: this happened on a real LID sender).
      if (isUniqueViolation(err)) {
        const raced = await this.prisma.db.customer.findFirst({ where: { tenantId, identityKey } });
        if (raced) return raced;
      }
      throw err;
    }
  }

  /**
   * Records an opt-out on the customer row (once) and journals it. `optedOutAt` is the
   * permanent fact every outbound path reads; `optOutReason` keeps the keyword for audit.
   */
  private async recordOptOut(
    tenantId: string,
    customerId: string,
    conversationId: string,
    text: string | null,
  ): Promise<void> {
    const keyword = (text ?? '').trim().slice(0, 64);
    const existing = await this.prisma.db.customer.findUnique({
      where: { id: customerId },
      select: { optedOutAt: true },
    });
    if (!existing?.optedOutAt) {
      await this.prisma.db.customer.update({
        where: { id: customerId },
        data: { optedOutAt: new Date(), optOutReason: keyword || null },
      });
    }
    await this.prisma.db.auditLog
      .create({
        data: {
          tenantId,
          actorType: 'CUSTOMER',
          actorId: customerId,
          action: 'customer.opted_out',
          resourceType: 'conversation',
          resourceId: conversationId,
          metadata: { channel: 'whatsapp', keyword, alreadyOptedOut: Boolean(existing?.optedOutAt) },
        },
      })
      .catch((err: unknown) =>
        this.logger.warn(`Audit write failed for opt-out: ${err instanceof Error ? err.message : err}`),
      );
  }

  /**
   * Sends a deterministic reply (OTP copy, clarification, unclear media) through the same
   * WAHA order as the agent path: typing -> humanized wait -> stop typing -> send.
   * The read receipt was already sent when the inbound message was stored.
   */
  private async sendPacedReply(input: {
    sessionExternalId: string;
    address: string;
    tenantId: string;
    conversationId: string;
    text: string;
  }): Promise<void> {
    const typing = await this.beginTyping(input.sessionExternalId, input.address);
    try {
      await sleep(typingDelayMs(input.text, this.typingOptions()));
    } finally {
      if (typing) await this.endTyping(input.sessionExternalId, input.address);
    }
    await this.whatsapp.sendToConversation({
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      text: input.text,
      senderType: 'AI',
    });
  }

  /** Typing delay bounds from configuration (rule 4: length-scaled, random, capped). */
  private typingOptions(): { minMs: number; maxMs: number; charsPerSecond: number; jitter: number } {
    return {
      minMs: this.config.typingMinMs,
      maxMs: this.config.typingMaxMs,
      charsPerSecond: this.config.typingCharsPerSecond,
      jitter: this.config.typingJitter,
    };
  }

  /** Asks the provider for WhatsApp's LID -> phone mapping; null when unavailable. */
  private async resolveLidPhone(sessionExternalId: string, chatId: string): Promise<string | null> {
    if (!this.provider.resolveLidIdentity) return null;
    try {
      const resolved = await this.provider.resolveLidIdentity(sessionExternalId, chatId);
      const digits = resolved?.phoneDigits ?? null;
      return digits && /^[1-9]\d{7,14}$/.test(digits) ? digits : null;
    } catch (err) {
      this.logger.warn(`LID resolution failed for ${chatId}: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }

  /**
   * Address for presence/read updates. The verified phone is preferred because WAHA
   * refuses to address a bare `@lid` ("No LID for user"); the LID chat id is only a
   * fallback for conversations that have no phone identity yet.
   */
  private addressFor(
    customer: { identityKey: string; identityKind: string; waIdentity: string | null },
    chatId: string,
  ): string {
    const phone = /^[1-9]\d{7,14}$/.test(customer.identityKey ?? '') ? customer.identityKey : null;
    return customer.identityKind === 'PHONE' && phone ? `${phone}@c.us` : chatId;
  }

  /**
   * Deterministic email-OTP flow.
   *
   * Returns the text to send back, or null when the message has nothing to do with
   * verification (then the agent answers normally). Every outcome here - code correct,
   * wrong, expired, too many attempts - comes from VerificationService, so identity is
   * decided in code and never by the model.
   */
  private async handleVerificationMessage(
    tenantId: string,
    conversationId: string,
    customer: { id: string; preferredLanguage: string; status: string },
    text: string | null,
  ): Promise<string | null> {
    const language = this.replyLanguage(text, customer.preferredLanguage);

    const code = VerificationService.extractCode(text);
    if (code) {
      const open = await this.verification.openChallenge(tenantId, customer.id);
      // A stray six-digit message with no challenge is just text - let the agent see it.
      if (!open) return null;

      const outcome = await this.verification.verify(tenantId, customer.id, code);
      if (outcome === 'verified') {
        await this.prisma.db.auditLog
          .create({
            data: {
              tenantId,
              actorType: 'CUSTOMER',
              actorId: customer.id,
              action: 'customer.email_verified',
              resourceType: 'conversation',
              resourceId: conversationId,
              metadata: { channel: 'whatsapp', method: 'email_otp' },
            },
          })
          .catch(() => undefined);
        return otpReply('verified', language);
      }
      return otpReply(outcome, language, { minutes: this.config.otpValidityMinutes });
    }

    const email = VerificationService.extractEmail(text);
    if (email) {
      try {
        const started = await this.verification.start(tenantId, customer.id, email);
        return otpReply(started.reused ? 'resend_too_soon' : 'code_sent', language, {
          minutes: this.config.otpValidityMinutes,
        });
      } catch (err) {
        // Mail transport down: say so plainly instead of pretending a code was sent.
        this.logger.error(`OTP send failed for customer ${customer.id}: ${err instanceof Error ? err.message : err}`);
        return otpReply('resend_too_soon', language);
      }
    }

    return null;
  }

  /**
   * The deterministic OTP copy exists in Arabic and English. Follow the language the
   * customer actually wrote in (Arabic script -> Arabic, Latin script -> English) instead
   * of the stored preference, so an Arabic message never gets an English code reply;
   * other scripts fall back to the stored preference.
   */
  private replyLanguage(text: string | null | undefined, preferred: string): 'ar' | 'en' {
    const detected = text ? detectLanguageFromText(text) : null;
    if (detected === 'ar') return 'ar';
    if (detected === 'en') return 'en';
    return preferred === 'en' ? 'en' : 'ar';
  }

  /**
   * Turns a voice note / image into text the rest of the pipeline can use.
   *
   * `asVoice` is returned so the reply can mirror the customer's medium: a customer who
   * speaks gets a voice note back, a customer who types gets text.
   */
  private async understandMedia(
    msg: NormalizedInboundMessage,
    sessionExternalId: string,
  ): Promise<{ message: NormalizedInboundMessage; asVoice: boolean; failed: boolean; kind: 'AUDIO' | 'IMAGE' }> {
    const kind = msg.type === 'AUDIO' ? 'AUDIO' : 'IMAGE';
    // Our own outbound voice notes come back as `message.any` echoes. Transcribing them is
    // pure waste (measured: ~1.1s per reply) and they are never answered anyway.
    if (msg.fromMe) return { message: msg, asVoice: false, failed: false, kind };
    if (!msg.hasMedia || !msg.media?.url || !this.config.mediaUnderstandingEnabled) {
      return { message: msg, asVoice: false, failed: false, kind };
    }

    try {
      const media = await this.provider.downloadMedia(sessionExternalId, msg.media.url);

      if (msg.type === 'AUDIO') {
        let transcript = await this.media.transcribe(media.bytes, media.mimetype ?? 'audio/ogg');
        // Auto-detect hands back "?" or a single word for Gulf Arabic voice notes, which reads
        // to the agent as a customer saying nothing. One hinted retry recovers the sentence.
        const words = (transcript?.text ?? '').replace(/[^\p{L}\p{N}]/gu, '');
        if (words.length < 4) {
          const hinted = await this.media.transcribe(media.bytes, media.mimetype ?? 'audio/ogg', 'ar');
          if (hinted?.text && (hinted.text.replace(/[^\p{L}\p{N}]/gu, '').length > words.length)) {
            this.logger.log(`Retried transcription with an Arabic hint: "${hinted.text.slice(0, 60)}"`);
            transcript = hinted;
          }
        }
        if (!transcript?.text) return { message: msg, asVoice: true, failed: true, kind };
        this.logger.log(`Transcribed ${media.bytes.length}B voice note in ${transcript.latencyMs}ms: "${transcript.text.slice(0, 60)}"`);
        return { message: { ...msg, text: transcript.text }, asVoice: this.config.agentVoiceReply !== 'never', failed: false, kind };
      }

      const description = await this.media.describeImage(media.bytes, media.mimetype ?? 'image/jpeg');
      if (!description) return { message: msg, asVoice: false, failed: true, kind };
      this.logger.log(`Described image: "${description.slice(0, 80)}"`);
      // Marked so the agent knows the text came from a picture, not from the customer's words.
      return { message: { ...msg, text: `[صورة من العميل] ${description}` }, asVoice: this.config.agentVoiceReply === 'always', failed: false, kind };
    } catch (err) {
      this.logger.error(`Media understanding failed: ${err instanceof Error ? err.message : err}`);
      return { message: msg, asVoice: false, failed: true, kind };
    }
  }

  private async markSendingRead(sessionExternalId: string, chatId: string, messageId: string): Promise<void> {
    try {
      await this.provider.markMessageAsRead({ session: sessionExternalId, chatId, messageId });
    } catch (err) {
      this.logger.warn(`Read receipt failed for ${chatId}: ${err instanceof Error ? err.message : err}`);
    }
  }

  /**
   * Turns the "typing..." bubble on. Returns true only when the engine actually accepted
   * it - WAHA's WEBJS engine answers 501 Not Implemented, and the provider remembers that
   * so we stop sending a request that cannot work.
   */
  private async beginTyping(sessionExternalId: string, chatId: string): Promise<boolean> {
    if (!this.config.agentTypingIndicator) return false;
    if (!this.provider.supportsChatPresence()) return false;
    try {
      const accepted = await this.provider.sendChatPresence(sessionExternalId, chatId, 'typing');
      if (!accepted) {
        this.logger.warn(
          `Typing indicator unsupported by the ${this.provider.kind} engine - the customer will not see "typing..."`,
        );
      }
      return accepted;
    } catch (err) {
      this.logger.warn(`Typing indicator failed for ${chatId}: ${err instanceof Error ? err.message : err}`);
      return false;
    }
  }

  private async endTyping(sessionExternalId: string, chatId: string): Promise<void> {
    try {
      await this.provider.sendChatPresence(sessionExternalId, chatId, 'paused');
    } catch {
      // Clearing a cosmetic bubble is never worth an error.
    }
  }

  private async mark(id: string, status: 'PROCESSED' | 'FAILED', error?: string): Promise<void> {
    await this.prisma.db.webhookEvent.update({
      where: { id },
      data: {
        status,
        processedAt: status === 'PROCESSED' ? new Date() : null,
        ...(error ? { error } : {}),
        attempts: { increment: 1 },
      },
    });
  }
}

function ackToStatus(ack: number | null): 'SENT' | 'DELIVERED' | 'READ' | 'FAILED' | 'PENDING' {
  switch (ack) {
    case 1:
      return 'SENT';
    case 2:
      return 'DELIVERED';
    case 3:
      return 'READ';
    case -1:
      return 'FAILED';
    default:
      return 'PENDING';
  }
}
