/**
 * Business tools the supervisor may call.
 *
 * The graph never talks to a commerce backend itself: the API injects functions here and
 * the graph only reasons over the facts they return. That keeps `packages/ai` free of
 * Prisma/HTTP and makes "the model cannot invent a price" structural - if a fact is not
 * in this shape, the answer node escalates instead of guessing.
 */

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

export interface BusinessFacts {
  kind: 'products' | 'orders';
  currency: string;
  products?: ProductFact[];
  orders?: OrderFact[];
  /** The lookup ran and found nothing - the agent must say so, never invent a substitute. */
  empty: boolean;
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
}
