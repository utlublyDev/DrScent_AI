import { Injectable, Logger } from '@nestjs/common';
import type { CommerceTools, OrderFact, ProductFact } from '@drscent/ai';
import { formatMajorUnits } from '@drscent/shared';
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
  variants?: MedusaVariant[] | null;
}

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

    const facts: ProductFact[] = [];
    for (const product of products) {
      const variant = (product.variants ?? [])[0];
      const price = this.priceFor(variant);
      const available = variant?.sku ? await this.availableFor(variant.sku) : null;
      facts.push({
        title: product.title ?? '(untitled)',
        handle: product.handle ?? '',
        price: price === null ? 'price on request' : `${this.currency.toUpperCase()} ${price.toFixed(2)}`,
        currency: this.currency,
        inStock: available === null ? true : available > 0,
        sku: variant?.sku ?? null,
        variant: variant?.title ?? null,
        url: product.handle ? `${this.config.storefrontUrl ?? ''}/product/${product.handle}`.replace(/^\/product/, '/product') : null,
        imageUrl: product.thumbnail ?? null,
        variantId: variant?.id ?? null,
      });
    }
    return { products: facts, ...(interpretedAs ? { interpretedAs } : {}) };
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
    return text
      .replace(/\b(audi|odie|odi|oudi|oodi|oody|audy|al\s*oudi)\b/gi, 'oudy')
      .replace(/\b(aero?\s*sol|erozol|air\s*sol)\b/gi, 'aerosol')
      .replace(/\b(deff?user|diffusor)\b/gi, 'diffuser')
      .replace(/\b(humidif+ier|humedifier)\b/gi, 'humidifier')
      .replace(/\b(fabric\s*sprey|fabrik\s*spray)\b/gi, 'fabric spray');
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
