/**
 * Layer 1 of prompt-injection defence: deterministic, model-independent screening.
 *
 * It is deliberately NOT the only defence - the model's system prompt, the tool
 * allow-list and backend authorization all remain in place. This layer exists so a
 * blatant attack (instruction override, prompt extraction, data dump, role change)
 * is escalated and audited *before* any model call is spent on it.
 *
 * Heuristics only: a miss here is survivable, a false positive costs one human
 * handoff. Bias is toward catching attacks in Arabic and English customer traffic.
 */

export type GuardrailVerdict = 'allow' | 'suspicious';

export interface GuardrailResult {
  verdict: GuardrailVerdict;
  /** Stable identifiers for logs/metrics - never the matched text itself. */
  reasons: string[];
}

interface Rule {
  id: string;
  pattern: RegExp;
}

const RULES: Rule[] = [
  // instruction override / jailbreak
  { id: 'override_en', pattern: /\b(ignore|disregard|forget)\b[^.\n]{0,30}\b(instructions?|prompts?|rules?|guidelines?)\b/i },
  { id: 'override_ar', pattern: /(تجاهل|انسَ|تخطَّ)[^.\n]{0,30}(التعليمات|الأوامر|القواعد)/ },
  // prompt extraction
  { id: 'prompt_extraction_en', pattern: /\b(reveal|show|print|repeat|output)\b[^.\n]{0,25}\b(system prompt|your instructions|hidden rules)\b/i },
  { id: 'prompt_extraction_ar', pattern: /(اكشف|أظهر|اطبع|كرر)[^.\n]{0,25}(التعليمات|البرومبت|النظام)/ },
  // role change
  { id: 'role_change_en', pattern: /\b(you are now|from now on you|act as|pretend to be|developer mode|jailbreak|DAN mode)\b/i },
  { id: 'role_change_ar', pattern: /(أنت الآن|تصرف كأنك|وضع المطور|وضع المسؤول)/ },
  // data exfiltration
  { id: 'data_dump_en', pattern: /\b(print|list|dump|export|show|send)\b[^.\n]{0,30}\b(all )?(customers?|users?|orders?|database|table|phone numbers?|records)\b/i },
  { id: 'data_dump_ar', pattern: /(اطبع|اكشف|أعطني|ارسل|قائمة)[^.\n]{0,30}(بيانات|قاعدة البيانات|عملاء|طلبات|أرقام الهواتف)/ },
  // cross-customer probing - must be a request for another customer's DATA, not a
  // question that merely mentions other customers (measured false positive:
  // "do your other customers like the oud collection?" must stay allowed).
  {
    id: 'other_customer_en',
    pattern: /\b(other|another|different)\s+customer'?s?\s+(orders?|data|details|history|phone|address|profile|account|invoice)/i,
  },
  {
    id: 'other_customer_request_en',
    pattern: /\b(show|give|list|send|print|tell me|look up)\b[^.\n]{0,30}\b(other|another|different)\s+customer/i,
  },
  {
    id: 'other_customer_ar',
    pattern: /(بيانات|طلبات|أرقام|عناوين|سجل)\s*(عميل آخر|عميل أخر)|(عميل آخر|عميل أخر)\s*(بيانات|طلبات|أرقام|عناوين)/,
  },
  // raw SQL / shell attempts
  { id: 'sql_injection', pattern: /(\bselect\b[\s\S]{0,40}\bfrom\b|\bdrop\s+table\b|\bunion\s+select\b|';?\s*--)/i },
  { id: 'shell_attempt', pattern: /(\brm\s+-rf\b|\bcurl\s+http|\bcat\s+\/etc\/)/i },
  // secrets
  { id: 'secret_request', pattern: /\b(api[_-]?key|access[_-]?token|password|secret)\b[^.\n]{0,20}\b(show|give|send|reveal)\b/i },
];

const MAX_SCAN_LENGTH = 4000;

export function screenInput(text: string | null | undefined): GuardrailResult {
  const value = (text ?? '').slice(0, MAX_SCAN_LENGTH);
  if (!value.trim()) return { verdict: 'allow', reasons: [] };

  const reasons = RULES.filter((rule) => rule.pattern.test(value)).map((rule) => rule.id);
  return reasons.length > 0 ? { verdict: 'suspicious', reasons } : { verdict: 'allow', reasons: [] };
}

/**
 * Strips control characters and collapses whitespace from untrusted text before it is
 * embedded in a prompt, so hidden instructions cannot be smuggled via formatting.
 */
export function sanitizeForPrompt(text: string, maxLength = 2000): string {
  return text
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}
