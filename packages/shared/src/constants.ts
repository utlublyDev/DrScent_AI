/** Cross-cutting enums shared by API, agents and the admin UI. */

export const CONVERSATION_STATUS = [
  'NEW',
  'AI_ACTIVE',
  'WAITING_FOR_CUSTOMER',
  'WAITING_FOR_HUMAN',
  'HUMAN_ACTIVE',
  'RESOLVED',
  'CLOSED',
] as const;
export type ConversationStatus = (typeof CONVERSATION_STATUS)[number];

/** Statuses in which the AI is allowed to answer automatically. */
export const AI_ANSWER_ALLOWED: ReadonlySet<ConversationStatus> = new Set([
  'NEW',
  'AI_ACTIVE',
  'WAITING_FOR_CUSTOMER',
  'WAITING_FOR_HUMAN',
] as const);

export const SUPPORTED_LANGUAGES = ['ar', 'en'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const TOOL_RISK = {
  get_customer_profile: 'READ',
  get_customer_orders: 'READ',
  get_order_status: 'READ',
  search_products: 'READ',
  search_company_knowledge: 'READ',
  update_customer_preferences: 'WRITE',
  create_support_ticket: 'WRITE',
  request_order_cancellation: 'SENSITIVE',
  request_refund: 'SENSITIVE',
} as const;
export type ToolRisk = (typeof TOOL_RISK)[keyof typeof TOOL_RISK];

export const DEFAULT_COUNTRY_CODE = '971';
