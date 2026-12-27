import { Module } from '@nestjs/common';
import { ConversationsModule } from '../conversations/conversations.module';
import { CustomersModule } from '../customers/customers.module';
import { VerificationModule } from '../verification/verification.module';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { WebchatController } from './webchat.controller';
import { WebchatService } from './webchat.service';
import { WebchatOriginGuard } from './webchat.guard';

/**
 * The website channel (Phase 12).
 *
 * Deliberately does NOT import AgentsModule: the agent call for a web message is made by the
 * inbound pipeline (which already owns it for WhatsApp), so the dependency graph stays a tree
 * - agents -> outbound -> { whatsapp, webchat } - with no cycle to untangle.
 */
@Module({
  imports: [ConversationsModule, CustomersModule, VerificationModule, WhatsappModule],
  controllers: [WebchatController],
  providers: [WebchatService, WebchatOriginGuard],
  exports: [WebchatService],
})
export class WebchatModule {}
