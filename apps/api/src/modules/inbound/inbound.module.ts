import { Module } from '@nestjs/common';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { ConversationsModule } from '../conversations/conversations.module';
import { AgentsModule } from '../agents/agents.module';
import { VerificationModule } from '../verification/verification.module';
import { CommerceModule } from '../commerce/commerce.module';
import { MediaModule } from '../media/media.module';
import { WebchatModule } from '../webchat/webchat.module';
import { InboundService } from './inbound.service';
import { InboundWorker } from './inbound.worker';

@Module({
  imports: [
    WhatsappModule,
    ConversationsModule,
    AgentsModule,
    VerificationModule,
    CommerceModule,
    MediaModule,
    WebchatModule,
  ],
  providers: [InboundService, InboundWorker],
  exports: [InboundService],
})
export class InboundModule {}
