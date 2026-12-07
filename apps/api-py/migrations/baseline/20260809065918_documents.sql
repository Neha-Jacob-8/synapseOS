-- CreateEnum
CREATE TYPE "document_status" AS ENUM ('AWAITING_UPLOAD', 'EXTRACTING', 'SUMMARISING', 'READY', 'FAILED_EXTRACTION', 'FAILED_SUMMARY');

-- CreateTable
CREATE TABLE "documents" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "owner_id" UUID NOT NULL,
    "filename" VARCHAR(400) NOT NULL,
    "mime_type" VARCHAR(160) NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "storage_key" VARCHAR(512) NOT NULL,
    "content_hash" CHAR(64),
    "status" "document_status" NOT NULL DEFAULT 'AWAITING_UPLOAD',
    "failure_reason" TEXT,
    "extracted_text" TEXT,
    "word_count" INTEGER,
    "summary" TEXT,
    "key_points" JSONB,
    "uploaded_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "ready_at" TIMESTAMPTZ(3),
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "documents_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "documents_storage_key_key" ON "documents"("storage_key");

-- CreateIndex
CREATE INDEX "documents_owner_id_status_uploaded_at_idx" ON "documents"("owner_id", "status", "uploaded_at");

-- CreateIndex
CREATE INDEX "documents_owner_id_uploaded_at_idx" ON "documents"("owner_id", "uploaded_at");

-- AddForeignKey
ALTER TABLE "documents" ADD CONSTRAINT "documents_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "identities"("id") ON DELETE CASCADE ON UPDATE CASCADE;
