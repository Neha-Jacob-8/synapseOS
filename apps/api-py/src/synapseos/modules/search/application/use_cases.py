from __future__ import annotations

import asyncio
from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final

import structlog

from synapseos.kernel import EmbeddingProvider, WorkspaceScope
from synapseos.modules.search.application.ports import IndexableEntity, RetrievalQuery, SearchIndex
from synapseos.modules.search.domain import FusedHit, RankedHit, RankedList, SearchEntityType, rank_fusion

logger = structlog.get_logger("search")

# Overshoot buys the recall that makes fusion worth doing.
CANDIDATES_PER_BRANCH: Final = 50
BACKFILL_BATCH: Final = 32


@dataclass(frozen=True, slots=True)
class SearchOutcome:
    hits: list[FusedHit]
    # Surfaced, not hidden: "we searched keywords only" is a different answer.
    semantic_enabled: bool


class HybridSearch:
    def __init__(self, index: SearchIndex, embeddings: EmbeddingProvider, *, min_similarity: float) -> None:
        self._index = index
        self._embeddings = embeddings
        self._min_similarity = min_similarity

    @property
    def min_similarity(self) -> float:
        return self._min_similarity

    async def __call__(
        self,
        scope: WorkspaceScope,
        *,
        query: str,
        limit: int,
        types: Sequence[SearchEntityType] | None = None,
    ) -> SearchOutcome:
        text = query.strip()
        if not text:
            return SearchOutcome([], self._embeddings.is_available)
        retrieval = RetrievalQuery(text=text, candidate_limit=CANDIDATES_PER_BRANCH, types=types)
        # In parallel: as slow as the slower branch, not the sum.
        keyword, semantic = await asyncio.gather(
            self._index.keyword_search(scope, retrieval), self._semantic(scope, retrieval)
        )
        return SearchOutcome(
            rank_fusion([RankedList("keyword", keyword), RankedList("semantic", semantic)], limit),
            self._embeddings.is_available,
        )

    async def _semantic(self, scope: WorkspaceScope, retrieval: RetrievalQuery) -> list[RankedHit]:
        """Degrades to empty rather than failing the request: a slow or down
        provider should cost the semantic half, not the whole search."""
        if not self._embeddings.is_available:
            return []
        try:
            embedding = await self._embeddings.embed_query(retrieval.text)
            return await self._index.semantic_search(scope, embedding, retrieval, self._min_similarity)
        except Exception:
            logger.exception("semantic_branch_failed")
            return []


class IndexEntity:
    """Keeps the index in step with its sources, off an outbox event — never
    inside the request that made the change."""

    def __init__(self, index: SearchIndex) -> None:
        self._index = index

    async def upsert(self, entity: IndexableEntity) -> None:
        await self._index.upsert(entity)

    async def remove(self, entity_type: SearchEntityType, entity_id: str) -> None:
        await self._index.remove(entity_type, entity_id)


class BackfillEmbeddings:
    """Vectors for rows that have none. A backfill rather than an inline call:
    embedding is a network round trip, and rows indexed while the provider was
    down are picked up later without anything special."""

    def __init__(self, index: SearchIndex, embeddings: EmbeddingProvider) -> None:
        self._index = index
        self._embeddings = embeddings

    async def __call__(self) -> int:
        """How many rows were embedded; zero means nothing to do."""
        if not self._embeddings.is_available:
            return 0
        pending = await self._index.pending_embedding(BACKFILL_BATCH)
        if not pending:
            return 0
        vectors = await self._embeddings.embed_passages([row.content for row in pending])
        for row, vector in zip(pending, vectors, strict=False):
            await self._index.attach_embedding(row.id, vector)
        embedded = min(len(pending), len(vectors))
        logger.info("search_rows_embedded", count=embedded)
        return embedded
