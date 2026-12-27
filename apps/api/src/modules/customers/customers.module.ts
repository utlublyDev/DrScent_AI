import { Module } from '@nestjs/common';
import { TenantGuard } from '../../common/tenancy/tenant.guard';
import { AdminKeyGuard } from '../../common/security/admin-key.guard';
import { ConversationsModule } from '../conversations/conversations.module';
import { CommerceModule } from '../commerce/commerce.module';
import { CustomersController } from './customers.controller';
import { CustomersService } from './customers.service';

@Module({
  imports: [ConversationsModule, CommerceModule],
  controllers: [CustomersController],
  providers: [CustomersService, TenantGuard, AdminKeyGuard],
  // Phase 12: the webchat link flow reuses the Phase 3 merge instead of inventing its own.
  exports: [CustomersService],
})
export class CustomersModule {}
