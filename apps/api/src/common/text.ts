/** Text hygiene for anything the AI sends to a customer. */

/**
 * Emoji code points. Kept as one regex so every outbound path (WhatsApp text, TTS input,
 * stored message body) strips exactly the same set.
 */
const EMOJI = /[\u{1F000}-\u{1FAFF}\u{2190}-\u{21FF}\u{2300}-\u{23FF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{FE00}-\u{FE0F}\u{1F1E6}-\u{1F1FF}\u{200D}]/gu;

/**
 * Removes emojis and the whitespace they leave behind.
 *
 * Two reasons this is code and not a prompt instruction: a model will occasionally ignore
 * prompt rules, and the voice engine reads an emoji out loud ("flower", "thumbs up").
 */
export function stripEmoji(input: string): string {
  return input
    .replace(EMOJI, '')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+([،,.!?؛:])/g, '$1')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
}
