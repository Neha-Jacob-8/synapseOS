-- CreateEnum
CREATE TYPE "search_entity_type" AS ENUM ('TASK', 'DOCUMENT');

-- CreateTable
CREATE TABLE "search_index_entries" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "owner_id" UUID NOT NULL,
    "entity_type" "search_entity_type" NOT NULL,
    "entity_id" UUID NOT NULL,
    "title" VARCHAR(400) NOT NULL,
    "content" TEXT NOT NULL,
    "embedded_at" TIMESTAMPTZ(3),
    "source_updated_at" TIMESTAMPTZ(3) NOT NULL,
    "indexed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "search_index_entries_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "search_index_entries_owner_id_entity_type_idx" ON "search_index_entries"("owner_id", "entity_type");

-- CreateIndex
CREATE UNIQUE INDEX "search_index_entries_entity_type_entity_id_key" ON "search_index_entries"("entity_type", "entity_id");

-- ─────────────────────────────────────────────────────────────────────────────
-- Raw SQL: the two things Prisma's schema language cannot express.
-- ─────────────────────────────────────────────────────────────────────────────

-- KEYWORD BRANCH.
--
-- A STORED generated column, not a trigger and not tsvector-at-query-time.
-- Computing it per query cannot use an index, which is the whole point; a
-- trigger works but puts the definition somewhere nobody looks when the
-- ranking is wrong.
--
-- 'english' stems and drops stopwords, so "migrating" matches "migration".
-- Title is weighted 'A' and body 'B': a hit in the title of a document is a
-- stronger signal than one buried on page 40, and ts_rank respects the weights.
ALTER TABLE "search_index_entries"
  ADD COLUMN "tsv" tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('english', coalesce("title", '')), 'A') ||
    setweight(to_tsvector('english', coalesce("content", '')), 'B')
  ) STORED;

CREATE INDEX "search_index_entries_tsv_idx" ON "search_index_entries" USING GIN ("tsv");

-- Trigram index on the title, for the substring matches full-text search misses
-- entirely: 'english' tokenisation will not match "handov" against "handover".
CREATE INDEX "search_index_entries_title_trgm_idx"
  ON "search_index_entries" USING GIN ("title" gin_trgm_ops);

-- SEMANTIC BRANCH.
--
-- 1024 dimensions: the Jina model's native width, and under pgvector's 2000
-- ceiling for HNSW. A wider column would silently fall back to sequential
-- scans rather than refusing the index.
ALTER TABLE "search_index_entries" ADD COLUMN "embedding" vector(1024);

-- HNSW over cosine distance, matching how the embeddings are normalised.
-- Chosen over IVFFlat because HNSW needs no training pass and stays accurate
-- as rows are added one at a time, which is exactly this workload — IVFFlat
-- degrades until it is reindexed.
CREATE INDEX "search_index_entries_embedding_idx"
  ON "search_index_entries" USING hnsw ("embedding" vector_cosine_ops);

-- The indexer's scan for rows still needing an embedding. Partial, because the
-- rows that HAVE one are the overwhelming majority and are never scanned here.
CREATE INDEX "search_index_entries_pending_embedding_idx"
  ON "search_index_entries" ("indexed_at") WHERE "embedding" IS NULL;
