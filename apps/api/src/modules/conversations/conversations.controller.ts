import { Controller, Get, HttpCode, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { TenantGuard } from '../../common/tenancy/tenant.guard';
import { Tenant } from '../../common/tenancy/tenant.decorator';
import { AdminKeyGuard } from '../../common/security/admin-key.guard';
import type { TenantContext } from '../../common/http/request.types';
import { conversationIdParamSchema, paginationSchema } from '@drscent/shared';
import { ConversationsService } from './conversations.service';

@Controller('api/v1/conversations')
@UseGuards(TenantGuard)
export class ConversationsController {
  constructor(private readonly conversations: ConversationsService) {}

  /** Message history. Tenant-scoped: a conversation id from another tenant is a 404. */
  @Get(':conversationId/messages')
  messages(
    @Tenant() tenant: TenantContext,
    @Param(new ZodValidationPipe(conversationIdParamSchema)) params: { conversationId: string },
    @Query(new ZodValidationPipe(paginationSchema)) q: { limit: number; cursor?: string },
  ) {
    return this.conversations.listMessages(tenant.tenantId, params.conversationId, q);
  }

  /**
   * Hand a parked (or human-owned) conversation back to the AI. Admin action: it reverses
   * an explicit "a human takes this one" decision, so it is not something the AI may do.
   */
  @Post(':conversationId/resume')
  @HttpCode(200)
  @UseGuards(AdminKeyGuard)
  resume(
    @Tenant() tenant: TenantContext,
    @Param(new ZodValidationPipe(conversationIdParamSchema)) params: { conversationId: string },
    @Query('force') force?: string,
  ) {
    return this.conversations.resumeAi(tenant.tenantId, params.conversationId, force === 'true');
  }
}
