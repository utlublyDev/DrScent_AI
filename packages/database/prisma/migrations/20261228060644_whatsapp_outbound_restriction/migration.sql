-- AlterTable
ALTER TABLE "WhatsAppSession" ADD COLUMN     "cappingCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "outboundPauseReason" VARCHAR(32),
ADD COLUMN     "outboundPausedAt" TIMESTAMP(3),
ADD COLUMN     "outboundPausedUntil" TIMESTAMP(3),
ADD COLUMN     "restrictionUpdatedAt" TIMESTAMP(3),
ADD COLUMN     "timelockCount" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "warningLevel" VARCHAR(24);
