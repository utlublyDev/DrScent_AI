import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';
import { AppConfig } from '../../config/app-config.service';

/** Redis client used for queues (Phase 2) and for health checks. */
@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RedisService.name);
  private client: Redis | null = null;

  constructor(private readonly config: AppConfig) {}

  get redis(): Redis {
    if (!this.client) throw new Error('RedisService used before onModuleInit');
    return this.client;
  }

  onModuleInit(): void {
    this.client = new Redis(this.config.redisUrl, {
      lazyConnect: true,
      maxRetriesPerRequest: 2,
      // Commands issued before the lazy connection is established must queue, not
      // throw "Stream isn't writeable and enableOfflineQueue options is false"
      // (measured: the first rate-limit INCR after boot failed with exactly that).
      enableOfflineQueue: true,
      connectTimeout: 3000,
    });
    this.client.on('error', (err: Error) => this.logger.warn(`Redis error: ${err.message}`));
    this.logger.log('Redis client initialised');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      this.client.disconnect();
      this.client = null;
    }
  }

  /** Connects on first use (lazyConnect) and returns a client that can run commands. */
  async ready(): Promise<Redis> {
    const client = this.redis;
    if (client.status === 'wait' || client.status === 'close' || client.status === 'end') {
      await client.connect();
    }
    return client;
  }

  async ping(): Promise<number> {
    const started = Date.now();
    const client = await this.ready();
    const reply = await client.ping();
    if (reply !== 'PONG') throw new Error(`unexpected PING reply: ${reply}`);
    return Date.now() - started;
  }
}
