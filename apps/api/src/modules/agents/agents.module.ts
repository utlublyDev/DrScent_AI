import { Module } from '@nestjs/common';
import { CommerceModule } from '../commerce/commerce.module';
import { KnowledgeModule } from '../knowledge/knowledge.module';
import { MediaModule } from '../media/media.module';
import { OutboundModule } from '../outbound/outbound.module';
import { AgentsController } from './agents.controller';
import { AgentService } from './agent.service';

@Module({
  // OutboundModule carries the channel decision (WhatsApp or web); the agent never picks a transport.
  imports: [OutboundModule, CommerceModule, MediaModule, KnowledgeModule],
  controllers: [AgentsController],
  providers: [AgentService],
  exports: [AgentService],
})
export class AgentsModule {}
