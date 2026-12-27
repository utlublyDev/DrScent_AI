import { ConflictException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import type { WhatsAppSession } from '@drscent/database';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AppConfig } from '../../config/app-config.service';
import type { SessionSnapshot } from '@drscent/whatsapp';

@Injectable()
export class SessionsService {
  private readonly logger = new Logger(SessionsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
  ) {}

  /**
   * Maps a provider session to a tenant row.
   *
   * Phase 2 binding rule: an unknown provider session is attached to
   * WAHA_DEFAULT_TENANT_SLUG (one business = one tenant for now), and the binding
   * is then permanent in the database. Phase 3 turns this into an explicit admin
   * action so onboarding a second business cannot silently hijack traffic.
   */
  async resolveOrBind(externalId: string): Promise<WhatsAppSession | null> {
    const existing = await this.prisma.db.whatsAppSession.findFirst({
      where: { provider: 'WAHA', externalId },
    });
    if (existing) return existing;

    const tenant = await this.prisma.db.tenant.findUnique({
      where: { slug: this.config.wahaDefaultTenantSlug },
      select: { id: true },
    });
    if (!tenant) {
      this.logger.error(
        `Cannot bind WAHA session '${externalId}': tenant slug '${this.config.wahaDefaultTenantSlug}' does not exist`,
      );
      return null;
    }

    try {
      const created = await this.prisma.db.whatsAppSession.create({
        data: { tenantId: tenant.id, provider: 'WAHA', externalId, status: 'STOPPED' },
      });
      this.logger.log(`Bound WAHA session '${externalId}' to tenant ${tenant.id}`);
      return created;
    } catch {
      // Lost a race with another webhook - read it back.
      return this.prisma.db.whatsAppSession.findFirst({ where: { provider: 'WAHA', externalId } });
    }
  }

  /**
   * Explicit provisioning (Phase 3): an admin binds a provider session to a tenant.
   * Replaces the Phase 2 "first session adopts the default tenant" shortcut.
   */
  async bindExplicit(tenantId: string, externalId: string): Promise<WhatsAppSession> {
    const existing = await this.prisma.db.whatsAppSession.findFirst({
      where: { provider: 'WAHA', externalId },
    });
    if (existing) {
      if (existing.tenantId !== tenantId) {
        throw new ConflictException({
          code: 'SESSION_BOUND_ELSEWHERE',
          message: `Session '${externalId}' is already bound to another tenant`,
        });
      }
      return existing;
    }

    const tenant = await this.prisma.db.tenant.findFirst({
      where: { id: tenantId, deletedAt: null },
      select: { id: true },
    });
    if (!tenant) throw new NotFoundException({ code: 'TENANT_NOT_FOUND', message: 'Tenant not found' });

    return this.prisma.db.whatsAppSession.create({
      data: { tenantId, provider: 'WAHA', externalId, status: 'STOPPED' },
    });
  }

  async applySnapshot(session: WhatsAppSession, snapshot: SessionSnapshot): Promise<void> {
    await this.prisma.db.whatsAppSession.update({
      where: { id: session.id },
      data: {
        status: snapshot.state as WhatsAppSession['status'],
        phoneNumber: snapshot.phoneNumber ? snapshot.phoneNumber.replace('+', '') : session.phoneNumber,
        lastConnectedAt: snapshot.state === 'WORKING' ? new Date() : session.lastConnectedAt,
      },
    });
    if (snapshot.state !== session.status) {
      this.logger.log(`Session ${session.externalId}: ${session.status} -> ${snapshot.state}`);
    }
  }

  async listForTenant(tenantId: string): Promise<WhatsAppSession[]> {
    return this.prisma.db.whatsAppSession.findMany({
      where: { tenantId },
      orderBy: { createdAt: 'asc' },
    });
  }
}
