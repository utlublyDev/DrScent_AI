import { Module } from '@nestjs/common';
import { MailService } from './mail.service';
import { VerificationService } from './verification.service';

/** Email OTP: deterministic backend verification, exported for the inbound pipeline. */
@Module({
  providers: [MailService, VerificationService],
  exports: [MailService, VerificationService],
})
export class VerificationModule {}
