import { Annotation } from '@langchain/langgraph';
import { z } from 'zod';
import type { BusinessFacts } from './tools';
import type { TurnPlan } from './plan';

/** Intents the supervisor is allowed to recognise. Anything else is `other`. */
export const INTENTS = [
  'greeting',
  'general_question',
  'order_status',
  'product_question',
  'policy_question',
  'complaint',
  'refund_request',
  'human_request',
  'other',
] as const;
export type Intent = (typeof INTENTS)[number];

/** What the agent decided to do - stored on the conversation and shown to humans. */
export const DECISIONS = ['answer', 'escalate'] as const;
export type Decision = (typeof DECISIONS)[number];

export interface AgentMessage {
  role: 'customer' | 'agent' | 'human';
  content: string;
  at: string;
  /**
   * Where the turn came from. `null`/absent means this conversation; "whatsapp"/"web"
   * marks a recalled turn from the customer's other channel (Phase 12 cross-channel recall).
   */
  via?: 'whatsapp' | 'web' | null;
}

/** Which front door this request arrived through. Mirrors the Prisma `Channel` enum. */
export type AgentChannel = 'WHATSAPP' | 'WEB';

/**
 * What the visitor is looking at, derived by the backend from the web session (never from
 * the request body at reply time). It is context for the model only - it can never change
 * a price, a stock level or an order.
 */
export interface PageContext {
  path?: string;
  productHandle?: string;
  cartId?: string;
  market?: string;
  currency?: string;
}

export interface CustomerContext {
  customerId: string;
  displayName: string | null;
  /** Only ACTIVE customers get automatic replies. */
  verified: boolean;
  preferredLanguage: 'ar' | 'en';
  tags: string[];
  totalConversations: number;
  lastInteractionAt: string | null;
  /**
   * Backend-derived phone digits (never taken from the message text). Order lookups use
   * this and nothing else, so a customer can only ever read their own orders.
   */
  phoneDigits?: string | null;
  /** Email on file; only trustworthy together with `emailVerified`. */
  email?: string | null;
  /** True only after the customer proved ownership with an emailed OTP (backend check). */
  emailVerified: boolean;
}

export interface AgentRequest {
  tenantId: string;
  conversationId: string;
  /** The message being answered (already persisted by the inbound pipeline). */
  message: string;
  language: string;
  customer: CustomerContext;
  /** Recent turns, oldest first, already trimmed by the caller. */
  history: AgentMessage[];
  /** Tools the platform can actually execute in this phase (names only). */
  availableTools: string[];
  /** Transport the reply will be delivered on. Absent means WhatsApp (Phase 1-11 behaviour). */
  channel?: AgentChannel;
  /** Backend-derived website context; only set for WEB conversations. */
  pageContext?: PageContext;
}

export interface Classification {
  intent: Intent;
  /** ISO 639-1 code of the customer's latest message (ar, en, ru, fr...). */
  language: string;
  confidence: number;
  /** Facts the agent would need but cannot verify from tools -> escalate. */
  requiresBusinessData: boolean;
  requiresHuman: boolean;
  reason: string;
  /**
   * Product words in ENGLISH for the catalogue search (the store titles are English even
   * when the customer writes Arabic). Empty when the message is not about a product.
   */
  searchQuery?: string;
}

/**
 * A product the agent may show as a card. Built only from a verified ProductFact, so a card
 * can never contain a price or an image the store did not return.
 */
export interface ProductCard {
  title: string;
  handle: string;
  price: string;
  currency: string;
  imageUrl: string | null;
  variantId: string | null;
  url: string | null;
  inStock: boolean;
  /** All purchasable variants (Phase 15): the widget shows a picker when there is more than one. */
  variants?: Array<{ id: string; title: string; price: string; amount?: number | null; currency: string; inStock: boolean; sku: string | null }>;
}

export interface AgentResult {
  decision: Decision;
  intent: Intent;
  confidence: number;
  language: string;
  reply: string;
  escalationReason: string | null;
  /** What the tool actually returned this turn (0 = none / no tool ran). */
  factCount?: number;
  factsKind?: 'products' | 'orders' | 'policy' | 'knowledge';
  /** Which rule routed this turn, and where products came from ("collection"/"sales"/"config"). */
  planReason?: string;
  /** Renderable product cards (web channel). Absent for WhatsApp: the transport is text. */
  cards?: ProductCard[];
  /** Suggested quick replies. Deterministic copy, never model-written. */
  chips?: string[];
  /**
   * What answered a policy question (Phase 15), journalled with the decision: the fee,
   * free-over threshold, ETA window, COD switch and methods that were actually quoted.
   */
  policy?: {
    topic: 'delivery' | 'payment' | 'returns';
    market: string | null;
    source: string | null;
    fee: number | null;
    freeOver: number | null;
    eta: { minDays: number; maxDays: number } | null;
    cod: { available: boolean; fee: number | null } | null;
    methods: string[];
  };
  /**
   * Phase 16: what knowledge retrieval returned this turn, journalled with the decision -
   * the chunk ids, sources, scores and any conflict with the approved policy.
   */
  knowledge?: {
    query: string;
    locale: string;
    localeUsed: string;
    fallbackToEnglish: boolean;
    topK: number;
    threshold: number;
    citations: Array<{
      id: string;
      source: string;
      kind?: string | null;
      title?: string | null;
      url?: string | null;
      page?: number | null;
      printedPage?: number | null;
      locale: string;
      score: number;
      vectorScore?: number | null;
      keywordScore?: number | null;
      productHandle?: string | null;
    }>;
    conflicts: Array<{ field: string; policy: string; copy: string; chunkId?: string | null; source?: string | null }>;
  };
  /** Model calls made, for cost/latency reporting. */
  usage: { calls: number; promptTokens: number; completionTokens: number };
  latencyMs: number;
  model: string;
}

export const classificationSchema = z.object({
  intent: z.enum(INTENTS),
  // The classifier reports the language of the customer's message; the graph normalises it
  // to an ISO code so any language (not just Arabic/English) is accepted.
  language: z.string().min(2).max(12),
  confidence: z.number().min(0).max(1),
  requiresBusinessData: z.boolean(),
  requiresHuman: z.boolean(),
  reason: z.string().max(280),
  searchQuery: z.string().max(120).optional(),
});

/**
 * Graph state. Kept to plain data on purpose: the API owns persistence, the graph
 * only reasons over what it was given.
 */
export const AgentStateAnnotation = Annotation.Root({
  request: Annotation<AgentRequest>({ reducer: (_a, b) => b }),
  classification: Annotation<Classification | null>({ reducer: (_a, b) => b, default: () => null }),
  /** Deterministic routing decision, made before any model call (Phase 14). */
  plan: Annotation<TurnPlan | null>({ reducer: (_a, b) => b, default: () => null }),
  /** Verified facts a business tool returned for this turn (null = no tool ran). */
  facts: Annotation<BusinessFacts | null>({ reducer: (_a, b) => b, default: () => null }),
  security: Annotation<{ verdict: 'allow' | 'suspicious'; reasons: string[] } | null>({
    reducer: (_a, b) => b,
    default: () => null,
  }),
  decision: Annotation<Decision | null>({ reducer: (_a, b) => b, default: () => null }),
  reply: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  escalationReason: Annotation<string | null>({ reducer: (_a, b) => b, default: () => null }),
  // Each node returns the accumulated totals, so the latest value wins.
  usage: Annotation<{ calls: number; promptTokens: number; completionTokens: number }>({
    reducer: (_a, b) => b,
    default: () => ({ calls: 0, promptTokens: 0, completionTokens: 0 }),
  }),
});

export type AgentState = typeof AgentStateAnnotation.State;
