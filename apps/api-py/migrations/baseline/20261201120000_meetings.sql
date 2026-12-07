-- CreateEnum
CREATE TYPE "meeting_status" AS ENUM ('AWAITING_UPLOAD', 'TRANSCRIBING', 'READY', 'FAILED_TRANSCRIPTION');

-- AlterEnum
-- Meetings join hybrid search. (`prisma migrate diff` also proposes dropping
-- the tsv/embedding columns and their indexes here, because they were added in
-- raw SQL and are invisible to the Prisma schema. Those statements were
-- removed by hand; keep removing them from future generated migrations.)
ALTER TYPE "search_entity_type" ADD VALUE 'MEETING';

-- CreateTable
CREATE TABLE "meetings" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "owner_id" UUID NOT NULL,
    "title" VARCHAR(200) NOT NULL,
    "recorded_at" TIMESTAMPTZ(3),
    "filename" VARCHAR(400) NOT NULL,
    "mime_type" VARCHAR(160) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_key" VARCHAR(512) NOT NULL,
    "language_hint" VARCHAR(8),
    "status" "meeting_status" NOT NULL DEFAULT 'AWAITING_UPLOAD',
    "failure_reason" TEXT,
    "detected_language" VARCHAR(32),
    "duration_ms" INTEGER,
    "segment_count" INTEGER,
    "uploaded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "transcribed_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "meetings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "transcript_segments" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "meeting_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "position" INTEGER NOT NULL,
    "start_ms" INTEGER NOT NULL,
    "end_ms" INTEGER NOT NULL,
    "speaker" VARCHAR(64),
    "text" TEXT NOT NULL,

    CONSTRAINT "transcript_segments_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "meetings_storage_key_key" ON "meetings"("storage_key");

-- CreateIndex
CREATE INDEX "meetings_owner_id_status_uploaded_at_idx" ON "meetings"("owner_id", "status", "uploaded_at");

-- CreateIndex
CREATE INDEX "meetings_owner_id_uploaded_at_idx" ON "meetings"("owner_id", "uploaded_at");

-- CreateIndex
CREATE INDEX "transcript_segments_owner_id_meeting_id_idx" ON "transcript_segments"("owner_id", "meeting_id");

-- CreateIndex
CREATE UNIQUE INDEX "transcript_segments_meeting_id_position_key" ON "transcript_segments"("meeting_id", "position");

-- AddForeignKey
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;

