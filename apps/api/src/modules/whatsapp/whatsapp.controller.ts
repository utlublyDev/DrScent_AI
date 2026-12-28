import { Body, Controller, Get, HttpCode, Inject, Param, Post, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { WHATSAPP_PROVIDER, type WhatsAppProvider } from '@drscent/whatsapp';
import { AdminKeyGuard } from '../../common/security/admin-key.guard';
import { TenantGuard } from '../../common/tenancy/tenant.guard';
import { Tenant } from '../../common/tenancy/tenant.decorator';
import type { TenantContext } from '../../common/http/request.types';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { WhatsappService } from './whatsapp.service';
import { SessionsService } from './sessions.service';
import { PresenceService } from './presence.service';
import { OutboundGuardService } from './outbound-guard.service';

const sendSchema = z.object({
  chatId: z.string().min(5).max(32),
  text: z.string().min(1).max(4096),
  session: z.string().min(1).max(64).optional(),
});

const wireSchema = z.object({ session: z.string().min(1).max(64) });
const bindSchema = z.object({ session: z.string().min(1).max(64) });
const resumeOutboundSchema = z.object({ session: z.string().min(1).max(64).optional() });

/** Operational endpoints for the WhatsApp integration. Guarded like any admin surface. */
@Controller('api/v1/whatsapp')
@UseGuards(AdminKeyGuard, TenantGuard)
export class WhatsappController {
  constructor(
    @Inject(WHATSAPP_PROVIDER) private readonly provider: WhatsAppProvider,
    private readonly whatsapp: WhatsappService,
    private readonly sessions: SessionsService,
    private readonly presence: PresenceService,
    private readonly guard: OutboundGuardService,
  ) {}

  /** Is the number advertising itself as online, and can this engine show "typing..."? */
  @Get('presence')
  presenceStatus() {
    return this.presence.status();
  }

  /**
   * Outbound compliance state: restriction pause (463/475), capping warnings and counts,
   * caps and quiet-hours config. This is where a human sees why outbound is paused.
   */
  @Get('outbound')
  outboundState(@Tenant() tenant: TenantContext) {
    return this.guard.state(tenant.tenantId);
  }

  /** Manual resume after a human confirmed the restriction lifted (never restarts WAHA). */
  @Post('outbound/resume')
  @HttpCode(200)
  async resumeOutbound(
    @Tenant() tenant: TenantContext,
    @Body(new ZodValidationPipe(resumeOutboundSchema)) body: { session?: string },
  ) {
    const resumed = await this.guard.resume(tenant.tenantId, {
      ...(body.session ? { sessionExternalId: body.session } : {}),
      actorId: 'admin-api',
    });
    return { resumed, state: await this.guard.state(tenant.tenantId) };
  }

  @Get('sessions')
  async sessionsList(@Tenant() tenant: TenantContext) {
    const [live, bound] = await Promise.all([this.provider.listSessions(), this.sessions.listForTenant(tenant.tenantId)]);
    return {
      provider: this.provider.kind,
      bound: bound.map((s) => ({ externalId: s.externalId, status: s.status, phoneNumber: s.phoneNumber, lastConnectedAt: s.lastConnectedAt })),
      live,
    };
  }

  @Post('messages')
  send(
    @Tenant() tenant: TenantContext,
    @Body(new ZodValidationPipe(sendSchema)) body: { chatId: string; text: string; session?: string },
  ) {
    return this.whatsapp.sendText({
      tenantId: tenant.tenantId,
      ...(body.session ? { sessionExternalId: body.session } : {}),
      chatId: body.chatId,
      text: body.text,
      senderType: 'AGENT',
    });
  }

  /** Explicitly binds a provider session to the calling tenant. */
  @Post('sessions/bind')
  async bind(@Tenant() tenant: TenantContext, @Body(new ZodValidationPipe(bindSchema)) body: { session: string }) {
    const bound = await this.sessions.bindExplicit(tenant.tenantId, body.session);
    const live = (await this.provider.listSessions()).find((s) => s.externalId === body.session);
    if (live) await this.sessions.applySnapshot(bound, live);
    return { externalId: bound.externalId, tenantId: bound.tenantId, status: bound.status };
  }

  /** Registers this API as the webhook receiver for a session (idempotent). */
  @Post('webhooks/wire')
  wire(@Body(new ZodValidationPipe(wireSchema)) body: { session: string }) {
    return this.whatsapp.wireWebhooks(body.session);
  }
}
