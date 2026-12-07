"""The search index in Postgres: a generated tsvector with a GIN index for the
keyword branch, a pgvector column with an HNSW index for the semantic one.
Raw SQL, because neither column type is in the Core schema."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.kernel import WorkspaceScope
from synapseos.modules.search.application.ports import (
    IndexableEntity,
    IndexStats,
    PendingEmbedding,
    RetrievalQuery,
    SearchIndex,
)
from synapseos.modules.search.domain import RankedHit, SearchEntityType

# websearch_to_tsquery: understands "phrases", OR and -exclusion, and — unlike
# to_tsquery — cannot throw on malformed input.
_KEYWORD = text(
    """
    WITH q AS (SELECT websearch_to_tsquery('english', :query) AS tsq)
    SELECT entity_type, entity_id, title,
           ts_headline('english', content, q.tsq,
                       'StartSel=<mark>, StopSel=</mark>, MaxWords=35, MinWords=15, MaxFragments=2') AS snippet,
           ts_rank_cd(tsv, q.tsq) AS score
    FROM search_index_entries, q
    WHERE owner_id = CAST(:owner AS uuid)
      AND tsv @@ q.tsq
      AND (CAST(:types AS text[]) IS NULL OR entity_type::text = ANY(CAST(:types AS text[])))
    ORDER BY score DESC
    LIMIT :limit
    """
)

# `<=>` is cosine DISTANCE; ordering by it ascending is what lets the HNSW
# index serve the query, and the floor is expressed on the same operator.
_SEMANTIC = text(
    """
    SELECT entity_type, entity_id, title,
           left(content, 240) AS snippet,
           1 - (embedding <=> CAST(:vector AS vector)) AS score
    FROM search_index_entries
    WHERE owner_id = CAST(:owner AS uuid)
      AND embedding IS NOT NULL
      AND embedding <=> CAST(:vector AS vector) <= :max_distance
      AND (CAST(:types AS text[]) IS NULL OR entity_type::text = ANY(CAST(:types AS text[])))
    ORDER BY embedding <=> CAST(:vector AS vector)
    LIMIT :limit
    """
)

# A stale vector is worse than none — the row keeps matching what it no longer
# says — so a content change nulls it and the backfill picks the row up again.
_UPSERT = text(
    """
    INSERT INTO search_index_entries
      (id, owner_id, entity_type, entity_id, title, content, source_updated_at, indexed_at)
    VALUES (gen_random_uuid(), CAST(:owner AS uuid), CAST(:entity_type AS search_entity_type),
            CAST(:entity_id AS uuid), :title, :content, :source_updated_at, now())
    ON CONFLICT (entity_type, entity_id) DO UPDATE SET
      owner_id = EXCLUDED.owner_id,
      title = EXCLUDED.title,
      content = EXCLUDED.content,
      source_updated_at = EXCLUDED.source_updated_at,
      indexed_at = now(),
      embedding = CASE WHEN search_index_entries.content IS DISTINCT FROM EXCLUDED.content
                       THEN NULL ELSE search_index_entries.embedding END,
      embedded_at = CASE WHEN search_index_entries.content IS DISTINCT FROM EXCLUDED.content
                         THEN NULL ELSE search_index_entries.embedded_at END
    """
)


def vector_literal(embedding: Sequence[float]) -> str:
    """Built from floats only, so it cannot carry an injection payload."""
    return "[" + ",".join(repr(float(value)) for value in embedding) + "]"


def _hit(row: Any) -> RankedHit:
    return RankedHit(
        entity_type=row.entity_type,
        entity_id=str(row.entity_id),
        title=row.title,
        snippet=row.snippet,
        score=float(row.score),
    )


class SqlSearchIndex(SearchIndex):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def _hits(self, statement: Any, params: dict[str, Any]) -> list[RankedHit]:
        async with self._db.connect() as conn:
            return [_hit(row) for row in await conn.execute(statement, params)]

    async def keyword_search(self, scope: WorkspaceScope, query: RetrievalQuery) -> list[RankedHit]:
        return await self._hits(
            _KEYWORD,
            {
                "query": query.text,
                "owner": scope.subject_user_id,
                "types": list(query.types) if query.types else None,
                "limit": query.candidate_limit,
            },
        )

    async def semantic_search(
        self, scope: WorkspaceScope, embedding: Sequence[float], query: RetrievalQuery, min_similarity: float
    ) -> list[RankedHit]:
        return await self._hits(
            _SEMANTIC,
            {
                "vector": vector_literal(embedding),
                "max_distance": 1 - min_similarity,
                "owner": scope.subject_user_id,
                "types": list(query.types) if query.types else None,
                "limit": query.candidate_limit,
            },
        )

    async def upsert(self, entity: IndexableEntity) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                _UPSERT,
                {
                    "owner": entity.owner_id,
                    "entity_type": entity.entity_type,
                    "entity_id": entity.entity_id,
                    "title": entity.title,
                    "content": entity.content,
                    "source_updated_at": entity.source_updated_at,
                },
            )

    async def remove(self, entity_type: SearchEntityType, entity_id: str) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                text(
                    "DELETE FROM search_index_entries "
                    "WHERE entity_type = CAST(:type AS search_entity_type) AND entity_id = CAST(:id AS uuid)"
                ),
                {"type": entity_type, "id": entity_id},
            )

    async def pending_embedding(self, limit: int) -> list[PendingEmbedding]:
        # Served by the partial index on (indexed_at) WHERE embedding IS NULL.
        async with self._db.connect() as conn:
            rows = await conn.execute(
                text(
                    "SELECT id, content FROM search_index_entries "
                    "WHERE embedding IS NULL ORDER BY indexed_at ASC LIMIT :limit"
                ),
                {"limit": limit},
            )
            return [PendingEmbedding(str(row.id), row.content) for row in rows]

    async def attach_embedding(self, id: str, embedding: Sequence[float]) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                text(
                    "UPDATE search_index_entries SET embedding = CAST(:vector AS vector), embedded_at = now() "
                    "WHERE id = CAST(:id AS uuid)"
                ),
                {"vector": vector_literal(embedding), "id": id},
            )

    async def stats(self) -> IndexStats:
        async with self._db.connect() as conn:
            row = (
                await conn.execute(
                    text("SELECT count(*) AS total, count(embedding) AS embedded FROM search_index_entries")
                )
            ).one()
        return IndexStats(total=int(row.total), embedded=int(row.embedded))
