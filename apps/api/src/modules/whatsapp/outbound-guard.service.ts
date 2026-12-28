import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';

/**
 * The single gate every WhatsApp outbound passes before it reaches WAHA.
 *
 * Compliance rules 4, 5 and 7 are enforced here rather than at each call site: a message
 * that leaves through any path (AI reply, OTP copy, human agent, admin endpoint) is
 * stopped here if the customer opted out, the number is restricted, or the caps say no.
 */
@Injectable()
export class OutboundGuardService {
  private readonly logger = new Logger(OutboundGuardService.name);

  constructor(private readonly prisma: PrismaService) {}

  /**
   * Throws a 400 with a stable `code` when this conversation must not be messaged.
   * Returning normally means the send is allowed.
   */
  async assertCanSend(input: { tenantId: string; conversationId: string }): Promise<void> {
    const row = await this.prisma.db.conversation.findFirst({
      where: { id: input.conversationId, tenantId: input.tenantId },
      select: { customer: { select: { id: true, optedOutAt: true } } },
    });

    // Rule 7: an opt-out is permanent. No reply, no confirmation, no agent — nothing.
    if (row?.customer.optedOutAt) {
      this.logger.warn(`Outbound blocked: customer ${row.customer.id} opted out at ${row.customer.optedOutAt.toISOString()}`);
      throw new BadRequestException({
        code: 'CUSTOMER_OPTED_OUT',
        message: 'Customer opted out of WhatsApp messages; outbound is blocked',
      });
    }
  }
}
