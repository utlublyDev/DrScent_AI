-- Phase 12: the website becomes a second channel into the same agent.
--
-- Hand-written (Prisma 7's `migrate dev` is interactive-only in a non-TTY) and idempotent:
-- every statement can be replayed against a database that already has it.
--
--   * Channel { WHATSAPP WEB } on Conversation and Message, defaulting to WHATSAPP so
--     every existing row and every WhatsApp code path is untouched.
--   * IdentityKind.WEB for anonymous website visitors ("web:<uuid>", PENDING).
--   * WebSession - the bearer-token session the storefront widget holds (hash only).
--   * Message.metadata - product cards / quick-reply chips the widget renders.
--   * PhoneChallenge - one-time code proving a visitor owns a known WhatsApp number.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'Channel') THEN
    CREATE TYPE "Channel" AS ENUM ('WHATSAPP', 'WEB');
  END IF;
END $$;

ALTER TYPE "IdentityKind" ADD VALUE IF NOT EXISTS 'WEB';

ALTER TABLE "Conversation" ADD COLUMN IF NOT EXISTS "channel" "Channel" NOT NULL DEFAULT 'WHATSAPP';
ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "channel" "Channel" NOT NULL DEFAULT 'WHATSAPP';
ALTER TABLE "Message" ADD COLUMN IF NOT EXISTS "metadata" JSONB;

CREATE INDEX IF NOT EXISTS "Conversation_tenantId_channel_status_idx"
  ON "Conversation"("tenantId", "channel", "status");
CREATE INDEX IF NOT EXISTS "Message_tenantId_channel_createdAt_idx"
  ON "Message"("tenantId", "channel", "createdAt");

CREATE TABLE IF NOT EXISTS "WebSession" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "customerId" UUID,
    "conversationId" UUID,
    "tokenHash" VARCHAR(128) NOT NULL,
    "locale" VARCHAR(8) NOT NULL DEFAULT 'en',
    "market" VARCHAR(8),
    "cartId" VARCHAR(128),
    "pageContext" JSONB,
    "userAgent" VARCHAR(256),
    "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "revokedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "WebSession_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX IF NOT EXISTS "WebSession_tokenHash_key" ON "WebSession"("tokenHash");
CREATE INDEX IF NOT EXISTS "WebSession_tenantId_lastSeenAt_idx" ON "WebSession"("tenantId", "lastSeenAt");
CREATE INDEX IF NOT EXISTS "WebSession_expiresAt_idx" ON "WebSession"("expiresAt");

CREATE TABLE IF NOT EXISTS "PhoneChallenge" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "webSessionId" UUID NOT NULL,
    "phoneCustomerId" UUID NOT NULL,
    "phoneDigits" VARCHAR(20) NOT NULL,
    "codeHash" VARCHAR(128) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PhoneChallenge_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "PhoneChallenge_tenantId_webSessionId_createdAt_idx"
  ON "PhoneChallenge"("tenantId", "webSessionId", "createdAt");
CREATE INDEX IF NOT EXISTS "PhoneChallenge_expiresAt_idx" ON "PhoneChallenge"("expiresAt");

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'WebSession_tenantId_fkey') THEN
    ALTER TABLE "WebSession" ADD CONSTRAINT "WebSession_tenantId_fkey"
      FOREIGN KEY ("tenantId") REFERENCES "Tenant"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'WebSession_customerId_fkey') THEN
    ALTER TABLE "WebSession" ADD CONSTRAINT "WebSession_customerId_fkey"
      FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'WebSession_conversationId_fkey') THEN
    ALTER TABLE "WebSession" ADD CONSTRAINT "WebSession_conversationId_fkey"
      FOREIGN KEY ("conversationId") REFERENCES "Conversation"("id") ON DELETE SET NULL ON UPDATE CASCADE;
  END IF;
END $$;
