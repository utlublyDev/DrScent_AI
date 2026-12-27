import { z } from 'zod';

/** Loose on purpose: WAHA engines differ, so unknown keys are preserved, not rejected. */
export const wahaEventEnvelopeSchema = z.object({
  id: z.string().optional(),
  timestamp: z.union([z.number(), z.string()]).optional(),
  event: z.string(),
  session: z.string(),
  // WAHA sends nulls and empty objects here depending on engine/state - measured:
  // `me: { "": null }` on session-level events. Rejecting those loses real events.
  engine: z.string().nullish(),
  metadata: z.record(z.string(), z.unknown()).nullish(),
  me: z.object({ id: z.string().nullish(), pushName: z.string().nullish() }).nullish(),
  payload: z
    .record(z.string(), z.unknown())
    .nullish()
    .transform((v) => v ?? {}),
  environment: z.record(z.string(), z.unknown()).nullish(),
});

export const wahaMessageSchema = z.object({
  id: z.string(),
  timestamp: z.union([z.number(), z.string()]).optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  fromMe: z.boolean().optional(),
  participant: z.string().optional(),
  body: z.string().nullish(),
  hasMedia: z.boolean().optional(),
  type: z.string().optional(),
  ack: z.number().nullish(),
  media: z
    .object({
      url: z.string().nullish(),
      mimetype: z.string().nullish(),
      filename: z.string().nullish(),
      error: z.unknown().nullish(),
    })
    .nullish(),
});

export const wahaSessionStatusSchema = z.object({
  payload: z.object({
    name: z.string().optional(),
    status: z.string(),
    data: z.unknown().optional(),
  }),
});

export const wahaSessionSchema = z.object({
  name: z.string(),
  status: z.string(),
  me: z
    .object({ id: z.string().nullish(), pushName: z.string().nullish() })
    .nullish(),
});

// WEBJS answers /api/sendText with the raw WWebJS message object, where the id is
// an OBJECT (measured: {fromMe, remote, id, _serialized}) - not the string that the
// docs show for other engines. Dropping it meant outbound rows had no provider id,
// so the echo of our own message could not be deduplicated.
const wahaMessageIdSchema = z.union([
  z.string(),
  z.object({
    _serialized: z.string().nullish(),
    id: z.string().nullish(),
    remote: z.string().nullish(),
    fromMe: z.boolean().nullish(),
  }),
]);

export const wahaSendResponseSchema = z.object({
  id: wahaMessageIdSchema.nullish(),
  timestamp: z.union([z.number(), z.string()]).nullish(),
  t: z.union([z.number(), z.string()]).nullish(),
  /**
   * NOWEB answers with the raw Baileys message result instead of an `id`:
   * { key: { remoteJid, fromMe, id }, message, messageTimestamp, status }
   * (measured on 2026.11.1). Without this the outbound row had a NULL external id,
   * so the WhatsApp echo of our own reply could not be recognised and was misread
   * as a human takeover.
   */
  key: z
    .object({
      remoteJid: z.string().nullish(),
      fromMe: z.boolean().nullish(),
      id: z.string().nullish(),
    })
    .nullish(),
  messageTimestamp: z.union([z.number(), z.string()]).nullish(),
  _data: z.unknown().optional(),
});

export type WahaEventEnvelope = z.infer<typeof wahaEventEnvelopeSchema>;
export type WahaMessage = z.infer<typeof wahaMessageSchema>;
