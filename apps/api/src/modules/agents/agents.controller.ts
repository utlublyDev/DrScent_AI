import { Controller, Param, Post, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { TenantGuard } from '../../common/tenancy/tenant.guard';
import { Tenant } from '../../common/tenancy/tenant.decorator';
import { AdminKeyGuard } from '../../common/security/admin-key.guard';
import type { TenantContext } from '../../common/http/request.types';
import { conversationIdParamSchema } from '@drscent/shared';
import { AgentService } from './agent.service';

const querySchema = z.object({ send: z.enum(['true', 'false']).default('false') });

@Controller('api/v1/conversations')
@UseGuards(TenantGuard)
export class AgentsController {
  constructor(private readonly agents: AgentService) {}

  /**
   * Runs the supervisor and returns its decision.
   * `?send=true` also delivers the reply on WhatsApp (admin key required).
   */
  @Post(':conversationId/agent')
  async run(
    @Tenant() tenant: TenantContext,
    @Param(new ZodValidationPipe(conversationIdParamSchema)) params: { conversationId: string },
    @Query(new ZodValidationPipe(querySchema)) q: { send: 'true' | 'false' },
  ) {
    return this.agents.replyTo(tenant.tenantId, params.conversationId, { send: q.send === 'true' });
  }
}
