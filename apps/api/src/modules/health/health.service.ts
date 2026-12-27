import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { RedisService } from '../../common/redis/redis.service';
import { AppConfig } from '../../config/app-config.service';

export interface CheckResult {
  status: 'up' | 'down';
  latencyMs: number | null;
  detail?: string;
}

export interface HealthReport {
  status: 'ok' | 'degraded';
  checks: Record<string, CheckResult>;
  meta: { service: string; version: string; env: string; uptimeSeconds: number };
}

async function timed(fn: () => Promise<unknown>): Promise<CheckResult> {
  const started = Date.now();
  try {
    await fn();
    return { status: 'up', latencyMs: Date.now() - started };
  } catch (err) {
    return {
      status: 'down',
      latencyMs: Date.now() - started,
      detail: err instanceof Error ? err.message.slice(0, 160) : 'unknown error',
    };
  }
}

@Injectable()
export class HealthService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: AppConfig,
  ) {}

  async check(): Promise<HealthReport> {
    const [database, redis, qdrant] = await Promise.all([
      timed(() => this.prisma.ping()),
      timed(() => this.redis.ping()),
      timed(async () => {
        const res = await fetch(`${this.config.qdrantUrl}/healthz`, {
          signal: AbortSignal.timeout(2500),
        });
        if (!res.ok) throw new Error(`qdrant health status ${res.status}`);
      }),
    ]);

    const checks = { database, redis, qdrant };
    const allUp = Object.values(checks).every((c) => c.status === 'up');

    return {
      status: allUp ? 'ok' : 'degraded',
      checks,
      meta: {
        service: 'drscent-ai-api',
        version: '0.1.0-phase1',
        env: this.config.env,
        uptimeSeconds: Math.round(process.uptime()),
      },
    };
  }
}
