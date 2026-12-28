import { Module } from '@nestjs/common';
import { MetaCloudProvider, WahaProvider, WHATSAPP_PROVIDER, type WhatsAppProvider } from '@drscent/whatsapp';
import { AppConfig } from '../../config/app-config.service';
import { ConversationsModule } from '../conversations/conversations.module';
import { SessionsService } from './sessions.service';
import { WhatsappService } from './whatsapp.service';
import { WhatsappController } from './whatsapp.controller';
import { PresenceService } from './presence.service';
import { OutboundGuardService } from './outbound-guard.service';

@Module({
  imports: [ConversationsModule],
  controllers: [WhatsappController],
  providers: [
    SessionsService,
    WhatsappService,
    PresenceService,
    OutboundGuardService,
    {
      // One env var decides the provider; nothing outside this factory knows which one.
      provide: WHATSAPP_PROVIDER,
      inject: [AppConfig],
      useFactory: (config: AppConfig): WhatsAppProvider => {
        if (config.whatsappProvider === 'META_CLOUD') return new MetaCloudProvider();
        return new WahaProvider({
          baseUrl: config.wahaBaseUrl,
          apiKey: config.wahaApiKey,
          ...(config.wahaWebhookSecret ? { webhookSecret: config.wahaWebhookSecret } : {}),
        });
      },
    },
  ],
  exports: [WHATSAPP_PROVIDER, WhatsappService, SessionsService, PresenceService, OutboundGuardService],
})
export class WhatsappModule {}
