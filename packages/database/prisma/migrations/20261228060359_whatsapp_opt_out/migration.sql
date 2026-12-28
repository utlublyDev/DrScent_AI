-- AlterTable
ALTER TABLE "Customer" ADD COLUMN     "optOutReason" VARCHAR(64),
ADD COLUMN     "optedOutAt" TIMESTAMP(3);

-- CreateIndex
CREATE INDEX "Customer_tenantId_optedOutAt_idx" ON "Customer"("tenantId", "optedOutAt");
