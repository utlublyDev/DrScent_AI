import { Module } from '@nestjs/common';
import { AppConfigModule } from './config/app-config.module';
import { LoggerModule } from './common/logger/logger.module';
import { PrismaModule } from './common/prisma/prisma.module';
import { RedisModule } from './common/redis/redis.module';
import { QueueModule } from './common/queue/queue.module';
import { HealthModule } from './modules/health/health.module';
import { TenantsModule } from './modules/tenants/tenants.module';
import { CustomersModule } from './modules/customers/customers.module';
import { ConversationsModule } from './modules/conversations/conversations.module';
import { WhatsappModule } from './modules/whatsapp/whatsapp.module';
import { WebhooksModule } from './modules/webhooks/webhooks.module';
import { InboundModule } from './modules/inbound/inbound.module';
import { AgentsModule } from './modules/agents/agents.module';
import { CommerceModule } from './modules/commerce/commerce.module';
import { WebchatModule } from './modules/webchat/webchat.module';
import { OutboundModule } from './modules/outbound/outbound.module';

@Module({
  imports: [
    AppConfigModule,
    LoggerModule,
    PrismaModule,
    RedisModule,
    QueueModule,
    HealthModule,
    TenantsModule,
    CustomersModule,
    ConversationsModule,
    WhatsappModule,
    WebhooksModule,
    AgentsModule,
    InboundModule,
    CommerceModule,
    WebchatModule,
    OutboundModule,
  ],
})
export class AppModule {}
