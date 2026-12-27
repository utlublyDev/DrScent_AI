import { Module } from '@nestjs/common';
import { WhatsappModule } from '../whatsapp/whatsapp.module';
import { WebchatModule } from '../webchat/webchat.module';
import { OutboundDispatcher } from './outbound.dispatcher';
import { HumanReplyService } from './human-reply.service';
import { OutboundController } from './outbound.controller';

/**
 * Channel-agnostic outbound.
 *
 * agents -> outbound -> { whatsapp, webchat }. Nothing below imports the agents module, so the
 * graph stays a tree; the two transports know nothing about each other or about the brain.
 */
@Module({
  imports: [WhatsappModule, WebchatModule],
  controllers: [OutboundController],
  providers: [OutboundDispatcher, HumanReplyService],
  exports: [OutboundDispatcher, HumanReplyService],
})
export class OutboundModule {}
