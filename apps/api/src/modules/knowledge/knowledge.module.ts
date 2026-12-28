import { Module } from '@nestjs/common';
import { KnowledgeService } from './knowledge.service';

/** Phase 16: RAG knowledge retrieval (Qdrant + embeddings). Exported for the agent graph. */
@Module({
  providers: [KnowledgeService],
  exports: [KnowledgeService],
})
export class KnowledgeModule {}
