import { Injectable, Logger } from '@nestjs/common';
import { createTransport, type Transporter } from 'nodemailer';
import { AppConfig } from '../../config/app-config.service';

/**
 * Transactional email for OTP delivery.
 *
 * Configuration is deliberately explicit: `SMTP_HOST` unset means the local dev catcher
 * (Mailpit on 127.0.0.1:1025), which is loudly logged as such so nobody mistakes it for
 * real delivery. Production needs a real SMTP account in `.env`.
 */
@Injectable()
export class MailService {
  private readonly logger = new Logger(MailService.name);
  private readonly transporter: Transporter;
  private readonly from: string;
  private readonly usingDevCatcher: boolean;

  constructor(private readonly config: AppConfig) {
    const host = config.smtpHost ?? '127.0.0.1';
    const port = config.smtpPort ?? 1025;
    this.usingDevCatcher = !config.smtpHost;
    this.from = config.mailFrom ?? 'Dr. Scent <no-reply@dr-scent.local>';
    this.transporter = createTransport({
      host,
      port,
      // 465 speaks TLS from the first byte; 587 upgrades with STARTTLS.
      secure: config.smtpSecure || port === 465,
      ...(config.smtpUser ? { auth: { user: config.smtpUser, pass: config.smtpPass ?? '' } } : {}),
      connectionTimeout: 10_000,
    });
    this.logger.log(
      this.usingDevCatcher
        ? `Mail: DEV catcher at ${host}:${port} (no SMTP_HOST set - real customers will NOT receive email)`
        : `Mail: SMTP ${host}:${port} as ${this.from}`,
    );
  }

  /** Sends the verification code. Throws when the transport fails - the caller must not claim success. */
  async sendVerificationCode(to: string, code: string, minutes: number): Promise<void> {
    const text = [
      `كود التحقق الخاص بك في Dr. Scent: ${code}`,
      `صالح لمدة ${minutes} دقائق. لا تشارك الكود مع أي شخص.`,
      '',
      `Your Dr. Scent verification code: ${code}`,
      `Valid for ${minutes} minutes. Never share this code with anyone.`,
    ].join('\n');

    const html = `
      <div style="font-family:-apple-system,Segoe UI,Arial,sans-serif;max-width:520px;margin:0 auto;padding:24px">
        <h2 style="margin:0 0 8px;font-size:18px">Dr. Scent — كود التحقق</h2>
        <p style="color:#555;margin:0 0 18px">استخدم الكود التالي لتأكيد بريدك ومتابعة طلبك.</p>
        <div style="font-size:34px;letter-spacing:8px;font-weight:700;background:#f6f3ee;border-radius:12px;padding:18px;text-align:center">${code}</div>
        <p style="color:#777;font-size:13px;margin:16px 0 0">صالح لمدة ${minutes} دقائق · Valid for ${minutes} minutes</p>
        <hr style="border:none;border-top:1px solid #eee;margin:20px 0">
        <p style="color:#777;font-size:13px;margin:0">Your verification code: <b>${code}</b><br>If you did not request this, ignore this email.</p>
      </div>`;

    await this.transporter.sendMail({
      from: this.from,
      to,
      subject: `Dr. Scent — كود التحقق ${code}`,
      text,
      html,
    });
    this.logger.log(`Verification email ${this.usingDevCatcher ? '(dev catcher) ' : ''}sent to ${maskEmail(to)}`);
  }
}

function maskEmail(email: string): string {
  const [user, domain] = email.split('@');
  if (!domain || !user) return '***';
  return `${user.slice(0, 2)}***@${domain}`;
}
