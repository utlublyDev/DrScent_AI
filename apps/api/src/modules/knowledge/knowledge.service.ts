import { Injectable, Logger } from '@nestjs/common';
import { productQuery, englishHintsForArabic } from '@drscent/ai';
import type { KnowledgeCitation, KnowledgeSearchResult, KnowledgeTools } from '@drscent/ai';
import { AppConfig } from '../../config/app-config.service';
import { correctQueryTypos, entityTokensForLocale, latinTokens } from './knowledge-query';

/**
 * Phase 16 - knowledge retrieval for the agent.
 *
 * One Qdrant collection per tenant (`<prefix><tenantId>`): tenant isolation is structural,
 * a query can never read another tenant's chunks. Retrieval is hybrid:
 *
 *   dense  - cosine search over embeddings (provider-agnostic OpenAI-compatible endpoint)
 *   sparse - BM25 over the tenant's chunk text (Qdrant payload, cached 5 min in memory)
 *   fusion - reciprocal-rank fusion, top-k 5, with a similarity floor
 *
 * Below the floor nothing is returned (`empty: true`) so the agent asks a clarifying question
 * and never invents a specification. Arabic searches the Arabic chunks first and only falls
 * back to the English corpus when the Arabic hits are below the floor - the reply is still
 * written in Arabic by the answer node.
 *
 * The chunk payload and collection naming are shared with scripts/ingest_knowledge.py; the
 * payload keys are part of the contract (locale, source, product_handle, category, kind).
 */
@Injectable()
export class KnowledgeService implements KnowledgeTools {
  private readonly logger = new Logger(KnowledgeService.name);
  /** collection|locale -> BM25 corpus cache (payload text only; ~hundreds of chunks). */
  private readonly corpusCache = new Map<string, { at: number; docs: Bm25Doc[]; avgLen: number; df: Map<string, number> }>();
  private readonly embedCache = new Map<string, { at: number; vector: number[] }>();

  constructor(private readonly config: AppConfig) {}

  get enabled(): boolean {
    return this.config.knowledgeEnabled;
  }

  collectionFor(tenantId: string): string {
    return `${this.config.knowledgeCollectionPrefix}${tenantId.replace(/[^a-zA-Z0-9_]/g, '_')}`;
  }

  async knowledgeSearch(input: { query: string; locale: string; tenantId: string; productHandle?: string | null }): Promise<KnowledgeSearchResult> {
    const asked = (input.query ?? '').trim();
    // WhatsApp phrasing is short and typo-prone ("dr big covrage"): correct the spec words
    // before the lexical gates look at them. The journal keeps the customer's own wording.
    const query = correctQueryTypos(asked);
    const locale = input.locale === 'ar' ? 'ar' : 'en';
    const topK = this.config.knowledgeTopK;
    const threshold = this.config.knowledgeMinScore;
    const base: KnowledgeSearchResult = {
      query: asked,
      locale,
      localeUsed: locale,
      fallbackToEnglish: false,
      topK,
      threshold,
      chunks: [],
      empty: true,
    };
    if (!this.enabled || !query) return base;
    const tenantId = input.tenantId;
    if (!tenantId) return base;
    try {
      const collection = this.collectionFor(tenantId);
      const first = await this.searchLocale(collection, query, locale, input.productHandle ?? null, topK, threshold);
      if (first.chunks.length > 0) return { ...base, chunks: first.chunks, empty: false };

      // Arabic first, English fallback: the catalogue copy/PDF are largely English. The query is
      // widened with deterministic Arabic->English hints + the shared product-noun mapping;
      // the answer node still writes the reply in Arabic (fallbackToEnglish = true).
      if (locale === 'ar') {
        const hints = englishHintsForArabic(query);
        const catalogue = productQuery(query) ?? '';
        // Drop the Arabic words from the English query: an English corpus has no Arabic
        // tokens, so leaving them in only made the unknown-entity gate reject every hit.
        const enQuery = [hints, catalogue, ...latinTokens(query)].filter(Boolean).join(' ');
        const second = await this.searchLocale(collection, enQuery, 'en', input.productHandle ?? null, topK, threshold);
        if (second.chunks.length > 0) {
          return { ...base, localeUsed: 'en', fallbackToEnglish: true, chunks: second.chunks, empty: false };
        }
      }
      return base;
    } catch (err) {
      // Fail closed: no facts -> the agent asks instead of guessing.
      this.logger.warn(`knowledge search failed: ${err instanceof Error ? err.message : String(err)}`);
      return base;
    }
  }

  // ------------------------------------------------------------------ hybrid search
  private async searchLocale(
    collection: string,
    query: string,
    locale: string,
    productHandle: string | null,
    topK: number,
    threshold: number,
  ): Promise<{ chunks: KnowledgeCitation[] }> {
    const candidates = this.config.knowledgeCandidates;
    const dense = await this.denseSearch(collection, query, locale, candidates);
    const corpus = await this.corpus(collection, locale);
    // Unknown-named-entity gate: if the question names something that appears NOWHERE in the
    // tenant's corpus (e.g. a fabricated model "Orbital Zero", a fragrance "Zephyr"), no chunk
    // can be evidence for it -> return no facts and let the agent ask instead of guessing.
    const qTokens = tokenize(query);
    const entityTokens = entityTokensForLocale(
      qTokens.filter((t) => !isLowSignal(t)),
      locale === 'ar' ? 'ar' : 'en',
    );
    if (entityTokens.length > 0) {
      const unknown = entityTokens.filter((t) => !knownInCorpus(corpus.df, t));
      if (unknown.length > 0) {
        this.logger.debug?.(`knowledge: unknown entity ${unknown.join(',')} -> no facts`);
        return { chunks: [] };
      }
    }
    const keyword = bm25Rank(corpus, query, candidates);

    const denseById = new Map(dense.map((d) => [d.id, d]));
    const keywordById = new Map(keyword.map((k) => [k.id, k]));
    const ids = new Set<string>([...denseById.keys(), ...keywordById.keys()]);
    const maxBm25 = keyword[0]?.score ?? 0;

    const fused: KnowledgeCitation[] = [];
    for (const id of ids) {
      const payload = denseById.get(id)?.payload ?? corpus.byId.get(id);
      if (!payload) continue;
      const d = denseById.get(id);
      const k = keywordById.get(id);
      const rankD = d ? dense.indexOf(d) + 1 : null;
      const rankK = k ? keyword.indexOf(k) + 1 : null;
      // Reciprocal-rank fusion, normalised to 0..1 (best possible = rank 1 in both lists).
      const rrf = (rankD ? 1 / (60 + rankD) : 0) + (rankK ? 1 / (60 + rankK) : 0);
      let score = Math.min(1, rrf / (2 / 61));
      if (productHandle && typeof payload.product_handle === 'string' && payload.product_handle === productHandle) {
        score = Math.min(1, score * 1.25);
      }
      const vectorScore = d ? clamp01(d.score) : null;
      const keywordScore = k && maxBm25 > 0 ? clamp01(k.score / maxBm25) : null;
      // Threshold gate (calibrated on embeddinggemma-2:740m, 2026-12-28):
      //   unrelated text scores cosine 0.60-0.66, relevant chunks 0.77-0.83;
      //   a product word alone ("do you sell a perfume called Zephyr?") scores ~0.76 on a
      //   category page, so dense similarity is not enough. A chunk is accepted only when
      //   it is above the cosine floor AND carries lexical evidence for an informative
      //   query term (synonyms included: square meters -> m2 / coverage / area), or when the
      //   BM25 keyword match is strong. No evidence = no facts = the agent asks.
      const evidence = hasEvidence(query, str(payload.text) ?? '');
      const pass =
        (vectorScore !== null && vectorScore >= threshold && evidence) ||
        (keywordScore !== null && keywordScore >= 0.55 && evidence);
      if (!pass) continue;
      fused.push({
        id,
        source: str(payload.source) ?? 'website',
        kind: str(payload.kind),
        title: str(payload.title),
        url: str(payload.url),
        page: num(payload.page),
        printedPage: num(payload.printed_page),
        locale: str(payload.locale) ?? locale,
        score: Number(score.toFixed(4)),
        vectorScore: vectorScore === null ? null : Number(vectorScore.toFixed(4)),
        keywordScore: keywordScore === null ? null : Number(keywordScore.toFixed(4)),
        productHandle: str(payload.product_handle),
        text: str(payload.text) ?? '',
      });
    }
    fused.sort((a, b) => b.score - a.score);
    return { chunks: fused.slice(0, topK) };
  }

  private async embed(text: string): Promise<number[]> {
    const cacheKey = `${this.config.embeddingConnection.model}|${text}`;
    const hit = this.embedCache.get(cacheKey);
    if (hit && Date.now() - hit.at < 10 * 60_000) return hit.vector;
    const conn = this.config.embeddingConnection;
    const res = await fetch(`${conn.baseUrl.replace(/\/+$/, '')}/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(conn.apiKey ? { authorization: `Bearer ${conn.apiKey}` } : {}) },
      body: JSON.stringify({ model: conn.model, input: [text] }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!res.ok) throw new Error(`embeddings ${res.status}`);
    const data = (await res.json()) as { data?: Array<{ embedding: number[] }> };
    const vector = data.data?.[0]?.embedding;
    if (!vector?.length) throw new Error('embeddings returned no data');
    if (this.embedCache.size > 200) this.embedCache.clear();
    this.embedCache.set(cacheKey, { at: Date.now(), vector });
    return vector;
  }

  private async denseSearch(
    collection: string,
    query: string,
    locale: string,
    limit: number,
  ): Promise<Array<{ id: string; score: number; payload: Record<string, unknown> }>> {
    // Need the vector; embed() is cached so this is one request per query.
    const vector = await this.embed(query);
    const res = await fetch(`${this.config.qdrantUrl.replace(/\/+$/, '')}/collections/${collection}/points/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        query: vector,
        limit,
        with_payload: true,
        filter: { must: [{ key: 'locale', match: { value: locale } }] },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`qdrant query ${res.status}`);
    const data = (await res.json()) as { result?: { points?: Array<{ id: string | number; score: number; payload?: Record<string, unknown> }> } };
    return (data.result?.points ?? []).map((p) => ({ id: String(p.id), score: p.score, payload: p.payload ?? {} }));
  }

  // ------------------------------------------------------------------ BM25 corpus (payload text)
  private async corpus(collection: string, locale: string) {
    const key = `${collection}|${locale}`;
    const hit = this.corpusCache.get(key);
    if (hit && Date.now() - hit.at < 5 * 60_000) return buildCorpusView(hit);
    const docs: Array<Record<string, unknown>> = [];
    let offset: string | number | null = null;
    for (let page = 0; page < 40; page += 1) {
      const res = await fetch(`${this.config.qdrantUrl.replace(/\/+$/, '')}/collections/${collection}/points/scroll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          limit: 256,
          with_payload: true,
          with_vector: false,
          filter: { must: [{ key: 'locale', match: { value: locale } }] },
          ...(offset !== null ? { offset } : {}),
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`qdrant scroll ${res.status}`);
      const data = (await res.json()) as { result?: { points?: Array<{ id: string | number; payload?: Record<string, unknown> }>; next_page_offset?: string | number | null } };
      for (const p of data.result?.points ?? []) {
        if (p.payload) docs.push({ ...p.payload, __id: String(p.id) });
      }
      offset = data.result?.next_page_offset ?? null;
      if (offset === null) break;
    }
    const parsed = docs.map((payload) => {
      const text = str(payload.text) ?? '';
      const tokens = tokenize(text);
      const tf = new Map<string, number>();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      return { id: String(payload.__id), payload, tokens, tf, len: tokens.length } satisfies Bm25Doc;
    });
    const df = new Map<string, number>();
    for (const d of parsed) for (const t of new Set(d.tokens)) df.set(t, (df.get(t) ?? 0) + 1);
    const avgLen = parsed.reduce((s, d) => s + d.len, 0) / Math.max(1, parsed.length);
    const entry = { at: Date.now(), docs: parsed, avgLen, df };
    this.corpusCache.set(key, entry);
    return buildCorpusView(entry);
  }
}

interface Bm25Doc {
  id: string;
  payload: Record<string, unknown>;
  tokens: string[];
  tf: Map<string, number>;
  len: number;
}

function buildCorpusView(entry: { docs: Bm25Doc[]; avgLen: number; df: Map<string, number> }) {
  const byId = new Map<string, Record<string, unknown>>();
  for (const d of entry.docs) byId.set(d.id, d.payload);
  return { ...entry, byId };
}

/** Small stop list; enough to keep function words from dominating BM25 on short chunks. */
const STOP = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'is', 'are', 'was', 'be', 'with', 'at', 'by', 'from', 'as', 'it', 'its', 'this', 'that', 'what', 'how', 'do', 'does', 'can', 'i', 'you', 'your', 'we', 'our', 'me', 'my',
  'في', 'من', 'على', 'الى', 'إلى', 'عن', 'مع', 'هو', 'هي', 'هل', 'ما', 'ماذا', 'كيف', 'كم', 'و', 'او', 'أو', 'ال', 'هذا', 'هذه', 'ذلك', 'التي', 'الذي', 'انا', 'أنا', 'انت', 'أنت', 'عندكم', 'عندي',
  // filler verbs / question words that carry no entity information (kept out of entity evidence)
  'come', 'comes', 'get', 'got', 'tell', 'show', 'give', 'know', 'need', 'want', 'have', 'has', 'had', 'make', 'made', 'sell', 'sells', 'buy', 'find', 'look', 'looking', 'there', 'any', 'some', 'please', 'about', 'all', 'use', 'using', 'used', 'works', 'work', 'long', 'last', 'often', 'much', 'many', 'more', 'could', 'would', 'should', 'will', 'shall', 'may', 'might', 'must', 'which', 'who', 'when', 'where', 'why', 'if', 'so', 'just', 'also', 'very', 'really', 'available', 'still', 'currently', 'right', 'now',
  'between', 'بين', 'وش', 'ايش', 'أيش', 'ابي', 'أبي', 'ابغى', 'أبغى', 'ودي', 'ابي', 'تبيعون', 'تبيعوا', 'عندك', 'فيها', 'فيه', 'يوجد', 'توجد', 'ممكن', 'لو', 'سمحتو', 'حتى', 'كل', 'بعد', 'قبل',
]);

/** Arabic-aware tokenizer: diacritics folded, alef/ta-marbuta/ya normalised, Latin lowercased. */
export function tokenize(text: string): string[] {
  const t = text
    .toLowerCase()
    .replace(/[\u064b-\u0652\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622]/g, '\u0627')
    .replace(/\u0649/g, '\u064a')
    .replace(/\u0629/g, '\u0647');
  return t.split(/[^\p{L}\p{N}]+/u).filter((w) => w.length >= 2 && !STOP.has(w));
}

function bm25Rank(corpus: { docs: Bm25Doc[]; avgLen: number; df: Map<string, number> }, query: string, limit: number) {
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return [];
  const N = corpus.docs.length;
  const k1 = 1.2;
  const b = 0.75;
  const scored: Array<{ id: string; score: number }> = [];
  for (const doc of corpus.docs) {
    let score = 0;
    for (const term of qTokens) {
      const f = doc.tf.get(term) ?? 0;
      if (!f) continue;
      const df = corpus.df.get(term) ?? 0;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (doc.len / Math.max(1, corpus.avgLen)))));
    }
    if (score > 0) scored.push({ id: doc.id, score });
  }
  scored.sort((a, b2) => b2.score - a.score);
  return scored.slice(0, limit);
}

/**
 * Domain words that appear on almost every chunk and therefore prove nothing about which
 * product/spec is meant. They are ignored when checking lexical evidence.
 */
const DOMAIN_GENERIC = new Set([
  'diffuser', 'diffusers', 'spray', 'sprays', 'oil', 'oils', 'aroma', 'perfume', 'perfumes',
  'fabric', 'scent', 'scents', 'scented', 'candle', 'candles', 'machine', 'machines',
  'product', 'products', 'device', 'devices', 'bottle', 'bottles', 'dr', 'best', 'good',
  'work', 'works', 'made', 'make', 'using', 'one', 'two', 'price', 'stock', 'buy', 'sell',
  'sells', 'called', 'name', 'called', 'portable', 'محمول', 'المحمول', 'متنقل', 'جهاز', 'اجهزه', 'أجهزة', 'تعطير', 'بخاخ', 'زيت',
  'عطر', 'عطور', 'منتج', 'منتجات', 'معطر', 'معطرات', 'رائحه', 'رائحة',
]);

/** The aspect a question asks about — topic words that say nothing about WHICH product is meant. */
const ASPECT_WORDS = new Set([
  'coverage', 'cover', 'covers', 'warranty', 'guarantee', 'capacity', 'battery', 'dimensions',
  'dimension', 'weight', 'material', 'ingredients', 'ingredient', 'notes', 'maintenance',
  'cleaning', 'clean', 'refill', 'difference', 'compare', 'comparison', 'noise', 'price',
  'stock', 'size', 'sizes', 'square', 'meter', 'meters', 'metre', 'metres', 'sqm', 'spec', 'specs',
  'يغطي', 'تغطي', 'يغطى', 'تغطى', 'تشتغل', 'يعمل', 'تعمل', 'يجي', 'يجيك',
  'استخدم', 'استعمل', 'تستخدم', 'استخدام', 'استعمال', 'طريقه', 'طريقة',
  'specifications', 'specification', 'use', 'how', 'work', 'works', 'long', 'last', 'often',
  'many', 'much', 'fill', 'install', 'installation', 'voltage', 'volt', 'volts', 'watt', 'watts',
  'wattage', 'plug', 'adapter', 'adaptor', 'charging', 'rechargeable', 'power', 'usb', 'cord',
  'تغطيه', 'تغطية', 'التغطيه', 'التغطية', 'ضمان', 'الضمان', 'كفاله', 'كفالة',
  'سعه', 'سعة', 'السعه', 'السعة', 'بطاريه', 'بطارية', 'البطاريه', 'البطارية', 'صيانه', 'صيانة',
  'الصيانه', 'الصيانة', 'تنظيف', 'التنظيف', 'مكونات', 'المكونات', 'الفرق', 'فرق', 'مقارنه',
  'مقارنة', 'مواصفات', 'ابعاد', 'الأبعاد', 'وزن', 'الوزن', 'خامه', 'خامة', 'ضجيج', 'صوت',
  'متر', 'المتر', 'مربع', 'ساعه', 'ساعة', 'كم', 'كيف', 'وش', 'ما', 'هي', 'هل', 'عن', 'على', 'في',
]);

/** Query-term expansions so a real lexical match is not lost to wording ("square meters" vs "m2"). */
const SYNONYMS: Record<string, string[]> = {
  square: ['m2', 'm²', 'area', 'coverage'],
  meter: ['m2', 'm²', 'coverage'],
  meters: ['m2', 'm²', 'coverage'],
  metre: ['m2', 'coverage'],
  metres: ['m2', 'coverage'],
  sqm: ['m2', 'coverage'],
  coverage: ['coverage', 'area', 'm2', 'cover'],
  cover: ['coverage', 'cover'],
  covers: ['coverage', 'cover'],
  capacity: ['capacity', 'ml', 'bottle'],
  ml: ['ml'],
  liter: ['ml', 'l'],
  litre: ['ml'],
  liters: ['ml'],
  litres: ['ml'],
  warranty: ['warranty', 'guarantee', 'warranty period'],
  guarantee: ['warranty', 'guarantee'],
  notes: ['notes', 'scent', 'fragrance'],
  ingredients: ['ingredients', 'contains', 'notes'],
  contains: ['contains', 'ingredients'],
  dimensions: ['dimensions', 'size', 'mm'],
  dimension: ['dimensions', 'size', 'mm'],
  weight: ['weight', 'g'],
  material: ['material', 'pp', 'pom'],
  battery: ['battery', 'charge', 'rechargeable', 'powered'],
  noise: ['noise', 'silent', 'db', 'decibel'],
  maintenance: ['maintenance', 'clean', 'care'],
  cleaning: ['cleaning', 'clean'],
  refill: ['refill', 'fill', 'bottle', 'open'],
  difference: ['difference', 'compare', 'vs'],
  compare: ['compare', 'comparison', 'difference'],
  ضمان: ['ضمان', 'الضمان', 'كفالة'],
  الضمان: ['الضمان', 'ضمان'],
  تغطيه: ['تغطيه', 'تغطية'],
  التغطيه: ['التغطيه', 'تغطية'],
  تغطية: ['تغطية', 'تغطيه'],
  التغطية: ['التغطية', 'تغطيه'],
  سعه: ['سعه', 'سعة'],
  السعه: ['السعه', 'سعة'],
  سعة: ['سعة', 'سعه'],
  بطاريه: ['بطاريه', 'بطارية'],
  بطارية: ['بطارية', 'بطاريه'],
  صيانه: ['صيانه', 'صيانة'],
  صيانة: ['صيانة', 'صيانه'],
  تنظيف: ['تنظيف'],
  مكونات: ['مكونات'],
  قاروره: ['الزجاجه', 'زجاجه', 'سعه'],
  قارورة: ['الزجاجة', 'زجاجة', 'سعة'],
  الزجاجه: ['قاروره', 'زجاجه'],
  الزجاجة: ['قارورة', 'زجاجة'],
  خامه: ['المواد', 'مواد', 'معدن', 'بلاستيك', 'اكريليك'],
  خامة: ['المواد', 'مواد', 'معدن', 'بلاستيك', 'أكريليك'],
  ماده: ['المواد', 'مواد'],
  مادة: ['المواد', 'مواد'],
  ليد: ['ليد', 'led'],
  دسبنسر: ['دسبنسر', 'dispenser'],
  موزع: ['موزع', 'موزعات', 'dispenser'],
  موزعات: ['موزعات', 'موزع', 'dispenser'],
  استخدم: ['استخدام', 'استعمال', 'تشغيل', 'طريقه'],
  استعمال: ['استخدام', 'استعمال', 'طريقه'],
};

function normalizeForMatch(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u064b-\u0652\u0640]/g, '')
    .replace(/[\u0623\u0625\u0622]/g, '\u0627')
    .replace(/\u0649/g, '\u064a')
    .replace(/\u0629/g, '\u0647');
}

/**
 * Does the chunk carry lexical evidence for an informative query term?
 * Informative = tokens after stopwords that are not domain-generic (diffuser/spray/...);
 * each term is checked with its synonyms. Numbers/sizes (100, 10ml) count as informative.
 */
/** Is this token (or a synonym / definite-article form) present anywhere in the locale corpus? */
export function knownInCorpus(df: Map<string, number>, term: string): boolean {
  const bare = term.startsWith('ال') && term.length > 3 ? term.slice(2) : null;
  const forms = [
    term,
    ...(bare ? [bare] : []),
    // bare form may exist in the corpus with the definite article only ("تعطير" -> "التعطير")
    ...(bare ? [`ال${bare}`] : []),
    ...(SYNONYMS[term] ?? []),
    ...(bare ? (SYNONYMS[bare] ?? []) : []),
  ];
  return forms.some((f) => tokenize(f).some((t) => (df.get(t) ?? 0) > 0));
}

/** Domain word / aspect word, with the Arabic definite article tolerated ("الليد" ~ "ليد"). */
function isLowSignal(token: string): boolean {
  const bare = token.startsWith('ال') && token.length > 3 ? token.slice(2) : null;
  const forms = bare ? [token, bare] : [token];
  return forms.some((f) => DOMAIN_GENERIC.has(f) || ASPECT_WORDS.has(f));
}

export function hasEvidence(query: string, chunkText: string): boolean {
  const qTokens = tokenize(query);
  if (qTokens.length === 0) return false;
  // Two kinds of informative tokens:
  //   entity  = a name/model/word specific to what is being asked ("orbital zero", "lift", "oudy")
  //   aspect  = the thing being asked about ("coverage", "warranty", "capacity", "square meters")
  // When the question names an entity, the chunk must contain that entity (with synonyms), so a
  // fabricated model ("Orbital Zero diffuser") cannot pass on the topic word coverage alone.
  // When the question names no entity ("what is the warranty?"), the aspect evidence is enough.
  const entities = qTokens.filter((t) => !isLowSignal(t));
  const aspects = qTokens.filter((t) => !isLowSignal(t) || ASPECT_WORDS.has(t));
  const haystack = normalizeForMatch(chunkText);
  const matchesTerm = (term: string): boolean => {
    // Arabic definite article: "الليد" and "ليد" are the same word for evidence purposes.
    const bare = term.startsWith('ال') && term.length > 3 ? term.slice(2) : null;
    const candidates = [
      term,
      ...(bare ? [bare] : []),
      ...(SYNONYMS[term] ?? []),
      ...(bare ? (SYNONYMS[bare] ?? []) : []),
    ];
    for (const cand of candidates) {
      const needle = normalizeForMatch(cand);
      if (needle.length < 2) continue;
      // word-ish boundary so "m2" does not match "m20" and "oil" does not match "boiling".
      const re = /[\u0600-\u06ff]/.test(needle)
        ? new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        : new RegExp(`(^|[^a-z0-9])${needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`, 'i');
      if (re.test(haystack)) return true;
    }
    return false;
  };
  if (entities.length === 0) return aspects.some(matchesTerm);
  // Any named entity token (or its synonyms) counts as evidence for this chunk; whether the
  // query names something unknown at all is decided per query with corpus document frequency
  // (unknownEntity below), which is what blocks fabricated model names without breaking
  // comparison questions that compare two known models.
  return entities.some(matchesTerm);
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}
