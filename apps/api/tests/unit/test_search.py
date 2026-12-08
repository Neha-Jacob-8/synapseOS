from __future__ import annotations

from collections.abc import Sequence

import pytest

from synapseos.kernel import EmbeddingProvider, WorkspaceScope
from synapseos.modules.search.application.ports import (
    IndexableEntity,
    IndexStats,
    PendingEmbedding,
    RetrievalQuery,
    SearchIndex,
)
from synapseos.modules.search.application.use_cases import BackfillEmbeddings, HybridSearch
from synapseos.modules.search.domain import RankedHit, RankedList, SearchEntityType, rank_fusion
from synapseos.modules.search.infrastructure.sql_index import vector_literal


def hit(
    id: str, score: float = 1, entity_type: SearchEntityType = "DOCUMENT", snippet: str = ""
) -> RankedHit:
    return RankedHit(entity_type=entity_type, entity_id=id, title=id, snippet=snippet or id, score=score)


def test_agreement_beats_either_branchs_favourite() -> None:
    fused = rank_fusion(
        [RankedList("keyword", [hit("a"), hit("b")]), RankedList("semantic", [hit("c"), hit("b")])], 10
    )
    assert fused[0].entity_id == "b"
    assert fused[0].matched_by == ("keyword", "semantic")


def test_ignores_the_branches_own_score_magnitudes() -> None:
    fused = rank_fusion(
        [RankedList("keyword", [hit("a", 9999)]), RankedList("semantic", [hit("b", 0.9), hit("a", 0.1)])], 10
    )
    assert fused[0].entity_id == "a"
    assert fused[0].fused_score == pytest.approx(1 / 61 + 1 / 62, abs=1e-12)
    assert fused[1].fused_score == pytest.approx(1 / 61, abs=1e-12)


def test_works_with_a_single_branch() -> None:
    fused = rank_fusion([RankedList("keyword", [hit("a"), hit("b")])], 10)
    assert [f.entity_id for f in fused] == ["a", "b"]
    assert fused[0].matched_by == ("keyword",)


def test_does_not_merge_a_task_and_a_document_sharing_an_id() -> None:
    fused = rank_fusion(
        [RankedList("keyword", [hit("x", entity_type="TASK")]), RankedList("semantic", [hit("x")])], 10
    )
    assert len(fused) == 2
    assert all(len(f.matched_by) == 1 for f in fused)


def test_prefers_the_keyword_snippet() -> None:
    marked = hit("a", snippet="the <mark>migration</mark> runbook")
    for lists in (
        [RankedList("keyword", [marked]), RankedList("semantic", [hit("a")])],
        [RankedList("semantic", [hit("a")]), RankedList("keyword", [marked])],
    ):
        assert rank_fusion(lists, 10)[0].snippet == "the <mark>migration</mark> runbook"


def test_breaks_ties_deterministically_and_respects_the_limit() -> None:
    assert rank_fusion([], 10) == []
    fused = rank_fusion([RankedList("keyword", [hit("bbb")]), RankedList("semantic", [hit("aaa")])], 10)
    assert [f.entity_id for f in fused] == ["aaa", "bbb"]
    assert len(rank_fusion([RankedList("keyword", [hit(str(n)) for n in range(30)])], 5)) == 5


def test_vector_literal_is_numeric_only() -> None:
    assert vector_literal([1, 0.5, -2e-3]) == "[1.0,0.5,-0.002]"
    with pytest.raises((TypeError, ValueError)):
        vector_literal(["1); DROP TABLE x; --"])  # type: ignore[list-item]


# ── Use cases, against fakes ──────────────────────────────────────────────


class FakeIndex(SearchIndex):
    def __init__(self) -> None:
        self.keyword: list[RankedHit] = [hit("k")]
        self.semantic: list[RankedHit] = [hit("s")]
        self.pending = [PendingEmbedding("r1", "one"), PendingEmbedding("r2", "two")]
        self.attached: dict[str, list[float]] = {}

    async def keyword_search(self, scope: WorkspaceScope, query: RetrievalQuery) -> list[RankedHit]:
        return self.keyword

    async def semantic_search(
        self, scope: WorkspaceScope, embedding: Sequence[float], query: RetrievalQuery, min_similarity: float
    ) -> list[RankedHit]:
        return self.semantic

    async def upsert(self, entity: IndexableEntity) -> None: ...

    async def remove(self, entity_type: SearchEntityType, entity_id: str) -> None: ...

    async def pending_embedding(self, limit: int) -> list[PendingEmbedding]:
        return self.pending

    async def attach_embedding(self, id: str, embedding: Sequence[float]) -> None:
        self.attached[id] = list(embedding)

    async def stats(self) -> IndexStats:
        return IndexStats(0, 0)


class FakeEmbeddings(EmbeddingProvider):
    def __init__(self, *, available: bool = True, fail: bool = False) -> None:
        self._available = available
        self._fail = fail
        self.passages: list[str] = []

    @property
    def is_available(self) -> bool:
        return self._available

    @property
    def dimensions(self) -> int:
        return 2

    async def embed_passages(self, texts: Sequence[str]) -> list[list[float]]:
        self.passages.extend(texts)
        return [[1.0, 0.0] for _ in texts]

    async def embed_query(self, text: str) -> list[float]:
        if self._fail:
            raise RuntimeError("provider down")
        return [1.0, 0.0]


SCOPE: WorkspaceScope = object()  # type: ignore[assignment]  # the fakes never read it


async def test_hybrid_fuses_both_branches() -> None:
    outcome = await HybridSearch(FakeIndex(), FakeEmbeddings(), min_similarity=0.2)(
        SCOPE, query="x", limit=10
    )
    assert {h.entity_id for h in outcome.hits} == {"k", "s"}
    assert outcome.semantic_enabled is True


async def test_a_failing_provider_degrades_to_keyword_only() -> None:
    search = HybridSearch(FakeIndex(), FakeEmbeddings(fail=True), min_similarity=0.2)
    outcome = await search(SCOPE, query="x", limit=10)
    assert [h.entity_id for h in outcome.hits] == ["k"]


async def test_no_provider_means_keyword_only_and_says_so() -> None:
    outcome = await HybridSearch(FakeIndex(), FakeEmbeddings(available=False), min_similarity=0.2)(
        SCOPE, query="x", limit=10
    )
    assert [h.entity_id for h in outcome.hits] == ["k"]
    assert outcome.semantic_enabled is False


async def test_a_blank_query_returns_nothing() -> None:
    assert (
        await HybridSearch(FakeIndex(), FakeEmbeddings(), min_similarity=0.2)(SCOPE, query="  ", limit=10)
    ).hits == []


async def test_backfill_embeds_pending_rows_as_passages() -> None:
    index, embeddings = FakeIndex(), FakeEmbeddings()
    assert await BackfillEmbeddings(index, embeddings)() == 2
    assert embeddings.passages == ["one", "two"]
    assert set(index.attached) == {"r1", "r2"}
    assert await BackfillEmbeddings(index, FakeEmbeddings(available=False))() == 0
