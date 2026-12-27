import { Module } from '@nestjs/common';
import { CommerceService } from './commerce.service';

/** Read-only Medusa bridge. Exported so the agent can ground product/order answers. */
@Module({
  providers: [CommerceService],
  exports: [CommerceService],
})
export class CommerceModule {}
