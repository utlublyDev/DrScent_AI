import { Module } from '@nestjs/common';
import { AdminKeyGuard } from '../../common/security/admin-key.guard';
import { TenantsController } from './tenants.controller';
import { TenantsService } from './tenants.service';

@Module({ controllers: [TenantsController], providers: [TenantsService, AdminKeyGuard] })
export class TenantsModule {}
