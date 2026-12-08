from __future__ import annotations

from dataclasses import dataclass

from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.jobs import JobQueues, Periodic, Worker
from synapseos.infra.outbox_relay import SEARCH_INDEXING
from synapseos.kernel import EmbeddingProvider
from synapseos.modules.search.application.ports import SearchIndex
from synapseos.modules.search.application.use_cases import BackfillEmbeddings, HybridSearch, IndexEntity
from synapseos.modules.search.infrastructure.indexing_worker import (
    BACKFILL_INTERVAL_SECONDS,
    CONCURRENCY,
    SearchIndexingHandler,
)
from synapseos.modules.search.infrastructure.sql_index import SqlSearchIndex


@dataclass(frozen=True, slots=True)
class SearchServices:
    search: HybridSearch
    index: SearchIndex
    index_entity: IndexEntity
    backfill: BackfillEmbeddings
    indexer: SearchIndexingHandler
    worker: Worker
    backfill_sweep: Periodic


def build_search(
    *, db: AsyncEngine, queues: JobQueues, embeddings: EmbeddingProvider, min_similarity: float
) -> SearchServices:
    index = SqlSearchIndex(db)
    index_entity = IndexEntity(index)
    backfill = BackfillEmbeddings(index, embeddings)
    indexer = SearchIndexingHandler(db, index_entity)
    return SearchServices(
        search=HybridSearch(index, embeddings, min_similarity=min_similarity),
        index=index,
        index_entity=index_entity,
        backfill=backfill,
        indexer=indexer,
        worker=Worker(queues, SEARCH_INDEXING, indexer, concurrency=CONCURRENCY),
        backfill_sweep=Periodic("embedding-backfill", backfill, interval_seconds=BACKFILL_INTERVAL_SECONDS),
    )
