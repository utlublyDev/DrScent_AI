import { HttpException, HttpStatus, Inject, Injectable, Logger } from '@nestjs/common';
import { Queue } from 'bullmq';
import { WHATSAPP_PROVIDER, WhatsAppProviderError, type WhatsAppProvider } from '@drscent/whatsapp';
import type { Prisma } from '@drscent/database';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { AppConfig } from '../../config/app-config.service';
import { INBOUND_QUEUE } from '../../common/queue/queue.module';
import { isUniqueViolation } from '../conversations/conversations.service';

export interface IngestResult {
  status: 'accepted' | 'duplicate' | 'ignored';
  webhookEventId: string | null;
  event: string;
  session: string | null;
}

@Injectable()
export class WebhooksService {
  private readonly logger = new Logger(WebhooksService.name);

  constructor(
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    @Inject(INBOUND_QUEUE) private readonly queue: Queue,
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: AppConfig,
  ) {}

  /**
   * Webhook entry point: authenticate -> rate limit -> parse -> dedupe -> enqueue.
   * Returns fast; all business work happens in the worker so a slow agent can
   * never make WAHA retry (and duplicate) the same event.
   */
  async ingest(rawBody: Buffer, headers: Record<string, string | string[] | undefined>): Promise<IngestResult> {
    if (!this.provider.verifyWebhook({ headers, rawBody })) {
      throw new HttpException(
        { code: 'WEBHOOK_UNAUTHORIZED', message: 'Invalid or missing webhook signature' },
        HttpStatus.UNAUTHORIZED,
      );
    }

    let event;
    try {
      event = this.provider.parseWebhook(rawBody);
    } catch (err) {
      if (err instanceof WhatsAppProviderError) {
        throw new HttpException({ code: err.code, message: err.message }, HttpStatus.BAD_REQUEST);
      }
      throw err;
    }

    await this.enforceRateLimit(event.sessionExternalId);

    const session = await this.prisma.db.whatsAppSession.findFirst({
      where: { provider: 'WAHA', externalId: event.sessionExternalId },
      select: { tenantId: true },
    });

    const payload = stripEngineInternals(JSON.parse(rawBody.toString('utf8'))) as Prisma.InputJsonValue;

    let webhookEventId: string;
    let duplicate = false;
    try {
      const created = await this.prisma.db.webhookEvent.create({
        data: {
          tenantId: session?.tenantId ?? null,
          provider: 'WAHA',
          eventType: event.kind === 'ignored' ? `ignored:${event.eventName}` : event.kind,
          dedupeKey: event.dedupeKey,
          payload,
          status: 'RECEIVED',
        },
        select: { id: true },
      });
      webhookEventId = created.id;
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;

      // Same event delivered twice. If the stored event was never processed
      // (a previous enqueue failed, or the worker was down) this is our chance to
      // finish it - a duplicate must not leave work permanently stuck.
      const existing = await this.prisma.db.webhookEvent.findUnique({
        where: { dedupeKey: event.dedupeKey },
        select: { id: true, status: true },
      });
      if (!existing) throw err;

      if (existing.status !== 'RECEIVED') {
        this.logger.log(`Duplicate webhook ${event.dedupeKey} (already ${existing.status}) - acknowledged`);
        return { status: 'duplicate', webhookEventId: existing.id, event: event.kind, session: event.sessionExternalId };
      }
      this.logger.warn(`Duplicate webhook ${event.dedupeKey} was still unprocessed - re-queueing`);
      webhookEventId = existing.id;
      duplicate = true;
    }

    await this.enqueue(webhookEventId);

    return {
      status: duplicate ? 'duplicate' : 'accepted',
      webhookEventId,
      event: event.kind,
      session: event.sessionExternalId,
    };
  }

  /**
   * Enqueues one stored event. The job id is the event UUID: BullMQ rejects custom
   * ids that contain ':' (the dedupe key looks like `waha:evt_...`), and using the
   * row id keeps the job idempotent anyway.
   */
  private async enqueue(webhookEventId: string): Promise<void> {
    try {
      await this.queue.add(
        'inbound',
        { webhookEventId },
        { jobId: webhookEventId, removeOnComplete: { age: 3_600, count: 5_000 } },
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      await this.prisma.db.webhookEvent.update({
        where: { id: webhookEventId },
        data: { status: 'FAILED', error: `enqueue failed: ${message}`.slice(0, 500) },
      });
      this.logger.error(`Could not enqueue webhook event ${webhookEventId}: ${message}`);
      throw err;
    }
  }

  private async enforceRateLimit(session: string): Promise<void> {
    const bucket = Math.floor(Date.now() / 60_000);
    const key = `rl:waha:${session}:${bucket}`;
    const client = await this.redis.ready();
    const count = await client.incr(key);
    if (count === 1) await client.expire(key, 90);

    if (count > this.config.webhookRateLimit) {
      this.logger.warn(`Webhook rate limit hit for session ${session} (${count}/min)`);
      throw new HttpException(
        { code: 'RATE_LIMITED', message: 'Too many webhook events for this session' },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }
}

/** Drops engine internals (`_data`): large, engine-specific, no business value. */
export function stripEngineInternals<T>(value: T): T {
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (node && typeof node === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, v] of Object.entries(node as Record<string, unknown>)) {
        if (key === '_data') continue;
        out[key] = walk(v);
      }
      return out;
    }
    return node;
  };
  return walk(value) as T;
}
