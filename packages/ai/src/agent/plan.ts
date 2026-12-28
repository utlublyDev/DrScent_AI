/**
 * Deterministic turn planner (Phase 14, Fix B).
 *
 * Why this exists: the classifier used to be a gatekeeper. Any `requiresHuman`, any
 * confidence below 0.55, any intent without a tool behind it, and the graph escalated to a
 * human before a single lookup ran. Measured live 2026-12-27: "What diffuser do you recommend
 * for a living room?" - a plain shopping question - answered with the canned hand-off and
 * flipped the thread to WAITING_FOR_HUMAN. 13 of 20 realistic questions escalated, and only
 * one of them (an explicit request for a person) should have.
 *
 * The rule now, per the approved policy:
 *   1. Answer-first intents route to their tool by PATTERN, not by model opinion.
 *   2. Escalation happens only on: explicit human request, complaint / refund / payment
 *      dispute / anger, a suspicious message, a broken tool, or the same need failing twice.
 *   3. A model that is unsure produces a clarifying question, never a hand-off.
 *
 * Everything here is pure regex + normalisation: no model, no I/O, unit-testable, and the
 * rule that fired is returned as `reason` so the decision journal says why.
 */

import type { AgentMessage, AgentRequest, Intent } from './agent-state';

export type PlanAction =
  | 'product'
  | 'order'
  | 'best_sellers'
  | 'offers'
  | 'policy'
  | 'knowledge'
  | 'answer'
  | 'escalate';

export type PolicyTopic = 'delivery' | 'payment' | 'returns';

export interface TurnPlan {
  action: PlanAction;
  intent: Intent;
  /** The rule that decided this turn - journalled as `plan.reason`. */
  reason: string;
  /** English catalogue words for a product lookup (the store titles are English). */
  searchQuery?: string;
  /**
   * Phase 16: a knowledge lookup runs for this turn (coverage/capacity/how-to/warranty/
   * maintenance/ingredients/comparison). On a combined question (price/stock + specs) the
   * action stays `product` and BOTH tools run; `knowledgeQuery` carries the question for
   * `knowledge_search`.
   */
  knowledgeQuery?: string;
  policyTopic?: PolicyTopic;
  /** Market named in the message ("to Dubai", "الرياض") - scopes delivery/payment answers. */
  market?: string;
  /** Only set when `action` is `escalate`; mirrors the AuditLog escalation reason. */
  escalateReason?: string;
}

/** Diacritics, alef variants, ta-marbuta and Arabic-Indic digits folded to one form. */
export function normalizeArabic(text: string): string {
  return text
    .replace(/[\u064B-\u0652\u0670\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622]/g, '\u0627')
    .replace(/\u0649/g, '\u064A')
    .replace(/\u0629/g, '\u0647')
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .toLowerCase();
}

function norm(text: string): string {
  return normalizeArabic(text).replace(/\s+/g, ' ').trim();
}

/**
 * Arabic product nouns -> the English words the catalogue actually uses.
 * Order matters: two-word phrases first, so "جهاز تعطير" never degrades to "تعطير".
 */
const AR_PRODUCT_TERMS: Array<[RegExp, string]> = [
  [/(جهاز|اجهزه|أجهزة)\s*(تعطير|تعطيري|بخاخ)/, 'diffuser'],
  [/(ديفيوزر|دفيوزر|ديفوزر)/, 'diffuser'],
  [/(بخاخ|سبراي|سبريه|معطر)\s*(اقمشه|أقمشة|قماش)/, 'fabric spray'],
  [/(بخاخ|سبراي|معطر)/, 'fabric spray'],
  [/(زيت|زيوت)\s*(عطري|عطرية|عطر)/, 'aroma oil'],
  [/(زيت|زيوت)/, 'aroma oil'],
  [/(عود|عودي)/, 'oudy'],
  [/(عطر|عطور)(?!ي)/, 'perfume'],
  [/(شمعه|شموع)/, 'candle'],
  [/(هديه|هدايا)/, 'gift set'],
  [/(بخور|معمول)/, 'bakhoor'],
  [/(معطر جو|معطر غرف)/, 'air freshener'],
  [/(صابون|صابون سائل)/, 'soap'],
];

const EN_PRODUCT_HINTS =
  /\b(diffuser|diffusers|spray|sprays|oil|oils|perfume|perfumes|candle|candles|gift|gifts|oud|bakhoor|incense|air freshener|soap|fabric|aroma|scent|scented|device|devices|machine|machines)\b/;

const AR_PRODUCT_HINTS =
  /(جهاز|تعطير|بخاخ|زيت|عطر|شمعه|هديه|بخور|صابون|معطر|عود|اقمشه|عطور|شموع|هدايا|زيوت)/;

/** Words that carry no product meaning for a catalogue query. */
const QUERY_STOPWORDS = new Set([
  'the', 'a', 'an', 'do', 'does', 'you', 'have', 'has', 'got', 'is', 'are', 'was', 'be',
  'how', 'much', 'many', 'price', 'prices', 'cost', 'costs', 'i', 'we', 'me', 'my', 'your',
  'want', 'need', 'looking', 'look', 'for', 'in', 'on', 'of', 'to', 'with', 'and', 'or',
  'can', 'could', 'would', 'please', 'hi', 'hello', 'hey', 'there', 'any', 'some', 'show',
  'tell', 'recommend', 'suggest', 'best', 'good', 'which', 'what', 'whats', 'that', 'this',
  'you', 'about', 'one', 'ones', 'it', 'its', 'at', 'by', 'from', 'more', 'most', 'very',
  'living', 'room', 'bedroom', 'house', 'home', 'office', 'car', 'small', 'big', 'large',
  // Places a shopper names ("for my gym") are not catalogue words; nor are generic
  // "products / collection" words in a discovery question ("what products you have").
  'gym', 'kitchen', 'bathroom', 'shop', 'store', 'hotel', 'restaurant', 'spa', 'salon',
  'product', 'products', 'collection', 'collections', 'item', 'items', 'range', 'ranges',
  'catalogue', 'catalog', 'thing', 'things', 'stuff', 'sell', 'selling', 'sells', 'offer', 'offers',
  // Phase 16: spec/knowledge words never belong in a Medusa catalogue query.
  'warranty', 'guarantee', 'coverage', 'cover', 'covers', 'covering', 'square', 'meter',
  'meters', 'metre', 'metres', 'capacity', 'battery', 'noise', 'decibel', 'decibels',
  'dimensions', 'dimension', 'weight', 'material', 'ingredients', 'notes', 'difference',
  'compare', 'comparison', 'versus', 'vs', 'last', 'lasts', 'often', 'refill', 'refills',
  'cleaning', 'maintenance', 'install', 'use', 'using', 'charge', 'charging', 'specs',
  'specifications', 'long', 'many', 'does', 'much',
]);

/** Singular forms; the Medusa `q` search is literal and "diffusers" matches nothing. */
export function singularize(word: string): string {
  if (word.length <= 4) return word;
  if (word.endsWith('ies') && word.length > 5) return `${word.slice(0, -3)}y`;
  if (word.endsWith('sses')) return word.slice(0, -2);
  if (word.endsWith('ses') || word.endsWith('xes') || word.endsWith('ches') || word.endsWith('shes'))
    return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) return word.slice(0, -1);
  return word;
}

/**
 * The catalogue query for a shopping message, deterministic: Arabic nouns are translated,
 * plurals are singularised, filler is dropped. Returns undefined when nothing usable is left,
 * in which case the caller keeps the customer's own words.
 */
export function productQuery(message: string): string | undefined {
  const text = norm(message);
  const mapped: string[] = [];
  for (const [re, term] of AR_PRODUCT_TERMS) {
    // Every matching noun is kept, most specific first, deduped: "بخاخ عودي" is both a fabric
    // spray and the Oudy brand, and dropping either half lost the product.
    if (re.test(text) && !mapped.includes(term)) mapped.push(term);
    if (mapped.length >= 2) break;
  }
  const englishWords = text
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => /[a-z]/.test(w) && w.length >= 3 && !QUERY_STOPWORDS.has(w))
    .map(singularize)
    // "I want device" / "a machine for my salon": in this shop a device/machine is a diffuser.
    .map((w) => (EN_PRODUCT_TERMS[w] ?? w));
  const words = [...new Set([...mapped, ...englishWords])].slice(0, 4);
  if (words.length === 0) return undefined;
  return words.join(' ').trim();
}

/** English shopping words -> the catalogue noun the store actually uses. */
const EN_PRODUCT_TERMS: Record<string, string> = {
  device: 'diffuser',
  devices: 'diffuser',
  machine: 'diffuser',
  machines: 'diffuser',
};

const HUMAN_REQUEST = [
  /\b(talk|speak|chat)\s+(to|with)\s+(a\s+|an\s+)?(human|person|agent|advisor|adviser|representative|staff|someone|somebody)\b/,
  /\b(human|real)\s+(agent|being|support|person)\b/,
  /\b(customer\s+(service|support)\s+(agent|team)|live\s+agent)\b/,
  /(موظف|بشري|انسان|شخص حقيقي|موظفين|فريق الدعم|خدمه العملاء)/,
];

const COMPLAINT_OR_REFUND = [
  /\b(refund|refunded|reimburse|money\s+back|chargeback|dispute|compensation)\b/,
  /\b(complaint|complain|angry|furious|unacceptable|terrible|worst|scam|fraud)\b/,
  /\b(return|send\s+back|exchange)\s+(my|the|this)\s+(order|item|product|parcel)\b/,
  /\b(broken|damaged|defective|wrong\s+item|never\s+(arrived|received)|not\s+received)\b/,
  // Deliberately not a bare "استرجاع": "سياسة الاسترجاع" is a policy question and is routed to
  // the policy answer before this list is even consulted in practice.
  /(استرداد\s+المبلغ|ارجاع\s+المبلغ|ارجع\s+فلوسي|أرجع\s+فلوسي|فلوسي|شكوى|اشتكي|أشتكي|زعلان|غاضب|تعويض|مكسور|تالف|وصلني\s+غلط|ما\s+وصل)/,
  /(طلب\s+استرجاع|ابي\s+استرجاع|أبي\s+استرجاع|ابغى\s+استرجاع)/,
  /(ارجع|أرجّع|ارجّع|استبدل)\s+(طلبي|الطلب|المنتج|الشحنه)/,
];

const BEST_SELLERS = [
  /\b(best[\s-]?sellers?|best[\s-]?selling|bestselling|top[\s-]?sell(ing|ers)|top[\s-]?rated)\b/,
  /\b(most\s+popular|popular|trending|what'?s\s+popular|recommended\s+products?)\b/,
  /(الاكثر\s+مبيعا|مبيعا|مبيعات|الاكثر\s+طلب|الأكثر\s+مبيعا|افضل\s+مبيعا|المميزه|المنتجات\s+المميزه)/,
];

const OFFERS = [
  /\b(offers?|deals?|discounts?|promos?|promotions?|coupons?|vouchers?|on\s+sale|sale)\b/,
  /(عروض|عرض|خصم|خصومات|تخفيض|تخفيضات|كوبون|كوبونات|سيل|اوفر)/,
];

const ORDER_STATUS = [
  /\b(my|the|this)\s+order\b/,
  /\border\s*(number|no\.?|#)?\s*\d{1,6}\b/,
  /\b(track|tracking|where\s+is|status)\b[^?.!]{0,20}\border\b/,
  /\border\s+(status|update|arrive|arrived|shipped|delivered)\b/,
  /\b(order)\b/,
  /(طلبي|طلبيتي|طلباتي|اوردر|أوردر|اوردراتي|تتبع|وين\s+طلبي|وصل\s+طلبي|حاله\s+الطلب)/,
];

const POLICY: Array<{ topic: PolicyTopic; re: RegExp[] }> = [
  {
    topic: 'returns',
    re: [
      /\b(return|returns|exchange|refund)\s+policy\b/,
      /\bpolicy\s+(on|for)\s+(returns|refunds|exchanges)\b/,
      /(سياسه\s+الاسترجاع|سياسه\s+الارجاع|سياسه\s+الاستبدال|سياسه\s+الاسترداد)/,
    ],
  },
  {
    topic: 'payment',
    re: [
      /\b(cash\s+on\s+delivery|cod|pay\s+on\s+delivery)\b/,
      /\b(payment|pay|card|visa|mastercard|apple\s+pay|google\s+pay|tabby|tamara|installments?)\b/,
      /(الدفع\s+عند\s+الاستلام|دفع|الدفع|كاش|فيزا|مدي|تابي|تمارا|تقسيط)/,
    ],
  },
  {
    topic: 'delivery',
    re: [
      // NOTE: a bare "how long" is NOT delivery - "how long does the battery last" and
      // "how long warranty" were answered with the delivery fee because of it (measured
      // Phase 16B). Delivery is only delivery when a delivery/shipping word is present.
      /\b(delivery|deliver|delivers|delivering|shipping|ship|ships|dispatch|dispatch\s+time|delivery\s+time|how\s+long\s+(?:does|do|will|would)\s+(?:it\s+)?(?:take\s+)?to\s+(?:deliver|ship|arrive)|how\s+long\s+to\s+(?:deliver|ship|arrive))\b/,
      /\b(express|standard)\s+(delivery|shipping)\b/,
      // Gulf-dialect WhatsApp phrasing: "توصلو", "تشحنون", "توصيلكم".
      /(التوصيل|توصيل|الشحن|شحن|كم\s+يوم|مده\s+التوصيل|يوصل|يوصلني|توصلو|توصلون|توصلكم|توصيلكم|تشحنون|تشحنوا|تقدرو\s+توصلو|هل\s+توصلون)/,
    ],
  },
];

const PRODUCT_HINT = [
  /\b(do\s+you\s+have|have\s+you\s+got|is\s+there|are\s+there|in\s+stock|available)\b/,
  /\b(price|how\s+much|cost|cheapest|expensive|size|ml|100\s*ml|10\s*ml)\b/,
  /\b(recommend|suggest|advice|which\s+(one|product)|what\s+(do|would)\s+you\s+(recommend|suggest))\b/,
  EN_PRODUCT_HINTS,
  /(عندكم|عندك|بكم|كم\s+سعر|سعر|تنصحني|تنصحيني|ايش\s+تنصح|وش\s+تنصح|افضل|أفضل|ابي|أبي|ابغى|أبغى|ابحث|أبحث|متوفر|موجود)/,
  AR_PRODUCT_HINTS,
];

/**
 * Knowledge questions (Phase 16): product/spec/policy facts that are NOT in Medusa - they live
 * in the approved policy config, the catalog PDF and the website copy. The patterns are
 * specific on purpose: "how long does delivery take" stays a delivery POLICY question, while
 * "how long does the battery last" is a knowledge lookup.
 */
const KNOWLEDGE_HINTS: RegExp[] = [
  /\b(warranty|guarantee|guaranteed|after[-\s]?sales|spare\s*parts?)\b/,
  // coverage, including the common misspellings WhatsApp shoppers type
  /\b(coverage|covrage|coverge|cverage|covreage|covarge|covering|square\s*met(?:er|re)s?|sqm|sq\.?\s*m\b|how\s+many\s+(?:square|sq\.?\s*m|met(?:er|re)s?)|how\s+much\s+(?:area|space)|area\s+covered)\b/,
  /\b(capacity|sizes?|bottle\s+sizes?|how\s+many\s+(?:ml|millilit(?:er|re)s?|lit(?:er|re)s?))\b/,
  /\b(how\s+(?:do|to)\s+(?:i\s+|you\s+)?(?:use|install|refill|fill|recharge|charge|clean|maintain|replace|set\s*up|change\s+the))\b/,
  /\b(how\s+often\s+(?:do|should|to)\s+(?:i\s+)?(?:replace|refill|clean|change))\b/,
  /\b(maintenance|cleaning|care\s+guide|filter|nozzle|atomizer|refillable|replacement\s+(?:filter|nozzle|bottle))\b/,
  /\b(ingredients?|fragrance\s+notes?|scent\s+notes?|top\s+notes?|base\s+notes?|contains?|made\s+(?:of|from)|material)\b/,
  /\b(dimensions?|weight|specs?|specifications?|noise\s*level|decibels?|db\b|battery\s+(?:life|last|capacity)|how\s+long\s+does\s+(?:it|the\s+(?:battery|charge|bottle|oil|refill|device))\s+last)\b/,
  // Electrical spec: "does it work on 220v", "what plug", "wattage" - a spec, not a policy.
  /\b(voltage|volts?|(?:110|220|240)\s?v(?:\b|olts?)|wattage|watts?|power\s+(?:rating|consumption|source)|plug\s*(?:type)?|usb\s*(?:cable|port|charger)?|adapter|adaptor|car\s+charger|rechargeable|battery|charging)\b/,
  /\b(difference\s+between|compare|comparison|versus|vs\.?|better\s+than|which\s+(?:one\s+)?is\s+better)\b/,
  /\b(what\s+does\s+it\s+(?:cover|fit)|how\s+long\s+(?:does|will)\s+(?:a|the)\s+(?:refill|bottle|oil)\s+last)\b/,
];
const KNOWLEDGE_HINTS_AR: RegExp[] = [
  /(الضمان|ضمان|كفاله|كفالة)/,
  /(التغطيه|التغطية|مساحه|المساحه|كم\s+متر|متر\s+مربع|يغطي|تغطي|يغطى|تغطى|غطي)/,
  /(السعه|السعة|سعه|سعة|قاروره|قارورة|كم\s+مل|كم\s+لتر|احجام|أحجام|حجم|عيار|مقاسات|مقاس|موزع|موزعات)/,
  /(طريقه\s+الاستخدام|طريقة\s+الاستخدام|كيف\s+(?:استخدم|اشغل|اركب|أركب|اعبي|أعبي|أعبّي|اشحن|اغير|أغير|انظف|أنظف))/,
  /(الصيانه|الصيانة|صيانه|صيانة|التنظيف|تنظيف|فلتر|رشاش|فوهه)/,
  /(المكونات|مكونات|نوتات|خامه|الخامه|مصنوع\s+من)/,
  /(مواصفات|الابعاد|ابعاد|الوزن|وزن\s+الجهاز|بطاريه|بطارية|كم\s+تدوم|كم\s+تشتغل|كم\s+ساعه\s+تشتغل|ضجيج|ديسيبل)/,
  // electrical spec in Arabic: voltage, watts, charger
  /(فولت|الفولت|كهربا|كهرباء|واط|الواط|220|110|شاحن|الشاحن|تشاحن|يشحن|تشتغل\s+على\s+كهربا)/,
  /(الفرق\s+بين|الفرق|مقارنه|مقارنة|افضل\s+من|أفضل\s+من|وش\s+الفرق|ايش\s+الفرق)/,
  /(كم\s+مده\s+تعبئه|كل\s+كم\s+يوم\s+اعبي|كل\s+كم\s+مده\s+يتغير|متى\s+اغير|متى\s+أغير)/,
];

const GREETING = /^(hi|hello|hey|good\s+(morning|afternoon|evening)|السلام\s+عليكم|مرحبا|هلا|اهلا|أهلا|صباح\s+الخير|مساء\s+الخير)\b/;

/**
 * Generic "what do you have?" discovery, the way WhatsApp shoppers actually ask it
 * ("What products you have for my gym", "What collection you have", "What your selling",
 * "انت اقترح لي من الي عندكم"). These have no product noun, so the catalogue lookup cannot
 * serve them by query - the store's own best-seller/products list can, with real prices.
 * Only used when the message names no product at all (productQuery returns undefined).
 */
const DISCOVERY_EN = [
  /\b(what|which)\s+(products?|collections?|items?|ranges?|catalogue|catalog|brands?)\b/,
  /\b(what|which)\s+(do\s+you\s+(have|sell|offer|stock)|you\s+(have|sell|got))\b/,
  /\b(show|list|tell)\s+me\s+(all\s+)?(your\s+|the\s+)?(products?|collections?|range|catalogue|catalog|what\s+you\s+(have|sell))\b/,
  /\bwhat('?s| is| are)?\s+(your|you)\s+selling\b/,
  /\bwhat\s+your\s+selling\b/,
  /\bwhat\s+do\s+(you|u)\s+sell\b/,
];
const DISCOVERY_AR = [
  /(وش|ايش|أيش|شنو|وشو)\s+(عندكم|عندك|تبيعون|تبيعوا|تقدمون)\s*(من|شي|اشياء|أشياء|منتجات|العروض)?\s*[؟?]*$/,
  /(اقترح|اقترحي|انصحني|انصحيني)\s+لي/,
  /(وش|ايش|أيش|شنو)\s+(المنتجات|منتجاتكم|تشكيلتكم|مجموعتكم|عروضكم)/,
];

/**
 * A city named in the message -> the market whose shipping options and payment methods
 * apply. Medusa names its regions by country, and its shipping options carry that name too,
 * so "delivery to Riyadh" can answer with Saudi options instead of every GCC option at once.
 */
const CITY_MARKET: Array<[RegExp, string]> = [
  [/\b(dubai|abu\s?dhabi|sharjah|ajman|uae|emirates)\b|(دبي|ابوظبي|الشارقه|الامارات)/, 'united arab emirates'],
  [/\b(riyadh|jeddah|dammam|khobar|saudi)\b|(رياض|جده|الدمام|السعوديه)/, 'saudi arabia'],
  [/\b(doha|qatar)\b|(دوحه|قطر)/, 'qatar'],
  [/\b(kuwait)\b|(كويت)/, 'kuwait'],
  [/\b(manama|bahrain)\b|(المنامه|البحرين)/, 'bahrain'],
  [/\b(muscat|oman)\b|(مسقط|سلطنه عمان)/, 'oman'],
];

function marketFrom(text: string): string | undefined {
  return CITY_MARKET.find(([re]) => re.test(text))?.[1];
}

function anyMatch(patterns: RegExp[], text: string): boolean {
  return patterns.some((re) => re.test(text));
}

/** Normalised keyword fingerprint of a customer turn, for "the same need twice". */
function fingerprint(text: string): string[] {
  const q = productQuery(text) ?? norm(text);
  return q.split(/\s+/).filter(Boolean).sort();
}

/**
 * Has the customer asked the same thing again? True when the previous customer turn carries
 * the same product fingerprint (so this is not a new request, it is the same one failing) and
 * the agent already answered at least once since.
 */
function sameNeedTwice(message: string, history: AgentMessage[]): boolean {
  const current = fingerprint(message);
  if (current.length === 0) return false;
  // `history` already ends with the message being answered (the inbound pipeline stores it
  // before asking the agent), so the turn to compare against is the customer turn BEFORE the
  // last agent reply - not simply the previous customer line, which is this same message.
  let lastAgentIndex = -1;
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const turn = history[i];
    if (!turn) continue;
    if (turn.role !== 'customer') {
      lastAgentIndex = i;
      break;
    }
  }
  const earlier = (lastAgentIndex === -1 ? history : history.slice(0, lastAgentIndex)).filter(
    (m) => m.role === 'customer',
  );
  const previousTurn = earlier[earlier.length - 1];
  if (!previousTurn) return false;
  const previous = fingerprint(previousTurn.content);
  if (previous.length === 0) return false;
  const overlap = current.filter((w) => previous.includes(w)).length;
  return overlap / Math.max(current.length, previous.length) >= 0.8;
}

/**
 * The one decision the graph makes before any model call.
 * Deterministic precedence: safety and human hand-off first, then discovery, then orders,
 * then policy, then products, then plain conversation.
 */
export function planTurn(request: AgentRequest): TurnPlan {
  const text = norm(request.message);

  if (anyMatch(HUMAN_REQUEST, text)) {
    return { action: 'escalate', intent: 'human_request', reason: 'human_requested', escalateReason: 'human_requested' };
  }

  if (anyMatch(COMPLAINT_OR_REFUND, text)) {
    const refund = /(refund|money\s+back|reimburse|chargeback|استرجاع|استرداد|فلوسي)/.test(text);
    return {
      action: 'escalate',
      intent: refund ? 'refund_request' : 'complaint',
      reason: refund ? 'refund_request' : 'complaint',
      escalateReason: refund ? 'refund_request' : 'complaint',
    };
  }

  // "The same need twice": asked again after we already answered with a question. Checked
  // before the intent branches because it applies to every intent - a product question that
  // was met with "which one?" and asked again is a failure, not another lookup.
  const lastAgentTurn = [...request.history].reverse().find((m) => m.role !== 'customer');
  const askedQuestion = Boolean(lastAgentTurn && /[?\u061F]\s*$/.test(lastAgentTurn.content.trim()));
  if (askedQuestion && sameNeedTwice(request.message, request.history)) {
    return {
      action: 'escalate',
      intent: 'other',
      reason: 'two_failed_attempts',
      escalateReason: 'two_failed_attempts',
    };
  }

  if (anyMatch(BEST_SELLERS, text)) {
    return { action: 'best_sellers', intent: 'product_question', reason: 'pattern:best_sellers' };
  }

  if (anyMatch(OFFERS, text)) {
    return { action: 'offers', intent: 'product_question', reason: 'pattern:offers' };
  }

  // Generic "what do you have?" discovery with no product named: the store's real product
  // list answers it (Phase 16B). Skipped when the message names a product - then the
  // catalogue lookup below is the right tool.
  // (checked AFTER knowledge so "what products cover 800 square meters" stays a spec question)
  if (anyMatch(DISCOVERY_EN, text) || anyMatch(DISCOVERY_AR, text)) {
    if (!productQuery(request.message)) {
      return { action: 'best_sellers', intent: 'product_question', reason: 'pattern:discovery' };
    }
  }

  // Orders before policy: "when will my order arrive" is an order question, not delivery info.
  if (anyMatch(ORDER_STATUS, text)) {
    return { action: 'order', intent: 'order_status', reason: 'pattern:order_status' };
  }

  for (const { topic, re } of POLICY) {
    if (anyMatch(re, text)) {
      const market = marketFrom(text);
      return {
        action: 'policy',
        intent: 'policy_question',
        reason: `pattern:policy:${topic}`,
        policyTopic: topic,
        ...(market ? { market } : {}),
      };
    }
  }

  // Knowledge (Phase 16): specs / usage / warranty / maintenance / ingredients / comparison.
  // Checked before the product branch so "how long does the diffuser last" is not answered
  // from the catalogue alone; when the message ALSO asks for a product (price / stock), both
  // tools run and the facts are merged.
  if (anyMatch(KNOWLEDGE_HINTS, text) || anyMatch(KNOWLEDGE_HINTS_AR, text)) {
    const productQueryText = productQuery(request.message);
    // "device"/"machine" are only a shopping word when the customer names no real product
    // noun ("I want device"); in a warranty question ("your devices") they mean the product
    // family, so the lookup stays knowledge-only (Phase 16B).
    const namesRealProduct = /\b(diffuser|diffusers|spray|sprays|oil|oils|perfume|perfumes|candle|candles|gift|gifts|oud|bakhoor|incense|soap|fabric|aroma|scent|scented)\b|(جهاز|تعطير|بخاخ|زيت|عطر|شمعه|هديه|بخور|صابون|معطر|عود)/i.test(
      request.message,
    );
    const alsoProduct =
      Boolean(productQueryText) &&
      anyMatch(PRODUCT_HINT, text) &&
      (productQueryText !== 'diffuser' || namesRealProduct);
    if (alsoProduct && productQueryText) {
      return {
        action: 'product',
        intent: 'product_question',
        reason: 'pattern:knowledge+product',
        searchQuery: productQueryText,
        knowledgeQuery: request.message,
      };
    }
    return {
      action: 'knowledge',
      intent: 'general_question',
      reason: 'pattern:knowledge',
      knowledgeQuery: request.message,
    };
  }

  if (anyMatch(PRODUCT_HINT, text)) {
    const query = productQuery(request.message);
    return { action: 'product', intent: 'product_question', reason: 'pattern:product', ...(query ? { searchQuery: query } : {}) };
  }

  if (GREETING.test(text)) {
    return { action: 'answer', intent: 'greeting', reason: 'pattern:greeting' };
  }

  return { action: 'answer', intent: 'other', reason: 'fallback:answer_first' };
}
