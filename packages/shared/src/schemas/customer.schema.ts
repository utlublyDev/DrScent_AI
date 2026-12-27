import { z } from 'zod';

export const customerStatusSchema = z.enum(['ACTIVE', 'BLOCKED', 'PENDING']);

export const createCustomerSchema = z.object({
  /** Raw phone as typed by an admin; normalized server-side. */
  phoneNumber: z.string().min(4).max(32),
  fullName: z.string().min(1).max(160).optional(),
  email: z.email().max(254).optional(),
  preferredLanguage: z.enum(['ar', 'en']).default('ar'),
  tags: z.array(z.string().min(1).max(32)).max(20).default([]),
});

export type CreateCustomerInput = z.infer<typeof createCustomerSchema>;

export const listCustomersQuerySchema = z.object({
  search: z.string().max(120).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});

/** Route params for anything addressed by customer id. */
export const customerIdParamSchema = z.object({ customerId: z.uuid() });

/** A human confirms that this WhatsApp identity belongs to a real customer. */
export const verifyCustomerSchema = z.object({
  note: z.string().max(500).optional(),
  /** Optional phone number to confirm/replace the identity against. */
  phoneNumber: z.string().min(4).max(32).optional(),
});

export type VerifyCustomerInput = z.infer<typeof verifyCustomerSchema>;

/**
 * Fold an unverified identity (typically an @lid privacy id) into a verified
 * customer. Conversations, messages, memories and preferences move over.
 */
export const mergeCustomerSchema = z.object({
  sourceCustomerId: z.uuid(),
  reason: z.string().max(500).optional(),
});

export type MergeCustomerInput = z.infer<typeof mergeCustomerSchema>;

export const paginationSchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(25),
  cursor: z.uuid().optional(),
});

export const conversationIdParamSchema = z.object({ conversationId: z.uuid() });

/**
 * A human colleague replying through the API, on whichever channel the conversation lives.
 * Phase 12 adds this so customer service can answer website chats before the dashboard exists.
 */
export const humanReplySchema = z.object({
  text: z.string().trim().min(1).max(4000),
  /** Optional platform user id, credited in the audit trail. */
  senderUserId: z.uuid().optional(),
});

export type HumanReplyInput = z.infer<typeof humanReplySchema>;
