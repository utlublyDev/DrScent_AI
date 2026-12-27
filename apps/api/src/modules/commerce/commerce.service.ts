import { Injectable, Logger } from '@nestjs/common';
import type {
  BestSellerSource,
  CommerceTools,
  OrderFact,
  PolicyFact,
  ProductFact,
  ProductSearchResult,
  ProductVariantFact,
} from '@drscent/ai';
import { formatMajorUnits } from '@drscent/shared';
import { singularize } from '@drscent/ai';
import { AppConfig } from '../../config/app-config.service';

interface MedusaVariant {
  id?: string;
  title?: string | null;
  sku?: string | null;
  prices?: Array<{ amount?: number; currency_code?: string }> | null;
}

interface MedusaProduct {
  id?: string;
  title?: string;
  handle?: string;
  /** Absolute product image; the web widget renders it on the card. */
  thumbnail?: string | null;
  status?: string | null;
  variants?: MedusaVariant[] | null;
}

interface MedusaShippingOption {
  id?: string;
  name?: string;
  prices?: Array<{ amount?: number; currency_code?: string }> | null;
}

interface MedusaRegion {
  id?: string;
  name?: string;
  currency_code?: string;
  payment_providers?: Array<{ id?: string; is_enabled?: boolean }> | null;
}

/** Product fields every card needs - one shape for search, best sellers and offers. */
const PRODUCT_FIELDS =
  'id,title,handle,thumbnail,status,*variants.id,*variants.title,*variants.sku,*variants.prices';

/** Region name -> the short names Medusa uses in shipping options and copy. */
const MARKET_ALIASES: Record<string, string[]> = {
  'united arab emirates': ['uae', 'emirates', 'dubai'],
  'saudi arabia': ['ksa', 'saudi'],
  qatar: ['doha'],
  kuwait: ['kwi'],
  bahrain: ['bhr'],
  oman: ['muscat'],
};

interface MedusaOrder {
  id?: string;
  display_id?: number;
  status?: string;
  payment_status?: string;
  fulfillment_status?: string;
  total?: number;
  currency_code?: string;
  created_at?: string;
  email?: string | null;
  shipping_address?: { phone?: string | null } | null;
  customer?: { phone?: string | null } | null;
  items?: Array<{ title?: string | null; quantity?: number }> | null;
}

/** Words that carry no product meaning - they only dilute a catalogue search. */
const STOPWORDS = new Set([
  'the', 'a', 'an', 'do', 'you', 'have', 'has', 'is', 'are', 'how', 'much', 'price', 'cost',
  'of', 'for', 'and', 'or', 'i', 'we', 'want', 'need', 'please', 'hello', 'hi', 'any',
  'هل', 'كم', 'عندكم', 'عندك', 'عندنا', 'اريد', 'أريد', 'ابي', 'أبغى', 'أبغي', 'من', 'في',
  'على', 'عن', 'ما', 'ماذا', 'هذا', 'هذه', 'ممكن', 'لو', 'سمحت', 'سعر', 'بكم', 'يوجد',
  'موجود', 'السلام', 'عليكم', 'مرحبا', 'اهلا', 'أهلا', 'و', 'او', 'أو',
]);

/**
 * The AI's only door to the store.
 *
 * Reads Medusa's Admin API with a scoped **secret** API key (never the publishable key,
 * which is public). Deliberately read-only: the agent can quote a price or an order
 * status, it cannot change stock, money or an order.
 */
@Injectable()
export class CommerceService implements CommerceTools {
  private readonly logger = new Logger(CommerceService.name);
  private readonly baseUrl: string;
  private readonly authHeader: string | null;
  private readonly currency: string;
  private readonly timeoutMs = 15_000;

  constructor(private readonly config: AppConfig) {
    this.baseUrl = (config.medusaBaseUrl ?? '').replace(/\/+$/, '');
    this.currency = (config.medusaCurrency ?? 'aed').toLowerCase();
    const key = config.medusaSecretKey;
    this.authHeader = key ? `Basic ${Buffer.from(key).toString('base64')}` : null;
    if (!this.enabled) {
      this.logger.warn('Commerce is not configured (MEDUSA_BASE_URL / MEDUSA_SECRET_KEY) - product and order questions will escalate');
    } else {
      this.logger.log(`Commerce connected to ${this.baseUrl} (currency ${this.currency.toUpperCase()}, read-only)`);
    }
  }

  get enabled(): boolean {
    return Boolean(this.baseUrl && this.authHeader);
  }

  // ---------------------------------------------------------------- products

  async searchProducts(query: string): Promise<{ products: ProductFact[]; interpretedAs?: string }> {
    if (!this.enabled) throw new Error('commerce disabled');
    const seen = new Map<string, MedusaProduct>();
    const canonical = this.canonicalProductWords((query ?? '').trim());
    const interpretedAs = canonical && canonical.toLowerCase() !== (query ?? '').trim().toLowerCase() ? canonical : undefined;

    for (const term of this.searchTerms(query)) {
      const body = await this.get<{ products?: MedusaProduct[] }>('/admin/products', {
        q: term,
        limit: '5',
        fields: 'id,title,handle,thumbnail,*variants.id,*variants.title,*variants.sku,*variants.prices',
      });
      for (const p of body.products ?? []) {
        if (p.id && !seen.has(p.id)) seen.set(p.id, p);
      }
      if (seen.size >= 5) break;
    }

    const products = [...seen.values()].slice(0, 5);
    if (products.length === 0) return { products: [], ...(interpretedAs ? { interpretedAs } : {}) };
    return { products: await this.toProductFacts(products), ...(interpretedAs ? { interpretedAs } : {}) };
  }

  // ------------------------------------------------------------------ orders

  /**
   * Orders are matched on backend-derived identity only: the **verified** email first
   * (it is the address the order was placed with), then the WhatsApp phone. Neither is
   * ever parsed out of the message, so one customer can never read another's order.
   */
  async recentOrders(who: {
    phoneDigits?: string | null;
    email?: string | null;
    orderNumber?: string | null;
  }): Promise<OrderFact[]> {
    if (!this.enabled) throw new Error('commerce disabled');
    const digits = (who.phoneDigits ?? '').replace(/\D/g, '');
    const email = (who.email ?? '').trim().toLowerCase();
    const wanted = (who.orderNumber ?? '').replace(/\D/g, '');
    if (email.length < 5 && digits.length < 8) return [];

    const body = await this.get<{ orders?: MedusaOrder[] }>('/admin/orders', {
      limit: '50',
      order: '-created_at',
      // Medusa cannot filter orders by phone/email server-side; `q` narrows it, the exact
      // match happens below.
      ...(email.length >= 5 ? { q: email } : {}),
      fields:
        'id,display_id,status,payment_status,fulfillment_status,total,currency_code,created_at,email,*shipping_address.phone,*customer.phone,*items.title,*items.quantity',
    });

    return (body.orders ?? [])
      .filter((o) => {
        const orderEmail = (o.email ?? '').trim().toLowerCase();
        if (email.length >= 5 && orderEmail === email) return true;
        const candidates = [o.shipping_address?.phone, o.customer?.phone]
          .map((p) => (p ?? '').replace(/\D/g, ''))
          .filter(Boolean);
        return digits.length >= 8 && candidates.some((p) => p.endsWith(digits) || digits.endsWith(p));
      })
      .slice(0, 3)
      .sort((a, b) =>
        wanted ? Number(String(b.display_id ?? '') === wanted) - Number(String(a.display_id ?? '') === wanted) : 0,
      )
      .map((o) => ({
        number: String(o.display_id ?? o.id ?? ''),
        status: o.status ?? 'unknown',
        paymentStatus: o.payment_status ?? 'unknown',
        fulfillmentStatus: o.fulfillment_status ?? 'unknown',
        // Medusa v2 returns money as a decimal in the currency's MAJOR unit - measured on the
        // live admin API: order #19 for hossam-majed@outlook.com comes back as total 56.5 for an
        // AED 56.50 order. Dividing by 100 here quoted "AED 0.56" to the customer; a QAR 180.93
        // order read "QAR 1.81" the same way. Never scale this value.
        // Medusa v2 amounts are MAJOR units; formatMajorUnits owns that rule (and its regression
        // test). Dividing by 100 here once read a QAR 180.93 order out as "QAR 1.81".
        total: formatMajorUnits(o.currency_code ?? this.currency, o.total),
        currency: (o.currency_code ?? this.currency).toLowerCase(),
        items: (o.items ?? []).map((i) => `${i.title ?? 'item'} x${i.quantity ?? 1}`),
        placedAt: (o.created_at ?? '').slice(0, 10),
        // True for the order the customer actually named, so the answer leads with it instead
        // of listing three and asking which one they meant.
        ...(wanted ? { matchesRequestedNumber: String(o.display_id ?? '') === wanted } : {}),
      }));
  }


  // ------------------------------------------------------- discovery (Phase 14)

  /**
   * Products the agent must never recommend: verification fixtures and Medusa's demo seeds.
   * They are still in this catalogue and they dominate the order table, so a raw
   * "top sellers by units" ranking would have recommended "Phase 2 Verification Product"
   * to a paying customer.
   */
  private static readonly TEST_PRODUCT =
    /\b(verification|verify|test\s*product|dummy|sample\s*product|medusa\s*(t-?shirt|shorts|sweatpants|sweatshirt|sweatpants))\b/i;

  /**
   * Curated best sellers, in a fixed order of honesty:
   *   1. a real Medusa collection named best-sellers/featured/popular (the owner's ranking),
   *   2. units actually sold in recent orders (fixtures and demo products excluded),
   *   3. the configured handle list (BEST_SELLER_HANDLES), for a shop with no sales history.
   * `source` is journaled, so nobody mistakes a hand-picked list for sales data.
   */
  async bestSellers(options?: { limit?: number }): Promise<ProductSearchResult & { source: BestSellerSource }> {
    if (!this.enabled) throw new Error('commerce disabled');
    const limit = Math.min(Math.max(options?.limit ?? 5, 1), 8);

    const fromCollection = await this.bestSellersFromCollection(limit).catch(() => []);
    if (fromCollection.length) return { products: fromCollection, source: 'collection' };

    const fromSales = await this.bestSellersFromSales(limit).catch(() => []);
    if (fromSales.length) return { products: fromSales, source: 'sales' };

    const fromConfig = await this.bestSellersFromConfig(limit).catch(() => []);
    if (fromConfig.length) return { products: fromConfig, source: 'config' };

    return { products: [], source: 'none' };
  }

  private async bestSellersFromCollection(limit: number): Promise<ProductFact[]> {
    const body = await this.get<{ collections?: Array<{ id?: string; title?: string; handle?: string }> }>(
      '/admin/collections',
      { limit: '50', fields: 'id,title,handle' },
    );
    const named = /best[\s-]?sell|bestseller|featured|popular/i;
    const collection = (body.collections ?? []).find((c) => named.test(c.handle ?? '') || named.test(c.title ?? ''));
    if (!collection?.id) return [];
    const res = await this.get<{ products?: MedusaProduct[] }>('/admin/products', {
      collection_id: collection.id,
      limit: String(limit),
      fields: PRODUCT_FIELDS,
    });
    return this.toProductFacts((res.products ?? []).filter((p) => p.status !== 'draft' && !CommerceService.TEST_PRODUCT.test(p.title ?? '')));
  }

  private async bestSellersFromSales(limit: number): Promise<ProductFact[]> {
    const orders = await this.get<{
      orders?: Array<{
        status?: string;
        items?: Array<{ product_id?: string; title?: string | null; quantity?: number }> | null;
      }>;
    }>('/admin/orders', {
      limit: '150',
      order: '-created_at',
      fields: 'id,status,*items.product_id,*items.title,*items.quantity',
    });

    const units = new Map<string, number>();
    for (const order of orders.orders ?? []) {
      if (order.status === 'canceled') continue;
      for (const item of order.items ?? []) {
        if (!item.product_id || CommerceService.TEST_PRODUCT.test(item.title ?? '')) continue;
        units.set(item.product_id, (units.get(item.product_id) ?? 0) + Number(item.quantity ?? 0));
      }
    }
    if (units.size === 0) return [];

    const rank = new Map([...units.entries()].sort((a, b) => b[1] - a[1]));
    const res = await this.get<{ products?: MedusaProduct[] }>('/admin/products', {
      limit: '100',
      fields: PRODUCT_FIELDS,
    });
    const byId = new Map((res.products ?? []).map((p) => [p.id, p]));
    const ordered = [...rank.keys()]
      .map((id) => byId.get(id))
      .filter((p): p is MedusaProduct => Boolean(p) && p!.status !== 'draft' && !CommerceService.TEST_PRODUCT.test(p!.title ?? ''));
    return this.toProductFacts(ordered.slice(0, limit));
  }

  private async bestSellersFromConfig(limit: number): Promise<ProductFact[]> {
    const handles = (this.config.bestSellerHandles ?? [])
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
      .slice(0, limit);
    if (handles.length === 0) return [];
    const res = await this.get<{ products?: MedusaProduct[] }>('/admin/products', { limit: '100', fields: PRODUCT_FIELDS });
    const byHandle = new Map((res.products ?? []).map((p) => [(p.handle ?? '').toLowerCase(), p]));
    const ordered = handles
      .map((h) => byHandle.get(h))
      .filter((p): p is MedusaProduct => Boolean(p) && p!.status !== 'draft');
    return this.toProductFacts(ordered);
  }

  /**
   * Products a live promotion actually applies to. No active promotion means an empty list -
   * the agent says there is no offer running rather than inventing a discount.
   */
  async offers(options?: { limit?: number }): Promise<ProductSearchResult & { source: string }> {
    if (!this.enabled) throw new Error('commerce disabled');
    const limit = Math.min(Math.max(options?.limit ?? 5, 1), 8);
    const body = await this.get<{
      promotions?: Array<{
        id?: string;
        code?: string;
        status?: string;
        application_method?: { target_rules?: Array<{ attribute?: string; values?: string[] }> | null } | null;
      }>;
    }>('/admin/promotions', {
      limit: '50',
      fields: 'id,code,status,application_method.target_rules.attribute,application_method.target_rules.values',
    });

    const live = (body.promotions ?? []).filter((p) => p.status === 'active');
    if (live.length === 0) return { products: [], source: 'none' };

    const productIds = new Set<string>();
    for (const promo of live) {
      for (const rule of promo.application_method?.target_rules ?? []) {
        if (!/product/i.test(rule.attribute ?? '')) continue;
        for (const value of rule.values ?? []) productIds.add(value);
      }
    }
    if (productIds.size === 0) return { products: [], source: 'none' };

    const res = await this.get<{ products?: MedusaProduct[] }>('/admin/products', { limit: '100', fields: PRODUCT_FIELDS });
    const discounted = (res.products ?? []).filter(
      (p) => p.id && productIds.has(p.id) && p.status !== 'draft' && !CommerceService.TEST_PRODUCT.test(p.title ?? ''),
    );
    return { products: await this.toProductFacts(discounted.slice(0, limit)), source: 'promotion' };
  }

  /**
   * Delivery and payment facts for the visitor's market, read live: the shipping options the
   * store actually offers and the payment providers enabled on the region. There is no
   * delivery-time field in Medusa, so the agent is told the options and asked never to quote
   * an ETA it was not given.
   */
  async policy(topic: 'delivery' | 'payment' | 'returns', market?: string | null): Promise<PolicyFact> {
    if (!this.enabled) throw new Error('commerce disabled');
    const wanted = (market ?? '').trim().toLowerCase();

    if (topic === 'returns') {
      // No returns policy is stored anywhere in the platform: say so instead of inventing one.
      return { topic, market: wanted || null, options: [], summary: '' };
    }

    if (topic === 'delivery') {
      const body = await this.get<{ shipping_options?: MedusaShippingOption[] }>('/admin/shipping-options', {
        limit: '50',
        fields: 'id,name,*prices',
      });
      const names = (body.shipping_options ?? [])
        .map((o) => o.name ?? '')
        .filter(Boolean);
      // Medusa names a region "United Arab Emirates" but the shipping option "Standard
      // Delivery — UAE", so match on aliases, not on the region name alone.
      const aliases = wanted ? [wanted, ...(MARKET_ALIASES[wanted] ?? [])] : [];
      const localised = names.filter((n) => aliases.some((a) => n.toLowerCase().includes(a)));
      const chosen = (localised.length ? localised : names).slice(0, 6);
      return {
        topic,
        market: wanted || null,
        options: chosen.map((name) => ({ name, price: null, currency: null })),
        summary: chosen.join(' · '),
      };
    }

    const body = await this.get<{ regions?: MedusaRegion[] }>('/admin/regions', {
      limit: '20',
      fields: 'id,name,currency_code,*payment_providers.id,*payment_providers.is_enabled',
    });
    const region = (body.regions ?? []).find((r) => wanted && (r.name ?? '').toLowerCase().includes(wanted)) ?? (body.regions ?? [])[0];
    // `pp_system_default` is Medusa's internal manual provider, not a customer-facing method.
    const providers = (region?.payment_providers ?? [])
      .filter((p) => p.is_enabled !== false && p.id && p.id !== 'pp_system_default')
      .map((p) => String(p.id));
    return {
      topic,
      market: region?.name ?? null,
      options: providers.map((id) => ({ name: id, price: null, currency: region?.currency_code ?? null })),
      summary: providers.join(' · '),
    };
  }

  /** Product rows -> cards. One projection, so every path shows the same real data. */
  private async toProductFacts(products: MedusaProduct[]): Promise<ProductFact[]> {
    const facts: ProductFact[] = [];
    for (const product of products) {
      const rows = (product.variants ?? []).filter((v) => v.id);
      const variant = rows[0];
      const price = this.priceFor(variant);
      const available = variant?.sku ? await this.availableFor(variant.sku) : null;
      // Phase 15: the card carries every purchasable variant, each with its own price and
      // stock, so the widget can open an in-chat size/qty picker instead of guessing one.
      const variants: ProductVariantFact[] = [];
      for (const row of rows.slice(0, 8)) {
        const rowPrice = this.priceFor(row);
        const rowAvailable = row === variant ? available : row.sku ? await this.availableFor(row.sku) : null;
        variants.push({
          id: String(row.id),
          title: row.title ?? 'Standard',
          price: rowPrice === null ? 'price on request' : `${this.currency.toUpperCase()} ${rowPrice.toFixed(2)}`,
          currency: this.currency,
          inStock: rowAvailable === null ? true : rowAvailable > 0,
          sku: row.sku ?? null,
        });
      }
      facts.push({
        title: product.title ?? '(untitled)',
        handle: product.handle ?? '',
        price: price === null ? 'price on request' : `${this.currency.toUpperCase()} ${price.toFixed(2)}`,
        currency: this.currency,
        inStock: available === null ? true : available > 0,
        sku: variant?.sku ?? null,
        variant: variant?.title ?? null,
        url: product.handle ? `${this.config.storefrontUrl ?? ''}/product/${product.handle}` : null,
        imageUrl: product.thumbnail ?? null,
        variantId: variant?.id ?? null,
        ...(variants.length ? { variants } : {}),
      });
    }
    return facts;
  }

  // ----------------------------------------------------------------- helpers

  /** Product words to try, best first: the caller's keywords, then single words. */
  private searchTerms(query: string): string[] {
    const cleaned = (query ?? '').trim();
    if (!cleaned) return [];
    const terms = [this.canonicalProductWords(cleaned)];
    const words = cleaned
      .split(/[^\p{L}\p{N}]+/u)
      .map((w) => w.trim())
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w.toLowerCase()));
    const unique = [...new Set(words)].sort((a, b) => b.length - a.length).slice(0, 4);
    return [...new Set([...terms, ...unique.map((w) => this.canonicalProductWords(w))])].slice(0, 5);
  }

  /**
   * Speech-to-text writes the brand phonetically: the customer says "Oudy" and whisper writes
   * "Audi", so the catalogue search finds nothing and the agent used to hand the chat to a human.
   * The catalogue itself is not going to carry those misspellings, so they are mapped here.
   */
  private canonicalProductWords(text: string): string {
    const mapped = text
      .replace(/\b(audi|odie|odi|oudi|oodi|oody|audy|al\s*oudi)\b/gi, 'oudy')
      .replace(/\b(aero?\s*sol|erozol|air\s*sol)\b/gi, 'aerosol')
      .replace(/\b(deff?user|diffusor|diffus[a-z]*)\b/gi, 'diffuser')
      .replace(/\b(humidif+ier|humedifier)\b/gi, 'humidifier')
      .replace(/\b(fabric\s*sprey|fabrik\s*spray)\b/gi, 'fabric spray')
      // Arabic product nouns, so a customer writing only Arabic still reaches the English
      // catalogue instead of being told the product does not exist.
      .replace(/(جهاز|اجهزه|أجهزة|ديفيوزر|دفيوزر)\s*(تعطير|تعطيري)?/g, 'diffuser')
      .replace(/(بخاخ|سبراي|سبريه)\s*(اقمشه|أقمشة|قماش)?/g, 'fabric spray')
      .replace(/(زيت|زيوت)\s*(عطري|عطرية|عطر)?/g, 'aroma oil')
      .replace(/(عطر|عطور)(?!ي)/g, 'perfume')
      .replace(/(شمعه|شموع)/g, 'candle')
      .replace(/(هديه|هدايا)/g, 'gift set');
    // "diffusers" matches nothing in Medusa's literal `q` search; the singular does.
    return mapped
      .split(/\s+/)
      .map((word) => (/^[a-z]+$/i.test(word) && word.length > 4 ? singularize(word) : word))
      .join(' ');
  }

  private priceFor(variant: MedusaVariant | undefined): number | null {
    const prices = variant?.prices ?? [];
    const match = prices.find((p) => (p.currency_code ?? '').toLowerCase() === this.currency);
    if (match && typeof match.amount === 'number') return match.amount;
    const fallback = prices.find((p) => typeof p.amount === 'number');
    return typeof fallback?.amount === 'number' ? fallback.amount : null;
  }

  /** Stock lives on inventory items in Medusa v2, not on the variant row. */
  private async availableFor(sku: string): Promise<number | null> {
    try {
      const body = await this.get<{
        inventory_items?: Array<{ location_levels?: Array<{ available_quantity?: number }> }>;
      }>('/admin/inventory-items', { sku, limit: '1' });
      const levels = body.inventory_items?.[0]?.location_levels ?? [];
      return levels.reduce((sum, l) => sum + (l.available_quantity ?? 0), 0);
    } catch {
      // Unknown stock must not be reported as "out of stock".
      return null;
    }
  }

  private async get<T>(path: string, params: Record<string, string>): Promise<T> {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const res = await fetch(url, {
      headers: { authorization: this.authHeader as string },
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`Medusa ${path} -> ${res.status}`);
    return (await res.json()) as T;
  }
}
