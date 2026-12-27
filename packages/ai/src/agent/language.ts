/**
 * Reply-language discipline.
 *
 * A reply must be written entirely in the language the customer just used - including
 * product names, statuses, delivery terms and currency. The model is told that in the
 * prompt, and this module gives the rest of the graph a deterministic way to (a) normalise
 * the language the classifier returned and (b) find words that leaked in from another
 * language so the turn can be repaired instead of delivered mixed.
 */

const ARABIC_SCRIPT_LANGUAGES = new Set(['ar', 'fa', 'ur', 'ps', 'sd', 'ug', 'ku', 'ckb', 'bal']);

/** Languages whose everyday script is unmistakably non-Latin, so a wrong-script reply is a bug. */
const LANGUAGE_SCRIPT: Record<string, ScriptFamily> = {
  ar: 'arabic',
  fa: 'arabic',
  ur: 'arabic',
  ps: 'arabic',
  sd: 'arabic',
  ug: 'arabic',
  ku: 'arabic',
  ckb: 'arabic',
  ru: 'cyrillic',
  uk: 'cyrillic',
  be: 'cyrillic',
  bg: 'cyrillic',
  kk: 'cyrillic',
  ky: 'cyrillic',
  mk: 'cyrillic',
  mn: 'cyrillic',
  sr: 'cyrillic',
  tg: 'cyrillic',
  hi: 'devanagari',
  mr: 'devanagari',
  ne: 'devanagari',
  sa: 'devanagari',
  he: 'hebrew',
  yi: 'hebrew',
  el: 'greek',
  zh: 'han',
  ja: 'kana',
  ko: 'hangul',
  th: 'thai',
};

export type ScriptFamily =
  | 'arabic'
  | 'latin'
  | 'cyrillic'
  | 'devanagari'
  | 'hebrew'
  | 'greek'
  | 'han'
  | 'kana'
  | 'hangul'
  | 'thai'
  | 'none';

const SCRIPT_RANGES: Array<{ family: ScriptFamily; re: RegExp }> = [
  { family: 'arabic', re: /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/ },
  { family: 'latin', re: /[A-Za-z\u00C0-\u024F\u1E00-\u1EFF]/ },
  { family: 'cyrillic', re: /[\u0400-\u04FF]/ },
  { family: 'devanagari', re: /[\u0900-\u097F]/ },
  { family: 'hebrew', re: /[\u0590-\u05FF]/ },
  { family: 'greek', re: /[\u0370-\u03FF]/ },
  { family: 'kana', re: /[\u3040-\u30FF]/ },
  { family: 'hangul', re: /[\uAC00-\uD7AF\u1100-\u11FF]/ },
  { family: 'han', re: /[\u4E00-\u9FFF]/ },
  { family: 'thai', re: /[\u0E00-\u0E7F]/ },
];

/** Dominant script of a piece of text ('none' when there are no letters at all). */
export function scriptFamily(text: string): ScriptFamily {
  let best: ScriptFamily = 'none';
  let bestCount = 0;
  for (const { family, re } of SCRIPT_RANGES) {
    const matches = text.match(new RegExp(re.source, 'g'));
    const count = matches?.length ?? 0;
    if (count > bestCount) {
      best = family;
      bestCount = count;
    }
  }
  return best;
}

/** ISO 639-1 code of the customer's text from its script - a fallback, never the first word. */
export function detectLanguageFromText(text: string): string | null {
  switch (scriptFamily(text)) {
    case 'arabic':
      return 'ar';
    case 'cyrillic':
      return 'ru';
    case 'devanagari':
      return 'hi';
    case 'hebrew':
      return 'he';
    case 'greek':
      return 'el';
    case 'han':
      return 'zh';
    case 'kana':
      return 'ja';
    case 'hangul':
      return 'ko';
    case 'thai':
      return 'th';
    case 'latin':
      return 'en';
    default:
      return null;
  }
}

const LANGUAGE_NAMES: Record<string, string> = {
  arabic: 'ar',
  english: 'en',
  russian: 'ru',
  french: 'fr',
  spanish: 'es',
  german: 'de',
  italian: 'it',
  portuguese: 'pt',
  dutch: 'nl',
  turkish: 'tr',
  hindi: 'hi',
  urdu: 'ur',
  farsi: 'fa',
  persian: 'fa',
  chinese: 'zh',
  mandarin: 'zh',
  japanese: 'ja',
  korean: 'ko',
  tagalog: 'tl',
  filipino: 'tl',
  malayalam: 'ml',
  tamil: 'ta',
  bengali: 'bn',
  indonesian: 'id',
  malay: 'ms',
  hebrew: 'he',
  greek: 'el',
  thai: 'th',
  polish: 'pl',
  romanian: 'ro',
  swedish: 'sv',
  norwegian: 'no',
  danish: 'da',
  finnish: 'fi',
  czech: 'cs',
  ukrainian: 'uk',
};

/** Base code of a language tag: 'ar-EG' -> 'ar'. */
export function baseLanguage(language: string | null | undefined): string {
  return String(language ?? '').trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

/** True for languages written in Arabic script (Arabic, Urdu, Farsi...). */
export function isArabicScriptLanguage(language: string | null | undefined): boolean {
  const base = baseLanguage(language);
  return ARABIC_SCRIPT_LANGUAGES.has(base) || LANGUAGE_SCRIPT[base] === 'arabic';
}

/** The script a reply in this language must be written in, or null when it is Latin/unknown. */
export function scriptForLanguage(language: string | null | undefined): ScriptFamily | null {
  const base = baseLanguage(language);
  if (base === 'en') return 'latin';
  const script = LANGUAGE_SCRIPT[base];
  return script && script !== 'latin' ? script : null;
}

/**
 * Turns whatever the classifier said ("Arabic", "ar-SA", "ru") into a validated ISO code.
 * Anything unusable falls back to the script of the customer's message, then to the
 * conversation's stored language.
 */
export function normalizeLanguageCode(
  raw: unknown,
  fallback?: string | null,
  message?: string | null,
): string {
  const cleaned = String(raw ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
  const mapped = LANGUAGE_NAMES[cleaned] ?? cleaned;
  if (/^[a-z]{2,3}(-[a-z0-9]{2,8})*$/.test(mapped)) {
    const base = baseLanguage(mapped);
    const display = languageName(base);
    if (display.toLowerCase() !== base) return mapped;
  }
  return (
    (message ? detectLanguageFromText(message) : null) ??
    (fallback ? normalizeLanguageCode(fallback) : null) ??
    'en'
  );
}

const displayNames = new Intl.DisplayNames(['en'], { type: 'language', fallback: 'code' });

/** English display name used in the prompt: 'ar' -> 'Arabic', 'ru' -> 'Russian'. */
export function languageName(language: string | null | undefined): string {
  const code = String(language ?? '').trim();
  if (!code) return 'English';
  try {
    const name = displayNames.of(code);
    return name ? name.charAt(0).toUpperCase() + name.slice(1) : code;
  } catch {
    return code;
  }
}

/** Removes URLs, e-mail addresses and mentions that are legitimately Latin in any language. */
function stripNonLanguageTokens(text: string): string {
  return text
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/www\.\S+/gi, ' ')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, ' ')
    .replace(/\[[^\]]*\]\([^)]*\)/g, ' ');
}

/**
 * Words in `text` that do not belong to `language`.
 *
 * Only checks what is provable from script: an Arabic-script language must not contain
 * Latin words and must contain Arabic script; any other language must not contain Arabic
 * script; a language with its own distinctive script (Cyrillic, Devanagari, Han...) must
 * contain it and no Latin words. Latin-script languages (en, fr, es...) cannot be separated
 * by script alone - the prompt rule covers those.
 */
export function findLanguageViolations(text: string, language: string | null | undefined): string[] {
  if (!text || !language) return [];
  const cleaned = stripNonLanguageTokens(text);
  const script = scriptForLanguage(language);
  const base = baseLanguage(language);
  const violations: string[] = [];

  if (script === 'arabic') {
    const latin = cleaned.match(/\b[A-Za-z][A-Za-z'’-]{1,}\b/g) ?? [];
    for (const word of latin) violations.push(word);
    if (!/[\u0600-\u06FF]/.test(cleaned)) violations.push('(no Arabic script)');
    return unique(violations).slice(0, 12);
  }

  // Any non-Arabic reply must not carry Arabic script at all.
  if (base !== 'ar' && /[\u0600-\u06FF]/.test(cleaned)) {
    for (const word of cleaned.match(/[\u0600-\u06FF]+/g) ?? []) violations.push(word);
  }

  if (script && script !== 'latin') {
    const range = SCRIPT_RANGES.find((r) => r.family === script);
    if (range && !new RegExp(range.re.source).test(cleaned)) violations.push(`(no ${script} script)`);
    for (const word of cleaned.match(/\b[A-Za-z][A-Za-z'’-]{1,}\b/g) ?? []) violations.push(word);
  }

  return unique(violations).slice(0, 12);
}

function unique(items: string[]): string[] {
  return [...new Set(items)];
}
