import { Global, Module } from '@nestjs/common';
import { Queue } from 'bullmq';
import Redis from 'ioredis';
import { AppConfig } from '../../config/app-config.service';

export const INBOUND_QUEUE = Symbol('INBOUND_QUEUE');
export const INBOUND_QUEUE_NAME = 'inbound-messages';

/**
 * BullMQ connections must not be shared with normal command connections:
 * blocking commands need `maxRetriesPerRequest: null`, so the queue gets its own
 * ioredis instance derived from REDIS_URL.
 */
export function createBullConnection(redisUrl: string): Redis {
  return new Redis(redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false });
}

@Global()
@Module({
  providers: [
    {
      provide: INBOUND_QUEUE,
      inject: [AppConfig],
      useFactory: (config: AppConfig) =>
        new Queue(INBOUND_QUEUE_NAME, {
          connection: createBullConnection(config.redisUrl),
          defaultJobOptions: {
            attempts: 5,
            backoff: { type: 'exponential', delay: 2_000 },
            removeOnComplete: { age: 3_600, count: 5_000 },
            removeOnFail: { age: 86_400 },
          },
        }),
    },
  ],
  exports: [INBOUND_QUEUE],
})
export class QueueModule {}
