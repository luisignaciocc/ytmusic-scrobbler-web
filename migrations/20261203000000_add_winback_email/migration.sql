-- AlterTable
ALTER TABLE "User" ADD COLUMN     "productEmailsOptOut" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "winbackSentAt" TIMESTAMP(3),
ADD COLUMN     "winbackSegment" TEXT,
ADD COLUMN     "lastEmailedAt" TIMESTAMP(3);

-- Best known value: lastNotificationSent is reset on reconnect, so it can
-- only be a lower bound of the emails already sent.
UPDATE "User" SET "lastEmailedAt" = "lastNotificationSent" WHERE "lastNotificationSent" IS NOT NULL;
