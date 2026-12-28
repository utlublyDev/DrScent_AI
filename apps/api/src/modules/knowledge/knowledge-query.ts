/**
 * Query normalisation for the knowledge layer (Phase 16B).
 *
 * WhatsApp shoppers type short and misspelled spec words ("dr big covrage", "warrenty?",
 * "refil") - far more than the website widget's copy-pasted questions. The embedding model
 * tolerates some of it, but the lexical evidence gate and the unknown-entity gate compare
 * tokens literally, so one typo made a real answer look like an invented product.
 *
 * Deterministic, no model, no I/O: a small table of the spec words people misspell.
 */

const TYPO_FIXES: Array<[RegExp, string]> = [
  [/\b(cov+rage|coverge|cverage|covreage|covarge|covrage)\b/gi, 'coverage'],
  [/\b(warrenty|warrnty|waranty|gurrantee|garantee|guarantie)\b/gi, 'warranty'],
  [/\b(capaciy|capcity|capacty|capasity)\b/gi, 'capacity'],
  [/\b(dimention|dimentions|dimetions|dimenions)\b/gi, 'dimensions'],
  [/\b(refil|refile|refiil)\b/gi, 'refill'],
  [/\b(battry|batery|batterry|battrey)\b/gi, 'battery'],
  [/\b(voltge|voltagee|voltag)\b/gi, 'voltage'],
  [/\b(matenance|maintenence|maintainance|maintanance)\b/gi, 'maintenance'],
  [/\b(ingridients|ingredents|ingredians)\b/gi, 'ingredients'],
  [/\b(sqare|sqaure|sqauare)\b/gi, 'square'],
  [/\b(diffser|difuser|diffusser|defuser)\b/gi, 'diffuser'],
  [/\b(noize|noice)\b/gi, 'noise'],
  [/\b(weght|wieght)\b/gi, 'weight'],
  [/\b(matrial|materal|materail)\b/gi, 'material'],
  [/\b(fragrence|fragance|fragranse)\b/gi, 'fragrance'],
];

/** Fixes the common spec-word misspellings; everything else passes through untouched. */
export function correctQueryTypos(query: string): string {
  let out = query ?? '';
  for (const [re, fix] of TYPO_FIXES) out = out.replace(re, fix);
  return out;
}

const ARABIC_SCRIPT = /[\u0600-\u06FF]/;

/**
 * Tokens the unknown-entity gate may check against a corpus in `locale`.
 *
 * An English corpus cannot contain Arabic words, so when an Arabic question falls back to
 * the English chunks the Arabic tokens must NOT be read as "an entity that appears nowhere"
 * - that gate was discarding every fallback query.
 */
export function entityTokensForLocale(tokens: string[], locale: 'ar' | 'en'): string[] {
  if (locale === 'en') return tokens.filter((t) => !ARABIC_SCRIPT.test(t));
  return tokens;
}

/** Latin tokens only - used to build the English fallback query without Arabic noise. */
export function latinTokens(query: string): string[] {
  return (query ?? '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length >= 2 && !ARABIC_SCRIPT.test(t) && /[a-z0-9]/i.test(t));
}
