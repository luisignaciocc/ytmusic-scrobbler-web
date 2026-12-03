-- AlterTable
ALTER TABLE "User" ADD COLUMN     "productEmailsOptOut" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "winbackSentAt" TIMESTAMP(3),
ADD COLUMN     "winbackSegment" TEXT;
