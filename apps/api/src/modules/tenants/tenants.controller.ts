import { Body, Controller, Get, Ip, Post, UseGuards } from '@nestjs/common';
import { AdminKeyGuard } from '../../common/security/admin-key.guard';
import { ZodValidationPipe } from '../../common/pipes/zod-validation.pipe';
import { createTenantSchema, type CreateTenantInput } from '@drscent/shared';
import { TenantsService } from './tenants.service';

@Controller('api/v1/tenants')
@UseGuards(AdminKeyGuard)
export class TenantsController {
  constructor(private readonly tenants: TenantsService) {}

  @Get()
  list() {
    return this.tenants.list();
  }

  @Post()
  create(@Body(new ZodValidationPipe(createTenantSchema)) body: CreateTenantInput, @Ip() ip: string) {
    return this.tenants.create(body, { ip });
  }
}
