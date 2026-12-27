import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../common/prisma/prisma.service';
import { AppConfig } from '../../config/app-config.service';
import { MailService } from './mail.service';
import { issueCode, matchesCode } from './code-hash';

export type VerifyOutcome = 'verified' | 'wrong_code' | 'expired' | 'too_many_attempts' | 'no_challenge';

export interface StartedChallenge {
  email: string;
  expiresAt: Date;
  /** True when a live challenge already existed and was re-sent instead of replaced. */
  reused: boolean;
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i;
const CODE_RE = /^\s*(\d{6})\s*$/;

/**
 * Customers write and dictate addresses in ways no strict regex accepts: "name at gmail dot com",
 * "name @gmail . com", Arabic-Indic digits, the full-width @. Normalising first is the difference
 * between the OTP flow starting and the model inventing an answer about an email it never saw.
 */
export function normalizeEmailText(text: string): string {
  return text
    // Arabic-Indic and Persian digits -> ASCII, so ٦ becomes 6 and phone-shaped local parts work.
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/\uFF20/g, '@')
    // spaced separators: "name @ gmail . com"
    .replace(/\s*@\s*/g, '@')
    .replace(/([a-z0-9])\s*\.\s*([a-z0-9])/gi, '$1.$2');
}

/**
 * The dictated form: "hossammajed at outlook dot com", "hossammajed [at] outlook [dot] com".
 *
 * Deliberately refuses a multi-word local part: in "hossam masoud at gmail dot com" the address
 * could be hossam@, masoud@ or hossammasoud@ - guessing one sends a verification code to a
 * stranger. Ambiguity must be answered with a question, never with a guess.
 */
export function spokenEmail(text: string): string | null {
  const re =
    /([a-z0-9._%+-]+)\s*(?:\[at\]|\(at\)|\bat\b|آت)\s*([a-z0-9-]+)\s*(?:\[dot\]|\(dot\)|\bdot\b|نقطة|دوت)\s*([a-z]{2,})/i;
  const m = re.exec(text);
  if (!m) return null;
  // Anything alphanumeric immediately before the local part means it is the tail of a longer
  // name, not the whole address.
  const before = text.slice(0, m.index);
  if (/[A-Za-z0-9._%+-]\s*$/.test(before)) return null;
  return `${m[1]}@${m[2]}.${m[3]}`.toLowerCase();
}

/** True when the text is trying to be an email but is not one we can safely use. */
export function looksLikeEmailAttempt(text: string | null | undefined): boolean {
  if (!text) return false;
  const t = normalizeEmailText(text);
  if (EMAIL_RE.test(t)) return false;
  return (
    /@/.test(t) ||
    /(?:\bat\b|آت|\[at\]).{0,32}(?:dot|\.|نقطة|\[dot\])/i.test(t) ||
    /\b(gmail|outlook|hotmail|icloud|yahoo|nutqx)\b/i.test(t)
  );
}

/**
 * Email OTP verification.
 *
 * Everything here is deterministic backend logic on purpose: the code is generated with
 * `crypto`, stored as a salted SHA-256 hash, compared in constant time, bounded by an
 * expiry and an attempt counter. The model never sees the code and never decides whether
 * it is valid - it only ever receives the resulting boolean ("emailVerified") later.
 */
@Injectable()
export class VerificationService {
  private readonly logger = new Logger(VerificationService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: AppConfig,
    private readonly mail: MailService,
  ) {}

  /** Pulls an email address out of a customer message, or null. */
  static extractEmail(text: string | null | undefined): string | null {
    if (!text) return null;
    const normalized = normalizeEmailText(text);
    const direct = normalized.match(EMAIL_RE);
    if (direct) return direct[0].toLowerCase();
    // Same address, said out loud: "name at gmail dot com".
    return spokenEmail(normalized);
  }

  /** Pulls a 6-digit verification code out of a customer message, or null. */
  static extractCode(text: string | null | undefined): string | null {
    if (!text) return null;
    const strict = text.match(CODE_RE);
    if (strict) return strict[1] ?? null;
    // Customers wrap the code in words: "الكود 123456", "code: 123456", "123456.". Only look
    // inside a short, code-shaped message, so an order number inside a real question is never
    // mistaken for a code - and the caller ignores a code with no open challenge anyway.
    if (text.length > 24 || text.trim().split(/\s+/).length > 4) return null;
    const loose = text.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .match(/(?<!\d)(\d{6})(?!\d)/);
    return loose?.[1] ?? null;
  }

  /**
   * Creates (or re-sends) a challenge and emails the code. Refuses to send more than one
   * code per `resendCooldownSeconds` so a customer cannot be used as a mail bomb.
   */
  async start(tenantId: string, customerId: string, email: string): Promise<StartedChallenge> {
    const normalized = email.trim().toLowerCase();
    const now = new Date();

    const live = await this.prisma.db.emailChallenge.findFirst({
      where: { tenantId, customerId, email: normalized, consumedAt: null, expiresAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
    });

    if (live && now.getTime() - live.createdAt.getTime() < this.config.otpResendCooldownSeconds * 1000) {
      // Still fresh: re-send the same window rather than issuing a second code.
      return { email: normalized, expiresAt: live.expiresAt, reused: true };
    }

    // Only one live challenge per customer: older ones die here.
    await this.prisma.db.emailChallenge.updateMany({
      where: { tenantId, customerId, consumedAt: null },
      data: { consumedAt: now },
    });

    // Salted SHA-256 (code-hash.ts): the plaintext never reaches the database.
    const { code, codeHash } = issueCode();
    const expiresAt = new Date(now.getTime() + this.config.otpValidityMinutes * 60_000);

    await this.prisma.db.emailChallenge.create({
      data: {
        tenantId,
        customerId,
        email: normalized,
        codeHash,
        expiresAt,
      },
    });

    await this.mail.sendVerificationCode(normalized, code, this.config.otpValidityMinutes);
    this.logger.log(`OTP issued for customer ${customerId} to ${normalized} (expires ${expiresAt.toISOString()})`);
    return { email: normalized, expiresAt, reused: false };
  }

  /**
   * Checks a code. On success the customer's email becomes verified and every live
   * challenge is consumed - so a code can never be replayed.
   */
  async verify(tenantId: string, customerId: string, code: string): Promise<VerifyOutcome> {
    const now = new Date();
    const challenge = await this.prisma.db.emailChallenge.findFirst({
      where: { tenantId, customerId, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!challenge) return 'no_challenge';
    if (challenge.expiresAt.getTime() < now.getTime()) {
      await this.consume(challenge.id);
      return 'expired';
    }
    if (challenge.attempts >= this.config.otpMaxAttempts) {
      await this.consume(challenge.id);
      return 'too_many_attempts';
    }

    if (!matchesCode(challenge.codeHash, code)) {
      const updated = await this.prisma.db.emailChallenge.update({
        where: { id: challenge.id },
        data: { attempts: { increment: 1 } },
        select: { attempts: true },
      });
      if (updated.attempts >= this.config.otpMaxAttempts) {
        await this.consume(challenge.id);
        return 'too_many_attempts';
      }
      return 'wrong_code';
    }

    await this.prisma.db.$transaction(async (tx) => {
      await tx.emailChallenge.update({ where: { id: challenge.id }, data: { consumedAt: now } });
      await tx.customer.update({
        where: { id: customerId },
        data: { email: challenge.email, emailVerifiedAt: now },
      });
    });
    this.logger.log(`Customer ${customerId} verified email ${challenge.email}`);
    return 'verified';
  }

  /** Remaining lifetime of the open challenge, for messaging ("expires in 10 minutes"). */
  async openChallenge(tenantId: string, customerId: string) {
    return this.prisma.db.emailChallenge.findFirst({
      where: { tenantId, customerId, consumedAt: null, expiresAt: { gt: new Date() } },
      orderBy: { createdAt: 'desc' },
      select: { id: true, email: true, expiresAt: true, attempts: true },
    });
  }

  private async consume(id: string): Promise<void> {
    await this.prisma.db.emailChallenge.update({ where: { id }, data: { consumedAt: new Date() } });
  }
}

