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
  /**
   * WhatsApp outbound restriction state (compliance error policy). A 463 (reachout
   * timelock) / 475 (message capping) pause or a capping warning is visible here so a
   * human sees it without opening the database.
   */
  outbound?: {
    restricted: boolean;
    sessions: Array<{
      externalId: string;
      status: string;
      restricted: boolean;
      pauseReason: string | null;
      pausedUntil: string | null;
      timelockCount: number;
      cappingCount: number;
      warningLevel: string | null;
    }>;
  };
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
    const outbound = await this.outboundState();

    return {
      status: allUp ? 'ok' : 'degraded',
      checks,
      meta: {
        service: 'drscent-ai-api',
        version: '0.1.0-phase1',
        env: this.config.env,
        uptimeSeconds: Math.round(process.uptime()),
      },
      ...(outbound ? { outbound } : {}),
    };
  }

  /** WhatsApp restriction state per session; undefined when the query itself fails. */
  private async outboundState(): Promise<HealthReport['outbound'] | undefined> {
    try {
      const sessions = await this.prisma.db.whatsAppSession.findMany({
        where: { OR: [{ status: 'WORKING' }, { outboundPausedUntil: { not: null } }, { warningLevel: { not: null } }] },
        orderBy: { createdAt: 'asc' },
        select: {
          externalId: true,
          status: true,
          outboundPausedUntil: true,
          outboundPauseReason: true,
          timelockCount: true,
          cappingCount: true,
          warningLevel: true,
        },
      });
      const now = Date.now();
      const mapped = sessions.map((s) => ({
        externalId: s.externalId,
        status: s.status,
        restricted: Boolean(s.outboundPausedUntil && s.outboundPausedUntil.getTime() > now),
        pauseReason: s.outboundPauseReason,
        pausedUntil: s.outboundPausedUntil?.toISOString() ?? null,
        timelockCount: s.timelockCount,
        cappingCount: s.cappingCount,
        warningLevel: s.warningLevel,
      }));
      return { restricted: mapped.some((s) => s.restricted), sessions: mapped };
    } catch {
      return undefined;
    }
  }
}
