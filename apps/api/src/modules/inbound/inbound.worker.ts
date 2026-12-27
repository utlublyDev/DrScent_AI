import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Worker } from 'bullmq';
import { AppConfig } from '../../config/app-config.service';
import { INBOUND_QUEUE_NAME, createBullConnection } from '../../common/queue/queue.module';
import { InboundService } from './inbound.service';

/** BullMQ worker: the only place inbound webhook events are turned into business data. */
@Injectable()
export class InboundWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(InboundWorker.name);
  private worker: Worker | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly inbound: InboundService,
  ) {}

  onModuleInit(): void {
    this.worker = new Worker(
      INBOUND_QUEUE_NAME,
      // One queue, two channels: the payload says which one (Phase 12). WhatsApp jobs carry
      // a webhookEventId exactly as before; web jobs carry the stored message id.
      async (job) => {
        const data = job.data as { webhookEventId?: string; webMessageId?: string };
        if (data.webMessageId) return this.inbound.processWebMessage(data.webMessageId);
        if (data.webhookEventId) return this.inbound.process(data.webhookEventId);
        throw new Error('inbound job carries neither webhookEventId nor webMessageId');
      },
      {
        connection: createBullConnection(this.config.redisUrl),
        concurrency: 4,
      },
    );
    this.worker.on('failed', (job, err) => {
      this.logger.error(`Job ${job?.id ?? '?'} failed: ${err.message}`);
    });
    this.logger.log(`Inbound worker listening on queue '${INBOUND_QUEUE_NAME}'`);

    // Recover events stored but never processed (e.g. a crash between insert and enqueue).
    setTimeout(() => {
      this.inbound.reconcilePending().catch((err: unknown) =>
        this.logger.warn(`Reconciliation failed: ${err instanceof Error ? err.message : err}`),
      );
    }, 5_000).unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    await this.worker?.close();
    this.worker = null;
  }
}
