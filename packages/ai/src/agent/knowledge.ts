import type { KnowledgeCitation, KnowledgeConflict, PolicyFact } from './tools';

/**
 * Source priority is a hard rule (Phase 16):
 *
 *   Medusa live data (price / stock / variants / promotions / orders / shipping fee)
 *     > approved policy config (delivery / returns / warranty / COD)
 *     > catalog PDF (specs)
 *     > website copy (descriptions / FAQ)
 *
 * When a retrieved website chunk contradicts the approved policy, the policy value wins and
 * the conflict is journalled with BOTH values, so a wrong sentence on the site can never
 * become the agent's answer and the owner can see which page needs fixing.
 */
export function detectPolicyConflicts(
  chunks: KnowledgeCitation[],
  policy: PolicyFact | null | undefined,
): KnowledgeConflict[] {
  if (!policy) return [];
  const out: KnowledgeConflict[] = [];
  const push = (field: string, policyValue: string | number, copyValue: string | number, chunk: KnowledgeCitation) =>
    out.push({
      field,
      policy: String(policyValue),
      copy: String(copyValue),
      chunkId: chunk.id,
      source: chunk.url || (chunk.page ? `catalog_pdf:page ${chunk.page}` : chunk.source),
    });

  for (const chunk of chunks) {
    const t = chunk.text;

    // free-delivery threshold
    const free = policy.freeOver?.amount;
    if (free != null) {
      for (const m of t.matchAll(/free delivery[^.\n]{0,40}?(?:above|over)\s*(?:aed|sar|qar|kwd|bhd|omr)?\s*([0-9]{2,4})/gi)) {
        const v = Number(m[1]);
        if (v && v !== free) push('free_over', free, v, chunk);
      }
    }

    // in-city promise (hours)
    if (policy.inCityEtaHours != null) {
      for (const m of t.matchAll(/(?:within|in)\s*([0-9]{1,3})\s*(?:hrs?|hours?)\b([^.\n]{0,60})/gi)) {
        const v = Number(m[1]);
        const tail = `${m[0]}`.toLowerCase();
        const inCityContext = /(inside the city|within city|in city)/i.test(tail) || /(inside the city|within city)/i.test(t.slice(Math.max(0, (m.index ?? 0) - 80), m.index ?? 0));
        if (v && v !== policy.inCityEtaHours && inCityContext) push('in_city_hours', policy.inCityEtaHours, v, chunk);
      }
    }

    // warranty length
    if (policy.warrantyMonths != null) {
      const years = policy.warrantyMonths / 12;
      for (const m of t.matchAll(/([0-9]{1,2})\s*[- ]\s*year\s*warranty/gi)) {
        const v = Number(m[1]);
        if (v !== years) push('warranty_years', years, v, chunk);
      }
    }
  }

  const seen = new Set<string>();
  return out.filter((c) => {
    const k = `${c.field}|${c.copy}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/**
 * English words that steer an Arabic knowledge query at the English corpus when the Arabic
 * chunks are below threshold (the catalogue names are English; the rest is translated here,
 * deterministically, never by a model).
 */
const AR_EN_HINTS: Array<[RegExp, string]> = [
  [/(ضمان|كفالة|كفاله)/, 'warranty guarantee'],
  [/(تغطيه|تغطية|مساحه|المساحه|كم\s+متر|متر\s+مربع|يغطي|تغطي|يغطى|تغطى|غطي)/, 'coverage square meter'],
  [/(سعه|السعه|كم\s+مل|كم\s+لتر|حجم)/, 'capacity ml'],
  [/(صيانه|الصيانه)/, 'maintenance'],
  [/(تنظيف|التنظيف|غسيل|انظف|أنظف|نظف|نظافه|نظافة)/, 'cleaning how to use'],
  [/(مكونات|المكونات)/, 'ingredients notes'],
  [/(الفرق|مقارنه|مقارنة|افضل\s+من)/, 'difference comparison'],
  [/(بطاريه|بطارية|شحن)/, 'battery charging'],
  [/(ابعاد|الابعاد|قياس|حجم\s+الجهاز)/, 'dimensions'],
  [/(وزن|الوزن)/, 'weight'],
  [/(خامه|الخامه|مواد)/, 'material'],
  [/(ضجيج|صوت|ديسيبل)/, 'noise level'],
  [/(استخدام|الاستخدام|طريقه|طريقة|تركيب|التركيب|تعبئه|تعبئة|ريفل|اعبي|أعبي|أعبّي|نعبي|اشغل|تشغيل)/, 'how to use install refill'],
  [/(عمر|تدوم|كم\s+يوم|كم\s+ساعه|كم\s+ساعة)/, 'how long does it last'],
  // Electrical spec in Arabic ("تشاشتغل على كهربا؟", "كم فولت؟")
  [/(فولت|الفولت|كهربا|كهرباء|واط|الواط|شاحن|الشاحن|تشاحن|يشحن|220|110)/, 'voltage power plug watt'],
];

export function englishHintsForArabic(query: string): string {
  const hits: string[] = [];
  for (const [re, en] of AR_EN_HINTS) {
    if (re.test(query)) hits.push(en);
  }
  return hits.join(' ');
}
