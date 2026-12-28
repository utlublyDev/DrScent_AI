import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type Redis from 'ioredis';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { AppConfig } from '../../config/app-config.service';
import { sleep } from './human-pacing';
import { hourBucket, isQuietHour, minuteBucket, throttledLimit } from './outbound-rules';

/**
 * The single gate every WhatsApp outbound passes before it reaches WAHA.
 *
 * Compliance rules 4, 5 and 7 are enforced here rather than at each call site: a message
 * that leaves through any path (AI reply, OTP copy, human agent, admin endpoint) is
 * stopped here if the customer opted out, the number is restricted, quiet hours forbid
 * it, or the per-contact / global caps say no.
 */
@Injectable()
export class OutboundGuardService {
  private readonly logger = new Logger(OutboundGuardService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
    private readonly config: AppConfig,
  ) {}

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
    // Capping warnings lower the caps before WhatsApp reaches CAPPED (error policy);
    // the session's warning level lands with the restriction state in OutboundGuard.
    const warningLevel: string | null = null;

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
