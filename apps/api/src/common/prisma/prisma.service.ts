import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { createPrismaClient, type PrismaClient } from '@drscent/database';
import { AppConfig } from '../../config/app-config.service';

/**
 * Single Prisma connection pool for the process.
 * Injected ONLY into repositories/services; the AI layer never sees it.
 */
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

/** host:port/db only - never the credentials. */
function describeTarget(url: string): string {
  try {
    const u = new URL(url);
    return `${u.hostname}:${u.port || '5432'}${u.pathname}`;
  } catch {
    return 'invalid DATABASE_URL';
  }
}

@Injectable()
export class PrismaService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PrismaService.name);
  private client: PrismaClient | null = null;

  constructor(private readonly config: AppConfig) {}

  get db(): PrismaClient {
    if (!this.client) throw new Error('PrismaService used before onModuleInit');
    return this.client;
  }

  async onModuleInit(): Promise<void> {
    this.client = createPrismaClient(this.config.databaseUrl);
    this.client.$on('warn' as never, (e: unknown) => this.logger.warn(JSON.stringify(e)));
    this.client.$on('error' as never, (e: unknown) => this.logger.error(JSON.stringify(e)));

    // Fail fast: an unreachable database must abort boot in seconds with an
    // actionable message, not hang until something else kills the process.
    try {
      await withTimeout(this.client.$connect(), 8_000, 'PostgreSQL connect timed out after 8s');
      // Prisma 7's $connect() is lazy with driver adapters: it resolves without
      // opening a socket (measured: 55ms against a dead port). A real round-trip
      // is the only honest readiness proof at boot.
      await withTimeout(this.client.$queryRaw`SELECT 1`, 8_000, 'PostgreSQL SELECT 1 timed out after 8s');
    } catch (err) {
      throw new Error(
        `PostgreSQL is unreachable (${describeTarget(this.config.databaseUrl)}): ` +
          `${err instanceof Error ? err.message : String(err)}. ` +
          'Check DATABASE_URL and that the drscent-postgres container is running.',
      );
    }
    this.logger.log('PostgreSQL connection established');
  }

  async onModuleDestroy(): Promise<void> {
    if (this.client) {
      await this.client.$disconnect();
      this.client = null;
    }
  }

  async ping(): Promise<number> {
    const started = Date.now();
    await this.db.$queryRaw`SELECT 1`;
    return Date.now() - started;
  }
}
