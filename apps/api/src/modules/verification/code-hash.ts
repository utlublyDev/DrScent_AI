import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';

/**
 * One-time-code primitives shared by every verification path (email OTP, phone OTP).
 *
 * A code is never stored: `salt:sha256(salt:code)` goes in the database, the plaintext only
 * ever travels to the customer. Comparison is constant-time, so an attacker cannot learn a
 * correct digit from response timing. One implementation means the two challenges can never
 * drift apart in strength.
 */
export interface IssuedCode {
  code: string;
  codeHash: string;
}

export function issueCode(): IssuedCode {
  const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
  const salt = randomBytes(16).toString('hex');
  return { code, codeHash: `${salt}:${hashCode(salt, code)}` };
}

/** True when `code` matches the stored `salt:hash` pair. Missing/malformed input is a miss. */
export function matchesCode(codeHash: string, code: string): boolean {
  const [salt, expected] = (codeHash ?? '').split(':');
  if (!salt || !expected) return false;
  return constantTimeEqual(hashCode(salt, code), expected);
}

function hashCode(salt: string, code: string): string {
  return createHash('sha256').update(`${salt}:${code}`).digest('hex');
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
