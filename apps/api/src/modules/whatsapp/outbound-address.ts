/**
 * Outbound addressing rules for WhatsApp (WAHA compliance, rule 2).
 *
 * "Reply to the exact `from` identifier received, including `@lid` addresses - do not
 * resolve/lookup phone numbers to reply." WAHA's own docs say the same: a direct message
 * usually arrives from `...@lid` and the reply goes to the same `from`.
 *
 * A `@lid` is NOT a phone number. Stripping the suffix and re-sending it as `@c.us`
 * addressed a non-existent number, so WAHA accepted the send (201) and it never reached
 * the customer. Where a conversation was started from a phone identity, that phone is kept
 * only as a fallback: WAHA has been measured answering 500 "No LID for user" when a LID
 * cannot be routed, and the reply must still get out.
 */

export interface OutboundAddress {
  /** Tried first: the exact `from` the customer wrote from (may be `@lid`). */
  chatId: string;
  /** Used only when WAHA refuses the primary address with "No LID for user". */
  fallbackChatId: string | null;
}

const PHONE_DIGITS = /^[1-9]\d{7,14}$/;

/**
 * Accepts "+9715...", "9715...", "9715...@c.us" and "12345...@lid" and returns the WAHA
 * chat id. The `@lid` suffix is preserved - it is a routing address, not a phone number.
 */
export function normalizeChatId(input: string): string | null {
  const raw = (input ?? '').trim().toLowerCase();
  if (!raw) return null;
  if (/@lid$/.test(raw)) {
    const digits = raw.replace(/@lid$/, '').replace(/[^0-9]/g, '');
    return digits.length >= 8 && digits.length <= 15 ? `${digits}@lid` : null;
  }
  if (/@(c\.us|s\.whatsapp\.net)$/.test(raw)) {
    const digits = raw.replace(/@(c\.us|s\.whatsapp\.net)$/, '').replace(/[^0-9]/g, '');
    return digits.length >= 8 && digits.length <= 15 ? `${digits}@c.us` : null;
  }
  const digits = raw.replace(/[^0-9]/g, '');
  return digits.length >= 8 && digits.length <= 15 ? `${digits}@c.us` : null;
}

/**
 * Decides where a reply to this customer is addressed.
 *
 * Order of preference:
 *   1. `waIdentity` - the exact chat id seen on the customer's last inbound message.
 *   2. `identityKey` when it is a phone number (legacy rows / no inbound address stored).
 *   3. `identityKey` when it is `lid:<digits>` (a LID customer with no stored chat id yet).
 */
export function resolveOutboundAddress(customer: {
  identityKey: string | null;
  waIdentity: string | null;
}): OutboundAddress | null {
  const identityKey = customer.identityKey ?? '';
  const exactFrom = normalizeChatId(customer.waIdentity ?? '');
  const phone = PHONE_DIGITS.test(identityKey) ? `${identityKey}@c.us` : null;

  if (exactFrom) {
    return { chatId: exactFrom, fallbackChatId: phone && phone !== exactFrom ? phone : null };
  }
  if (phone) return { chatId: phone, fallbackChatId: null };

  // "lid:<digits>" is a privacy id stored as an identity key - never a phone number.
  const lidKey = /^lid:(\d{8,15})$/.exec(identityKey);
  if (lidKey) return { chatId: `${lidKey[1]}@lid`, fallbackChatId: null };

  return null;
}

/** WAHA's measured refusal when a bare `@lid` target has no known LID mapping. */
export function isNoLidUserError(err: unknown): boolean {
  const message = err instanceof Error ? err.message : String(err ?? '');
  return /no\s+lid\s+for\s+user/i.test(message);
}
