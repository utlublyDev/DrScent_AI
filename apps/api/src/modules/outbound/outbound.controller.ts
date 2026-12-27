import { Body, Controller, HttpCode, Param, Post, Req, UseGuards } from '@nestjs/common';
import type { Request } from 'express';
import {
  conversationIdParamSchema,
  humanReplySchema,
  type HumanReplyInput,
} from '@drscent/shared';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { TenantGuard } from '../../common/tenancy/tenant.guard';
import { Tenant } from '../../common/tenancy/tenant.decorator';
import { AdminKeyGuard } from '../../common/security/admin-key.guard';
import type { TenantContext } from '../../common/http/request.types';
import { HumanReplyService } from './human-reply.service';

/**
 * Human replies, routed through the dispatcher (Phase 12).
 *
 * Admin-key protected: a colleague speaking as the shop must never be something a customer or
 * the model can trigger. The reply lands on the conversation's own channel - WhatsApp out through
 * WAHA, website out through the SSE stream - and the thread becomes HUMAN_ACTIVE so the AI stops.
 */
@Controller('api/v1/conversations')
@UseGuards(TenantGuard)
export class OutboundController {
  constructor(private readonly humanReply: HumanReplyService) {}

  @Post(':conversationId/reply')
  @HttpCode(201)
  @UseGuards(AdminKeyGuard)
  reply(
    @Tenant() tenant: TenantContext,
    @Param(new ZodValidationPipe(conversationIdParamSchema)) params: { conversationId: string },
    @Body(new ZodValidationPipe(humanReplySchema)) body: HumanReplyInput,
    @Req() req: Request,
  ) {
    return this.humanReply.reply({
      tenantId: tenant.tenantId,
      conversationId: params.conversationId,
      text: body.text,
      senderUserId: body.senderUserId ?? null,
      ip: req.ip,
    });
  }
}
