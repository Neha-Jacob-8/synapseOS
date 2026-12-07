-- Manual transcript correction. (Generated search-column drops removed by hand.)

-- AlterTable
ALTER TABLE "meetings" ADD COLUMN     "transcript_edited_at" TIMESTAMPTZ(3);

-- AlterTable
ALTER TABLE "transcript_segments" ADD COLUMN     "edited_at" TIMESTAMPTZ(3),
ADD COLUMN     "original_text" TEXT;

