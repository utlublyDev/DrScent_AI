import { BadRequestException, Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import type Redis from 'ioredis';
import {
  WHATSAPP_PROVIDER,
  isRestrictionCode,
  type MessageCappingState,
  type ReachoutTimelockState,
  type WhatsAppProvider,
} from '@drscent/whatsapp';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { AppConfig } from '../../config/app-config.service';
import { sleep } from './human-pacing';
import { hourBucket, isQuietHour, minuteBucket, throttledLimit } from './outbound-rules';

type PauseReason = 'TIMELOCK_463' | 'CAPPING_475';

/**
 * The single gate every WhatsApp outbound passes before it reaches WAHA.
 *
 * Compliance rules 4, 5 and 7 are enforced here rather than at each call site: a message
 * that leaves through any path (AI reply, OTP copy, human agent, admin endpoint) is
 * stopped here if the customer opted out, the number is restricted, quiet hours forbid
 * it, or the per-contact / global caps say no.
 *
 * Restriction state (463 reachout timelock / 475 message capping / capping warnings) is
 * persisted on the session row and surfaced through health + the admin endpoint. A
 * restricted session is NEVER restarted, logged out or re-paired - WAHA is explicit that
 * that neither lifts the timelock nor resets the quota.
 */
@Injectable()
export class OutboundGuardService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(OutboundGuardService.name);
  private timer: NodeJS.Timeout | null = null;
  private refreshing = false;

  constructor(
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    const seconds = this.config.restrictionPollSeconds;
    if (seconds <= 0) return;
    this.timer = setInterval(() => void this.refresh(), seconds * 1_000);
    this.timer.unref?.();
    this.logger.log(`Restriction state refresh every ${seconds}s (463/475 pauses lift when WhatsApp reports it)`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Throws a 400 with a stable `code` when this conversation must not be messaged right
   * now; may wait out a batch pause before returning. Returning normally = send allowed.
   */
  async assertCanSend(input: { tenantId: string; conversationId: string }): Promise<void> {
    const row = await this.prisma.db.conversation.findFirst({
      where: { id: input.conversationId, tenantId: input.tenantId },
      select: {
        customer: { select: { id: true, optedOutAt: true } },
        tenant: { select: { timezone: true } },
        session: {
          select: { id: true, outboundPausedUntil: true, outboundPauseReason: true, warningLevel: true },
        },
      },
    });
    if (!row) return;

    // Rule 7: an opt-out is permanent. No reply, no confirmation, no agent - nothing.
    if (row.customer.optedOutAt) {
      this.logger.warn(
        `Outbound blocked: customer ${row.customer.id} opted out at ${row.customer.optedOutAt.toISOString()}`,
      );
      throw new BadRequestException({
        code: 'CUSTOMER_OPTED_OUT',
        message: 'Customer opted out of WhatsApp messages; outbound is blocked',
      });
    }

    const now = new Date();

    // 463/475 pause: outbound stops until the restriction lifts. The session itself is
    // never touched; the pause simply expires (or an admin resumes early after checking).
    if (row.session?.outboundPausedUntil && row.session.outboundPausedUntil > now) {
      const reason = row.session.outboundPauseReason ?? 'RESTRICTED';
      throw new BadRequestException({
        code: `OUTBOUND_PAUSED_${reason}`,
        message: `WhatsApp outbound paused (${reason}) until ${row.session.outboundPausedUntil.toISOString()}`,
      });
    }

    // Capping warnings lower the caps before WhatsApp reaches CAPPED (error policy).
    const warningLevel = row.session?.warningLevel ?? null;

    // Rule 4: quiet hours in the tenant's timezone. A direct reply to a message the
    // customer just sent is still allowed - they started this conversation.
    if (this.config.quietHoursEnabled) {
      const timezone = row.tenant.timezone || 'Asia/Dubai';
      if (isQuietHour(now, timezone, this.config.quietHoursStartHour, this.config.quietHoursEndHour)) {
        if (!(await this.hasRecentInbound(input.tenantId, input.conversationId, now))) {
          this.logger.warn(`Outbound blocked: quiet hours (${timezone}) on conversation ${input.conversationId}`);
          throw new BadRequestException({
            code: 'QUIET_HOURS',
            message: `Quiet hours ${this.config.quietHoursStartHour}:00-${this.config.quietHoursEndHour}:00 ${timezone}: no outbound except a direct reply`,
          });
        }
      }
    }

    const redis = await this.redisService.ready();

    // Rule 4: global cap first (protects the number), then the per-contact cap.
    const globalLimit = throttledLimit(this.config.maxGlobalPerMinute, warningLevel);
    const globalCount = await this.bump(redis, `wapp:out:global:${minuteBucket(now)}`, 120);
    if (globalCount > globalLimit) {
      this.logger.warn(`Outbound blocked: global cap ${globalCount}/${globalLimit} per minute`);
      throw new BadRequestException({
        code: 'RATE_LIMITED_GLOBAL',
        message: `Global WhatsApp outbound cap reached (${globalLimit}/minute)`,
      });
    }
    const contactLimit = throttledLimit(this.config.maxPerContactPerHour, warningLevel);
    const contactCount = await this.bump(redis, `wapp:out:contact:${row.customer.id}:${hourBucket(now)}`, 3700);
    if (contactCount > contactLimit) {
      this.logger.warn(`Outbound blocked: contact ${row.customer.id} cap ${contactCount}/${contactLimit} per hour`);
      throw new BadRequestException({
        code: 'RATE_LIMITED_CONTACT',
        message: `Per-contact WhatsApp outbound cap reached (${contactLimit}/hour)`,
      });
    }

    // Rule 4: a pause between batches, not a fixed machine cadence.
    const batch = await this.bump(redis, 'wapp:out:batch', 86_400);
    if (this.config.batchPauseSeconds > 0 && batch % this.config.batchSize === 0) {
      await redis.set('wapp:out:batch:pause', String(Date.now()), 'EX', this.config.batchPauseSeconds);
      this.logger.log(`Outbound batch of ${this.config.batchSize} reached - pausing ${this.config.batchPauseSeconds}s`);
    }
    const pauseTtl = await redis.ttl('wapp:out:batch:pause');
    if (pauseTtl > 0) await sleep(Math.min(pauseTtl, this.config.batchPauseSeconds) * 1000);
  }

  // ---------------------------------------------------------------- restrictions

  /**
   * Called from the send failure path. Classifies 463 / 475 / capping warnings, persists
   * the pause on the session row, journals it in AuditLog with the running count, and
   * raises an ALERT log for a human. Never touches session lifecycle.
   */
  async recordFailure(input: { tenantId: string; sessionExternalId: string; error: unknown }): Promise<void> {
    const code = errorCode(input.error);
    if (!code || !isRestrictionCode(code)) return;

    const message = input.error instanceof Error ? input.error.message.slice(0, 300) : String(input.error).slice(0, 300);

    if (code === 'TIMELOCK_463') {
      const state = await this.provider.getReachoutTimelock?.(input.sessionExternalId).catch(() => null);
      const until = secondsToDate(state?.timeEnforcementEnds) ?? this.fallbackPause('TIMELOCK_463');
      await this.applyRestriction(input.tenantId, input.sessionExternalId, {
        pauseReason: 'TIMELOCK_463',
        pauseUntil: until,
        source: 'send_error',
        detail: message,
      });
      return;
    }

    if (code === 'CAPPING_475') {
      const capping = await this.provider.getMessageCapping?.(input.sessionExternalId).catch(() => null);
      const until = secondsToDate(capping?.cycleEnd) ?? this.fallbackPause('CAPPING_475');
      await this.applyRestriction(input.tenantId, input.sessionExternalId, {
        pauseReason: 'CAPPING_475',
        pauseUntil: until,
        warningLevel: capping?.cappingStatus ?? 'CAPPED',
        source: 'send_error',
        detail: message,
      });
      return;
    }

    // ACCOUNT_WARNING: pre-emptive throttle, no pause.
    await this.applyRestriction(input.tenantId, input.sessionExternalId, {
      pauseReason: null,
      pauseUntil: null,
      warningLevel: warningFrom(message),
      source: 'send_error',
      detail: message,
    });
  }

  /**
   * Applies restriction/capping state carried by a WAHA `session.status` (WORKING) event.
   * The event is a hint: the poll timer re-reads /timelock and /capping to stay truthful.
   */
  async applySessionStatus(
    tenantId: string,
    sessionExternalId: string,
    signals: { reachoutTimelock?: ReachoutTimelockState | null; messageCapping?: MessageCappingState | null },
  ): Promise<void> {
    if (!signals.reachoutTimelock && !signals.messageCapping) return;

    if (signals.reachoutTimelock) {
      if (signals.reachoutTimelock.isActive) {
        await this.applyRestriction(tenantId, sessionExternalId, {
          pauseReason: 'TIMELOCK_463',
          pauseUntil: secondsToDate(signals.reachoutTimelock.timeEnforcementEnds) ?? this.fallbackPause('TIMELOCK_463'),
          source: 'session_status',
          detail: `reachoutTimelock enforcementType=${signals.reachoutTimelock.enforcementType ?? 'unknown'}`,
        });
      } else {
        await this.clearPause(tenantId, sessionExternalId, 'TIMELOCK_463', 'session_status: reachout timelock lifted');
        if (signals.messageCapping) await this.applyCapping(tenantId, sessionExternalId, signals.messageCapping, 'session_status');
        return;
      }
    }

    if (signals.messageCapping) {
      await this.applyCapping(tenantId, sessionExternalId, signals.messageCapping, 'session_status');
    }
  }

  /** Re-reads /timelock and /capping for sessions that are paused or warned. */
  async refresh(): Promise<void> {
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      const sessions = await this.prisma.db.whatsAppSession.findMany({
        where: { OR: [{ outboundPausedUntil: { gt: new Date() } }, { warningLevel: { not: null } }] },
        select: { tenantId: true, externalId: true },
      });
      for (const s of sessions) {
        const [reachoutTimelock, messageCapping] = await Promise.all([
          this.provider.getReachoutTimelock?.(s.externalId).catch(() => null) ?? Promise.resolve(null),
          this.provider.getMessageCapping?.(s.externalId).catch(() => null) ?? Promise.resolve(null),
        ]);
        await this.applySessionStatus(s.tenantId, s.externalId, {
          reachoutTimelock,
          messageCapping,
        });
      }
    } catch (err) {
      this.logger.warn(`Restriction refresh failed: ${err instanceof Error ? err.message : err}`);
    } finally {
      this.refreshing = false;
    }
  }

  /** Restriction + caps state for the admin endpoint and health report. */
  async state(tenantId: string) {
    const [sessions, tenant] = await Promise.all([
      this.prisma.db.whatsAppSession.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'asc' },
        select: {
          externalId: true,
          status: true,
          outboundPausedAt: true,
          outboundPausedUntil: true,
          outboundPauseReason: true,
          timelockCount: true,
          cappingCount: true,
          warningLevel: true,
          restrictionUpdatedAt: true,
        },
      }),
      this.prisma.db.tenant.findUnique({ where: { id: tenantId }, select: { timezone: true } }),
    ]);
    const now = Date.now();
    return {
      restricted: sessions.some((s) => s.outboundPausedUntil && s.outboundPausedUntil.getTime() > now),
      caps: {
        maxPerContactPerHour: this.config.maxPerContactPerHour,
        maxGlobalPerMinute: this.config.maxGlobalPerMinute,
        batchSize: this.config.batchSize,
        batchPauseSeconds: this.config.batchPauseSeconds,
      },
      quietHours: {
        enabled: this.config.quietHoursEnabled,
        startHour: this.config.quietHoursStartHour,
        endHour: this.config.quietHoursEndHour,
        replyWindowSeconds: this.config.replyWindowSeconds,
        timezone: tenant?.timezone ?? 'Asia/Dubai',
      },
      sessions: sessions.map((s) => ({
        externalId: s.externalId,
        status: s.status,
        restricted: Boolean(s.outboundPausedUntil && s.outboundPausedUntil.getTime() > now),
        pauseReason: s.outboundPauseReason,
        pausedAt: s.outboundPausedAt?.toISOString() ?? null,
        pausedUntil: s.outboundPausedUntil?.toISOString() ?? null,
        timelockCount: s.timelockCount,
        cappingCount: s.cappingCount,
        warningLevel: s.warningLevel,
        restrictionUpdatedAt: s.restrictionUpdatedAt?.toISOString() ?? null,
      })),
    };
  }

  /**
   * Manual resume after a human confirmed the restriction lifted. Does not start, stop or
   * restart the session - only clears the pause fields and journals who did it.
   */
  async resume(tenantId: string, input: { sessionExternalId?: string; actorId?: string | null }): Promise<number> {
    const where = { tenantId, ...(input.sessionExternalId ? { externalId: input.sessionExternalId } : {}) };
    const sessions = await this.prisma.db.whatsAppSession.findMany({
      where,
      select: { id: true, externalId: true, outboundPausedUntil: true },
    });
    const paused = sessions.filter((s) => s.outboundPausedUntil);
    for (const s of paused) {
      await this.prisma.db.whatsAppSession.update({
        where: { id: s.id },
        data: { outboundPausedUntil: null, outboundPausedAt: null, outboundPauseReason: null, restrictionUpdatedAt: new Date() },
      });
      await this.prisma.db.auditLog
        .create({
          data: {
            tenantId,
            actorType: 'HUMAN_AGENT',
            actorId: input.actorId ?? null,
            action: 'whatsapp.restriction.resumed_by_admin',
            resourceType: 'whatsapp_session',
            resourceId: s.externalId,
            metadata: { pausedUntil: s.outboundPausedUntil?.toISOString() ?? null },
          },
        })
        .catch(() => undefined);
    }
    if (paused.length > 0) this.logger.log(`Admin resumed outbound on ${paused.length} session(s)`);
    return paused.length;
  }

  /** Persists a pause/warning state and journals transitions. Never restarts a session. */
  private async applyRestriction(
    tenantId: string,
    sessionExternalId: string,
    next: {
      pauseReason: PauseReason | null;
      pauseUntil: Date | null;
      warningLevel?: string | null;
      source: string;
      detail: string | null;
    },
  ): Promise<void> {
    const session = await this.prisma.db.whatsAppSession.findFirst({
      where: { tenantId, externalId: sessionExternalId },
      select: {
        id: true,
        outboundPauseReason: true,
        outboundPausedUntil: true,
        warningLevel: true,
        timelockCount: true,
        cappingCount: true,
      },
    });
    if (!session) return;

    const now = new Date();
    const wasPaused = Boolean(session.outboundPausedUntil && session.outboundPausedUntil > now);
    const samePause =
      wasPaused &&
      next.pauseReason === session.outboundPauseReason &&
      (!next.pauseUntil || (session.outboundPausedUntil && next.pauseUntil <= session.outboundPausedUntil));

    if (samePause && next.warningLevel === undefined) {
      // Still the same restriction: nothing to record again (the pause stays in place).
      return;
    }

    const data: {
      outboundPausedAt?: Date | null;
      outboundPausedUntil?: Date | null;
      outboundPauseReason?: string | null;
      warningLevel?: string | null;
      timelockCount?: { increment: number };
      cappingCount?: { increment: number };
      restrictionUpdatedAt: Date;
    } = { restrictionUpdatedAt: now };

    if (next.pauseReason) {
      data.outboundPausedAt = now;
      data.outboundPausedUntil = next.pauseUntil;
      data.outboundPauseReason = next.pauseReason;
      if (next.pauseReason === 'TIMELOCK_463') data.timelockCount = { increment: 1 };
      if (next.pauseReason === 'CAPPING_475') data.cappingCount = { increment: 1 };
    }
    if (next.warningLevel !== undefined) data.warningLevel = next.warningLevel;

    await this.prisma.db.whatsAppSession.update({ where: { id: session.id }, data });

    const count =
      next.pauseReason === 'TIMELOCK_463'
        ? session.timelockCount + 1
        : next.pauseReason === 'CAPPING_475'
          ? session.cappingCount + 1
          : 0;

    const action =
      next.pauseReason === 'TIMELOCK_463'
        ? 'whatsapp.restriction.463'
        : next.pauseReason === 'CAPPING_475'
          ? 'whatsapp.restriction.475'
          : 'whatsapp.restriction.warning';

    await this.journal(tenantId, session.id, action, {
      sessionExternalId,
      code: next.pauseReason ?? 'ACCOUNT_WARNING',
      count,
      warningLevel: next.warningLevel ?? session.warningLevel ?? null,
      pausedUntil: next.pauseUntil?.toISOString() ?? null,
      source: next.source,
      detail: next.detail,
    });

    // A human has to see this in the logs even before they open health/admin.
    this.logger.error(
      `ALERT WhatsApp ${action} on session ${sessionExternalId}: count=${count} ` +
        `${next.pauseReason ? `paused until ${next.pauseUntil?.toISOString() ?? 'unknown'}` : `warning=${next.warningLevel ?? '?'}`}` +
        ` (session NOT restarted)`,
    );
  }

  private async applyCapping(
    tenantId: string,
    sessionExternalId: string,
    capping: MessageCappingState,
    source: string,
  ): Promise<void> {
    const status = capping.cappingStatus.toUpperCase();
    if (status === 'CAPPED') {
      await this.applyRestriction(tenantId, sessionExternalId, {
        pauseReason: 'CAPPING_475',
        pauseUntil: secondsToDate(capping.cycleEnd) ?? this.fallbackPause('CAPPING_475'),
        warningLevel: 'CAPPED',
        source,
        detail: `usedQuota=${capping.usedQuota ?? '?'}/${capping.totalQuota ?? '?'}`,
      });
      return;
    }
    if (status === 'FIRST_WARNING' || status === 'SECOND_WARNING') {
      await this.applyRestriction(tenantId, sessionExternalId, {
        pauseReason: null,
        pauseUntil: null,
        warningLevel: status,
        source,
        detail: `usedQuota=${capping.usedQuota ?? '?'}/${capping.totalQuota ?? '?'}`,
      });
      return;
    }
    // NONE / anything else: the cap is not biting. Lift a capping pause and clear warnings.
    await this.clearPause(tenantId, sessionExternalId, 'CAPPING_475', `${source}: capping status ${status}`);
    const session = await this.prisma.db.whatsAppSession.findFirst({
      where: { tenantId, externalId: sessionExternalId },
      select: { id: true, warningLevel: true },
    });
    if (session?.warningLevel) {
      await this.prisma.db.whatsAppSession.update({
        where: { id: session.id },
        data: { warningLevel: null, restrictionUpdatedAt: new Date() },
      });
    }
  }

  /** Clears a pause of `reason` (and only that reason) and journals the resume. */
  private async clearPause(tenantId: string, sessionExternalId: string, reason: PauseReason, detail: string): Promise<void> {
    const session = await this.prisma.db.whatsAppSession.findFirst({
      where: { tenantId, externalId: sessionExternalId },
      select: { id: true, outboundPauseReason: true, outboundPausedUntil: true },
    });
    if (!session || session.outboundPauseReason !== reason) return;

    await this.prisma.db.whatsAppSession.update({
      where: { id: session.id },
      data: { outboundPausedUntil: null, outboundPausedAt: null, outboundPauseReason: null, restrictionUpdatedAt: new Date() },
    });
    await this.journal(tenantId, session.id, 'whatsapp.restriction.cleared', {
      sessionExternalId,
      code: reason,
      detail,
    });
    this.logger.log(`WhatsApp outbound resumed on session ${sessionExternalId} (${reason} lifted)`);
  }

  private async journal(tenantId: string, sessionId: string, action: string, metadata: Record<string, unknown>): Promise<void> {
    await this.prisma.db.auditLog
      .create({
        data: {
          tenantId,
          actorType: 'SYSTEM',
          actorId: 'outbound-guard',
          action,
          resourceType: 'whatsapp_session',
          resourceId: sessionId,
          metadata: metadata as object,
        },
      })
      .catch((err: unknown) => this.logger.warn(`Audit write failed (${action}): ${err instanceof Error ? err.message : err}`));
  }

  private fallbackPause(reason: PauseReason): Date {
    const minutes = reason === 'TIMELOCK_463' ? this.config.restrictionPauseMinutes : this.config.cappingPauseMinutes;
    return new Date(Date.now() + minutes * 60_000);
  }

  /** Increments a windowed counter and sets its TTL on first use. */
  private async bump(redis: Redis, key: string, ttlSeconds: number): Promise<number> {
    const count = await redis.incr(key);
    if (count === 1) await redis.expire(key, ttlSeconds);
    return count;
  }

  /** True when the customer wrote within the direct-reply window (they started the turn). */
  private async hasRecentInbound(tenantId: string, conversationId: string, now: Date): Promise<boolean> {
    if (this.config.replyWindowSeconds <= 0) return false;
    const since = new Date(now.getTime() - this.config.replyWindowSeconds * 1000);
    const last = await this.prisma.db.message.findFirst({
      where: { tenantId, conversationId, direction: 'INBOUND', createdAt: { gte: since } },
      select: { id: true },
    });
    return Boolean(last);
  }
}

function errorCode(err: unknown): string | null {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return null;
}

function secondsToDate(unixSeconds: number | null | undefined): Date | null {
  if (typeof unixSeconds !== 'number' || !Number.isFinite(unixSeconds) || unixSeconds <= 0) return null;
  return new Date(unixSeconds * 1000);
}

function warningFrom(message: string): string {
  return /SECOND_WARNING/i.test(message) ? 'SECOND_WARNING' : 'FIRST_WARNING';
}
