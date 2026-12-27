-- Hand-written migration (Prisma 7's `migrate dev` is interactive-only in a non-TTY).
-- Adds the email-verification state and its challenge table.
ALTER TABLE "Customer" ADD COLUMN IF NOT EXISTS "emailVerifiedAt" TIMESTAMP(3);

CREATE TABLE IF NOT EXISTS "EmailChallenge" (
    "id" UUID NOT NULL,
    "tenantId" UUID NOT NULL,
    "customerId" UUID NOT NULL,
    "email" VARCHAR(254) NOT NULL,
    "codeHash" VARCHAR(128) NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "consumedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "EmailChallenge_pkey" PRIMARY KEY ("id")
);

CREATE INDEX IF NOT EXISTS "EmailChallenge_tenantId_customerId_createdAt_idx"
    ON "EmailChallenge"("tenantId", "customerId", "createdAt");
CREATE INDEX IF NOT EXISTS "EmailChallenge_expiresAt_idx" ON "EmailChallenge"("expiresAt");

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'EmailChallenge_customerId_fkey'
  ) THEN
    ALTER TABLE "EmailChallenge"
      ADD CONSTRAINT "EmailChallenge_customerId_fkey"
      FOREIGN KEY ("customerId") REFERENCES "Customer"("id") ON DELETE CASCADE ON UPDATE CASCADE;
  END IF;
END $$;
