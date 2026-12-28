/**
 * Opt-out detection (compliance rule 7).
 *
 * "STOP/opt-out honored immediately, recorded, never messaged again." The check is
 * deliberately narrow: only an explicit opt-out command counts, so a customer asking
 * "how do I stop the diffuser leaking?" is NOT unsubscribed. Matching is done on a
 * normalized form of the whole message (case, Arabic diacritics/alef variants, emoji
 * and punctuation removed).
 */

const OPT_OUT_PHRASES = new Set([
  'stop',
  'unsubscribe',
  'opt out',
  'optout',
  'cancel',
  'ايقاف',
  'اوقف',
  'الغاء',
  'الغي',
  'الغاء الاشتراك',
  'ايقاف الاشتراك',
  'ايقاف الرسائل',
  'الغاء الرسائل',
  'لا تراسلني',
  'لا ترسل لي',
]);

/** First token must be one of these ... */
const STOP_TOKENS = new Set(['stop', 'unsubscribe', 'ايقاف', 'اوقف', 'الغاء', 'الغي', 'الغى']);

/** ... and the message must end on one of these, or it is just a sentence with "stop". */
const TOPIC_TOKENS = new Set([
  'messages',
  'message',
  'messaging',
  'me',
  'الرسائل',
  'رسائل',
  'اشتراك',
  'الاشتراك',
  'التسويق',
  'تسويق',
  'العروض',
  'عروض',
]);

/** Lowercase, strip diacritics/tatweel, unify Arabic alef/ya/ta-marbuta, drop punctuation. */
export function normalizeKeyword(text: string | null | undefined): string {
  return (text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isOptOutMessage(text: string | null | undefined): boolean {
  const normalized = normalizeKeyword(text);
  if (!normalized) return false;
  if (OPT_OUT_PHRASES.has(normalized)) return true;

  const tokens = normalized.split(' ');
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (tokens.length > 6 || !first || !last) return false;
  return STOP_TOKENS.has(first) && TOPIC_TOKENS.has(last);
}
