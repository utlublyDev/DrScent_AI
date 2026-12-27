import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { WHATSAPP_PROVIDER, type WhatsAppProvider } from '@drscent/whatsapp';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AppConfig } from '../../config/app-config.service';

export interface PresenceStatus {
  enabled: boolean;
  heartbeatSeconds: number;
  typingSupported: boolean;
  onlineSessions: string[];
  lastPulseAt: string | null;
  lastError: string | null;
  engine: string | null;
  providerSessions?: Array<{ externalId: string; state: string }>;
}

/**
 * Keeps the linked WhatsApp account showing as **online**.
 *
 * WhatsApp does not have a "permanent online" switch: presence is what the linked
 * device broadcasts, and it expires when the device goes idle. A customer looking at
 * the chat then sees "last seen ..." instead of a live business, which reads as a dead
 * support line. So we refresh it on a heartbeat while the session is WORKING.
 *
 * Measured on WAHA 2026.11.1 / WEBJS: `POST /api/{session}/presence {"presence":"online"}`
 * -> 201 and `GET /api/sessions` reports `presence: "online"`. The same endpoint with a
 * `chatId` (the typing bubble) is 501 on WEBJS - hence `typingSupported`.
 */
@Injectable()
export class PresenceService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PresenceService.name);
  private timer: NodeJS.Timeout | null = null;
  private bootTimer: NodeJS.Timeout | null = null;
  private onlineSessions: string[] = [];
  private lastPulseAt: Date | null = null;
  private lastError: string | null = null;
  private engine: string | null = null;
  private pulsing = false;

  constructor(
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  onModuleInit(): void {
    const seconds = this.config.presenceHeartbeatSeconds;
    // Ask the provider what it can actually do before we promise anything.
    void this.provider
      .detectCapabilities?.()
      .then((caps) => {
        this.engine = caps.engine;
        this.logger.log(
          `Provider engine=${caps.engine}; typing bubble ${caps.chatPresence ? 'supported' : 'NOT supported by this engine'}`,
        );
      })
      .catch(() => undefined);

    if (seconds <= 0) {
      this.logger.warn('Presence heartbeat disabled (WHATSAPP_PRESENCE_HEARTBEAT_SECONDS=0): the number will show as offline');
      return;
    }
    // Not during boot: WAHA may still be starting, and a failed pulse must never delay readiness.
    this.bootTimer = setTimeout(() => void this.pulse(), 3_000);
    this.bootTimer.unref?.();
    this.timer = setInterval(() => void this.pulse(), seconds * 1_000);
    this.timer.unref?.();
    this.logger.log(
      `Presence heartbeat every ${seconds}s; typing bubble=${this.config.agentTypingIndicator ? 'wanted' : 'off'}`,
    );
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.bootTimer) clearTimeout(this.bootTimer);
    this.timer = null;
    this.bootTimer = null;
  }

  /** One heartbeat: announce every WORKING session as online. */
  async pulse(): Promise<void> {
    if (this.pulsing) return;
    this.pulsing = true;
    try {
      const sessions = await this.prisma.db.whatsAppSession.findMany({
        where: { status: 'WORKING' },
        select: { externalId: true },
      });
      if (sessions.length === 0) {
        this.lastPulseAt = new Date();
        return;
      }

      const online: string[] = [];
      for (const session of sessions) {
        try {
          await this.provider.setPresence(session.externalId, 'online');
          online.push(session.externalId);
        } catch (err) {
          this.lastError = err instanceof Error ? err.message : String(err);
          this.logger.warn(`Presence pulse failed for ${session.externalId}: ${this.lastError}`);
        }
      }
      this.onlineSessions = online;
      this.lastPulseAt = new Date();
      if (online.length > 0) this.logger.debug?.(`Presence online for ${online.join(', ')}`);
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err);
      this.logger.warn(`Presence heartbeat failed: ${this.lastError}`);
    } finally {
      this.pulsing = false;
    }
  }

  async status(): Promise<PresenceStatus> {
    const live = await this.provider.listSessions().catch(() => []);
    return {
      enabled: this.config.presenceHeartbeatSeconds > 0,
      heartbeatSeconds: this.config.presenceHeartbeatSeconds,
      typingSupported: this.provider.supportsChatPresence(),
      onlineSessions: this.onlineSessions,
      lastPulseAt: this.lastPulseAt?.toISOString() ?? null,
      lastError: this.lastError,
      engine: this.engine,
      ...(live.length ? { providerSessions: live.map((s) => ({ externalId: s.externalId, state: s.state })) } : {}),
    };
  }
}
