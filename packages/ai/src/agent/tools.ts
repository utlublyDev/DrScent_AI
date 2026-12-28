/**
 * Business tools the supervisor may call.
 *
 * The graph never talks to a commerce backend itself: the API injects functions here and
 * the graph only reasons over the facts they return. That keeps `packages/ai` free of
 * Prisma/HTTP and makes "the model cannot invent a price" structural - if a fact is not
 * in this shape, the answer node escalates instead of guessing.
 */

/** One purchasable option of a product (size, scent, colour) - real rows from the store. */
export interface ProductVariantFact {
  id: string;
  /** Option name as the store names it ("50 ml", "S / Black"). */
  title: string;
  /** Formatted for the customer, e.g. "AED 19.95". */
  price: string;
  /** Numeric price in the market currency, so the widget can show a live qty total. */
  amount?: number | null;
  currency: string;
  inStock: boolean;
  sku: string | null;
}

export interface ProductFact {
  title: string;
  handle: string;
  /** Formatted for the customer, e.g. "AED 19.95". */
  price: string;
  currency: string;
  inStock: boolean;
  sku: string | null;
  variant: string | null;
  /** Public product URL, when the store exposes one. */
  url: string | null;
  /** Product thumbnail from the store; the web widget renders it as a card image. */
  imageUrl?: string | null;
  /** Medusa variant id, so the widget can deep-link straight to the right variant. */
  variantId?: string | null;
  /**
   * Every purchasable variant, in store order (Phase 15). A card with more than one entry
   * opens an in-chat picker so the shopper chooses the size/scent and quantity before the
   * line is created; a single-variant card adds straight to the cart.
   */
  variants?: ProductVariantFact[];
}

export interface OrderFact {
  number: string;
  status: string;
  paymentStatus: string;
  fulfillmentStatus: string;
  total: string;
  currency: string;
  items: string[];
  placedAt: string;
  /** True when this is the order the customer named ("order 19"), so the answer leads with it. */
  matchesRequestedNumber?: boolean;
}

/**
 * What the store says about delivery and payment for one market. Read live from Medusa's
 * shipping options, region payment providers and the region's `metadata.delivery` block
 * (free-delivery threshold, ETA window, COD switch + fee) - the agent may quote these
 * numbers and may not invent a delivery time or a payment method that is not here.
 */
export interface PolicyFact {
  topic: 'delivery' | 'payment' | 'returns';
  /** ISO country / market name being answered, when known. */
  market: string | null;
  /** Region display name as Medusa stores it ("United Arab Emirates"). */
  marketName?: string | null;
  options: Array<{ name: string; price: string | null; currency: string | null }>;
  /** What the storefront actually offers, in the customer's language, built from `options`. */
  summary: string;
  /** Delivery fee the paid shipping option really charges in this market. */
  fee?: { amount: number; formatted: string; currency: string } | null;
  /** Goods value from which delivery is free (region metadata `delivery.free_over`). */
  freeOver?: { amount: number; formatted: string; currency: string } | null;
  /** Delivery window in business days (region metadata `delivery.eta_*` or the option type). */
  eta?: { minDays: number; maxDays: number } | null;
  /** Approved in-city promise (Phase 16): hours + the cities it covers (owner policy). */
  inCity?: string[] | null;
  inCityEtaHours?: number | null;
  /** Approved remote-area window in hours (owner policy). */
  remoteEtaMinHours?: number | null;
  remoteEtaMaxHours?: number | null;
  /** Approved device warranty in months (region metadata `policy.warranty_months`). */
  warrantyMonths?: number | null;
  /** Cash on delivery: the region's manual provider + the `delivery.cod` / `cod_fee` config. */
  cod?: { available: boolean; fee: { amount: number; formatted: string } | null } | null;
  /** Payment methods truly enabled on the region, in customer words ("Cash on delivery"). */
  methods?: string[];
  /** Which Medusa config answered this - journalled so a claim can be traced. */
  source?: string;
}

export interface BusinessFacts {
  kind: 'products' | 'orders' | 'policy' | 'knowledge';
  policy?: PolicyFact;
  /** Phase 16: retrieved knowledge chunks (rides along with product facts on combined questions). */
  knowledge?: KnowledgeSearchResult;
  currency: string;
  products?: ProductFact[];
  orders?: OrderFact[];
  /** The lookup ran and found nothing - the agent must say so, never invent a substitute. */
  empty: boolean;
  /** Where the products came from ("collection" / "sales" / "config" / "promotion"), journalled. */
  source?: string;
  /** One line the answer must respect (e.g. "no offers are running, these are best sellers"). */
  note?: string;
  /**
   * Set when the customer's words were matched phonetically to a catalogue term
   * ("Audi fabric spray" -> "oudy"). The answer may confirm the correction out loud.
   */
  interpretedAs?: string;
}

export interface ProductSearchResult {
  products: ProductFact[];
  /** The catalogue term the query was normalised to, when it differed from what was asked. */
  interpretedAs?: string;
}

/**
 * One retrieved knowledge chunk (Phase 16) with its provenance. Produced by the API's
 * knowledge module from the tenant's Qdrant collection; the graph only reasons over it.
 */
export interface KnowledgeCitation {
  id: string;
  /** 'website' | 'catalog_pdf' */
  source: string;
  kind?: string | null;
  title?: string | null;
  url?: string | null;
  /** PDF page number when the chunk comes from the catalog. */
  page?: number | null;
  printedPage?: number | null;
  locale: string;
  /** Fused hybrid score (0..1): dense vector + BM25 keyword, reciprocal-rank fusion. */
  score: number;
  vectorScore?: number | null;
  keywordScore?: number | null;
  productHandle?: string | null;
  text: string;
}

/** A conflict between retrieved copy and the approved policy config (higher source wins). */
export interface KnowledgeConflict {
  field: string;
  policy: string;
  copy: string;
  chunkId?: string | null;
  source?: string | null;
}

export interface KnowledgeSearchResult {
  query: string;
  locale: string;
  /** Locale the accepted chunks actually carry (ar first; en on fallback). */
  localeUsed: string;
  fallbackToEnglish: boolean;
  topK: number;
  threshold: number;
  chunks: KnowledgeCitation[];
  /** Below threshold / nothing relevant: no facts, the agent must ask - never invent. */
  empty: boolean;
  conflicts?: KnowledgeConflict[];
}

/** Retrieval tool the graph may call for product/spec/policy knowledge (Phase 16). */
export interface KnowledgeTools {
  knowledgeSearch(input: { query: string; locale: string; tenantId: string; productHandle?: string | null }): Promise<KnowledgeSearchResult>;
}

export interface CommerceTools {
  searchProducts(query: string): Promise<ProductSearchResult>;
  /**
   * Orders for one customer. The identity pair is derived by the backend (verified email
   * first, then the WhatsApp phone) - never parsed out of the message.
   *
   * `orderNumber` is what the customer typed ("order 19", "#19", "طلبي رقم ١٩"). It is only a
   * hint for which of THEIR orders to talk about - the identity filter still decides whose
   * orders are visible, so a number can never reach another customer's order.
   */
  recentOrders(who: {
    phoneDigits?: string | null;
    email?: string | null;
    orderNumber?: string | null;
  }): Promise<OrderFact[]>;
  /**
   * Curated best sellers (Phase 14, Fix A). Precedence is fixed and honest:
   * a Medusa `best-sellers` collection, else top sellers by real order quantity,
   * else the configured handle list. Returns `source` so the journal records which
   * one answered - the agent never presents a hand-picked list as sales data.
   */
  bestSellers?(options?: { limit?: number }): Promise<ProductSearchResult & { source: BestSellerSource }>;
  /**
   * Products with a price the customer actually pays less than the catalogue price for.
   * No live promotion means an empty list, never an invented discount.
   */
  offers?(options?: { limit?: number }): Promise<ProductSearchResult & { source: string }>;
  /** Delivery / payment / returns facts for the visitor's market. */
  policy?(topic: 'delivery' | 'payment' | 'returns', market?: string | null): Promise<PolicyFact>;
}

export type BestSellerSource = 'collection' | 'sales' | 'config' | 'none';
