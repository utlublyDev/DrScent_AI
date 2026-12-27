import { DEFAULT_COUNTRY_CODE } from './constants';

export interface NormalizedPhone {
  /** E.164 form, e.g. +971525735310 */
  e164: string;
  /** digits only, no plus sign, e.g. 971525735310 */
  digits: string;
  /** WhatsApp chat id for this number under the given country code */
  chatId: string;
}

/**
 * Normalize a phone number that arrived from an untrusted source (WhatsApp
 * webhook, admin form, CSV import) into E.164.
 *
 * Returns null when the value cannot be trusted, which callers MUST treat as
 * "identity unverified" (=> human handoff), never as "no customer".
 *
 * Handles: "+971 52 573 5310", "00971525735310", "0525735310", "971525735310",
 * "971525735310@c.us", "(052) 573-5310".
 *
 * Deliberately rejects WhatsApp privacy identifiers ("...@lid") - those do not
 * contain a dialable number and must not be used to look up a customer.
 */
export function normalizePhone(
  raw: string | null | undefined,
  defaultCountryCode: string = DEFAULT_COUNTRY_CODE,
): NormalizedPhone | null {
  if (!raw) return null;
  let value = String(raw).trim().toLowerCase();

  // WhatsApp privacy id - not resolvable to a phone number.
  if (value.endsWith('@lid')) return null;

  // Strip WhatsApp chat suffix (@c.us / @s.whatsapp.net / @g.us).
  value = value.replace(/@(c\.us|s\.whatsapp\.net|g\.us|broadcast)$/, '');

  // Keep digits only.
  let digits = value.replace(/[^0-9]/g, '');
  if (!digits) return null;

  // 00 international prefix.
  if (digits.startsWith('00')) digits = digits.slice(2);

  const cc = defaultCountryCode.replace(/[^0-9]/g, '');
  if (!cc) return null;

  // National form with trunk zero: 0XXXXXXXXX -> cc + rest
  if (digits.startsWith('0') && !digits.startsWith(cc)) {
    digits = cc + digits.replace(/^0+/, '');
  } else if (!digits.startsWith(cc)) {
    // Bare national number (e.g. 525735310) - prefix the default country code.
    if (digits.length <= 10) {
      digits = cc + digits;
    }
  }

  // E.164 sanity: 8..15 digits total (country code included).
  if (digits.length < 8 || digits.length > 15) return null;
  if (digits.startsWith('0')) return null;

  return { digits, e164: `+${digits}`, chatId: `${digits}@c.us` };
}

/** True when the value looks like a WhatsApp privacy id (unverifiable sender). */
export function isPrivacyIdentifier(raw: string | null | undefined): boolean {
  return !!raw && String(raw).trim().toLowerCase().endsWith('@lid');
}
