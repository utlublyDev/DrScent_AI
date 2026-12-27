-- Phase 2: identity model for WhatsApp senders (PHONE vs privacy id).
-- Hand-written because `prisma migrate dev` is interactive-only here and because
-- the new non-null column needs a backfill from the Phase 1 lookup key.

CREATE TYPE "IdentityKind" AS ENUM ('PHONE', 'LID', 'GROUP', 'BROADCAST', 'UNKNOWN');

DROP INDEX "Customer_tenantId_normalizedPhone_key";

ALTER TABLE "Customer"
  ADD COLUMN "identityKey" VARCHAR(64),
  ADD COLUMN "identityKind" "IdentityKind" NOT NULL DEFAULT 'PHONE',
  ALTER COLUMN "normalizedPhone" DROP NOT NULL;

-- Backfill: Phase 1 keyed customers by normalized phone.
UPDATE "Customer" SET "identityKey" = "normalizedPhone" WHERE "identityKey" IS NULL;

ALTER TABLE "Customer" ALTER COLUMN "identityKey" SET NOT NULL;

CREATE INDEX "Customer_tenantId_normalizedPhone_idx" ON "Customer"("tenantId", "normalizedPhone");
CREATE UNIQUE INDEX "Customer_tenantId_identityKey_key" ON "Customer"("tenantId", "identityKey");
