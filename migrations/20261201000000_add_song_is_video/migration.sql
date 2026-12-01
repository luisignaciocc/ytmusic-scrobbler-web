-- AlterTable
-- Nullable on purpose: existing rows are not known to be songs or videos.
ALTER TABLE "Song" ADD COLUMN     "isVideo" BOOLEAN;
