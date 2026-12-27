import { Body, Controller, Get, Ip, Param, Post, Query, UseGuards } from '@nestjs/common';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { TenantGuard } from '../../common/tenancy/tenant.guard';
import { Tenant } from '../../common/tenancy/tenant.decorator';
import { AdminKeyGuard } from '../../common/security/admin-key.guard';
import type { TenantContext } from '../../common/http/request.types';
import {
  createCustomerSchema,
  customerIdParamSchema,
  listCustomersQuerySchema,
  mergeCustomerSchema,
  verifyCustomerSchema,
  type CreateCustomerInput,
  type MergeCustomerInput,
  type VerifyCustomerInput,
} from '@drscent/shared';
import { CustomersService } from './customers.service';
import { ConversationsService } from '../conversations/conversations.service';

@Controller('api/v1/customers')
@UseGuards(TenantGuard)
export class CustomersController {
  constructor(
    private readonly customers: CustomersService,
    private readonly conversations: ConversationsService,
  ) {}

  @Get()
  list(
    @Tenant() tenant: TenantContext,
    @Query(new ZodValidationPipe(listCustomersQuerySchema)) q: { search?: string; limit: number; cursor?: string },
  ) {
    return this.customers.list(tenant.tenantId, q);
  }

  /** Customer 360 profile (identity, stats, preferences, memories, conversations). */
  @Get(':customerId')
  profile(
    @Tenant() tenant: TenantContext,
    @Param(new ZodValidationPipe(customerIdParamSchema)) params: { customerId: string },
  ) {
    return this.customers.getProfile(tenant.tenantId, params.customerId);
  }

  @Get(':customerId/conversations')
  conversationsList(
    @Tenant() tenant: TenantContext,
    @Param(new ZodValidationPipe(customerIdParamSchema)) params: { customerId: string },
  ) {
    return this.conversations.listForCustomer(tenant.tenantId, params.customerId);
  }

  @Post()
  create(
    @Tenant() tenant: TenantContext,
    @Body(new ZodValidationPipe(createCustomerSchema)) body: CreateCustomerInput,
    @Ip() ip: string,
  ) {
    return this.customers.create(tenant.tenantId, body, { ip });
  }

  /** Human verification of an identity - flips PENDING/PENDING-LID to ACTIVE. */
  @Post(':customerId/verify')
  @UseGuards(AdminKeyGuard)
  verify(
    @Tenant() tenant: TenantContext,
    @Param(new ZodValidationPipe(customerIdParamSchema)) params: { customerId: string },
    @Body(new ZodValidationPipe(verifyCustomerSchema)) body: VerifyCustomerInput,
    @Ip() ip: string,
  ) {
    return this.customers.verify(tenant.tenantId, params.customerId, body, { ip, actorType: 'PLATFORM_ADMIN' });
  }

  /** Merge an unverified identity into a verified customer (transactional). */
  @Post(':customerId/merge')
  @UseGuards(AdminKeyGuard)
  merge(
    @Tenant() tenant: TenantContext,
    @Param(new ZodValidationPipe(customerIdParamSchema)) params: { customerId: string },
    @Body(new ZodValidationPipe(mergeCustomerSchema)) body: MergeCustomerInput,
    @Ip() ip: string,
  ) {
    return this.customers.merge(tenant.tenantId, params.customerId, body, { ip });
  }
}
