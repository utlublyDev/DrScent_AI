import { z } from 'zod';

/**
 * Phase 12 - the public website chat.
 *
 * These payloads come from a browser, so every field is bounded and nothing identity-bearing
 * is accepted: no tenant id, no customer id, no email, no "verified" flag. The session bearer
 * token is the only credential, and the backend derives tenant/customer/conversation from it.
 */

export const webchatLocaleSchema = z.enum(['ar', 'en']);

/**
 * What page the visitor is on. Context only: it may shape the answer's wording, and can never
 * change a price, a stock level or an order. The API re-reads it from the session row when the
 * agent runs, so a client cannot rewrite history by posting new context later.
 */
export const webchatPageContextSchema = z.object({
  path: z.string().max(200).optional(),
  productHandle: z.string().max(120).optional(),
  cartId: z.string().max(128).optional(),
  market: z.string().max(8).optional(),
  currency: z.string().length(3).optional(),
});

export type WebchatPageContext = z.infer<typeof webchatPageContextSchema>;

/** POST /api/v1/webchat/session - create with no token, or resume with one. */
export const webchatSessionSchema = z.object({
  /** Present = resume. An unknown/expired token simply mints a fresh session. */
  token: z.string().min(20).max(128).optional(),
  locale: webchatLocaleSchema.default('en'),
  market: z.string().max(8).optional(),
  cartId: z.string().max(128).optional(),
  pageContext: webchatPageContextSchema.optional(),
});

export type WebchatSessionInput = z.infer<typeof webchatSessionSchema>;

/** POST /api/v1/webchat/messages */
export const webchatMessageSchema = z.object({
  /** Client-generated UUID: the idempotency key for a retried send. */
  clientMessageId: z.uuid(),
  text: z.string().trim().min(1).max(2000),
  pageContext: webchatPageContextSchema.optional(),
});

export type WebchatMessageInput = z.infer<typeof webchatMessageSchema>;

/** POST /api/v1/webchat/verify/email - start the email OTP for order access. */
export const webchatEmailStartSchema = z.object({ email: z.email().max(254) });
export type WebchatEmailStartInput = z.infer<typeof webchatEmailStartSchema>;

/** Confirmation codes are always six digits; anything else is not a code. */
export const webchatCodeSchema = z.object({ code: z.string().regex(/^\d{6}$/, 'code must be 6 digits') });
export type WebchatCodeInput = z.infer<typeof webchatCodeSchema>;

/** POST /api/v1/webchat/link/phone - prove a WhatsApp number and fold this session into it. */
export const webchatPhoneStartSchema = z.object({ phoneNumber: z.string().min(4).max(32) });
export type WebchatPhoneStartInput = z.infer<typeof webchatPhoneStartSchema>;

/** GET /api/v1/webchat/stream - EventSource cannot send headers, so the token rides the query. */
export const webchatStreamQuerySchema = z.object({
  token: z.string().min(20).max(128),
  /** Resume after this message id (the widget reconnects with the last id it rendered). */
  after: z.uuid().optional(),
});
