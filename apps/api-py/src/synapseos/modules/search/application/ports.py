from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime

from synapseos.kernel import WorkspaceScope
from synapseos.modules.search.domain import RankedHit, SearchEntityType


@dataclass(frozen=True, slots=True)
class RetrievalQuery:
    text: str
    # Candidates per BRANCH before fusion — larger than the page, so a hit
    # ranked #30 by keyword and #4 by vector can still surface.
    candidate_limit: int
    types: Sequence[SearchEntityType] | None = None


@dataclass(frozen=True, slots=True)
class IndexableEntity:
    entity_type: SearchEntityType
    entity_id: str
    owner_id: str
    title: str
    content: str
    source_updated_at: datetime


@dataclass(frozen=True, slots=True)
class PendingEmbedding:
    id: str
    content: str


@dataclass(frozen=True, slots=True)
class IndexStats:
    total: int
    embedded: int


class SearchIndex(ABC):
    """Scope-first. A ranking computed over rows the caller cannot see has
    already leaked, even if they are filtered out afterwards, so both branches
    apply the predicate INSIDE their own query."""

    @abstractmethod
    async def keyword_search(self, scope: WorkspaceScope, query: RetrievalQuery) -> list[RankedHit]: ...

    @abstractmethod
    async def semantic_search(
        self, scope: WorkspaceScope, embedding: Sequence[float], query: RetrievalQuery, min_similarity: float
    ) -> list[RankedHit]:
        """Nearest neighbours ABOVE a similarity floor. Without the floor a
        small corpus makes every row a result, and fusion presents the noise
        as confidently as the signal."""

    @abstractmethod
    async def upsert(self, entity: IndexableEntity) -> None:
        """On (entity type, entity id). Clears the embedding when the text changes."""

    @abstractmethod
    async def remove(self, entity_type: SearchEntityType, entity_id: str) -> None: ...

    @abstractmethod
    async def pending_embedding(self, limit: int) -> list[PendingEmbedding]: ...

    @abstractmethod
    async def attach_embedding(self, id: str, embedding: Sequence[float]) -> None: ...

    @abstractmethod
    async def stats(self) -> IndexStats: ...
