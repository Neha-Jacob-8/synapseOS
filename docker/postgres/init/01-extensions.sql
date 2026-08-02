-- Extensions required by the search module (IMPLEMENTATION_PLAN.md §3.3).
-- Runs once on first container start, before any migration.

-- Vector similarity for semantic search.
CREATE EXTENSION IF NOT EXISTS vector;

-- Trigram matching: powers fuzzy keyword fallback alongside tsvector.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- gen_random_uuid() for primary keys.
CREATE EXTENSION IF NOT EXISTS pgcrypto;
