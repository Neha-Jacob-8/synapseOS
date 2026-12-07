"""Reciprocal Rank Fusion (§3.3).

    score(d) = Σ 1 / (k + rank_i(d))

over each ranked list the document appears in, rank starting at 1.

Ranks, not scores: `ts_rank_cd` is unbounded and shaped by term frequency,
cosine similarity is bounded and clusters near the top. Normalising them needs
each distribution, which moves with the corpus; RRF uses only ORDER, the one
thing both branches agree on the meaning of. A document both branches place
near the top beats either branch's favourite.
"""

from __future__ import annotations

from collections.abc import Sequence
from dataclasses import dataclass
from typing import Final, Literal, get_args

SearchEntityType = Literal["TASK", "DOCUMENT", "MEETING"]
SEARCH_ENTITY_TYPES: Final[tuple[SearchEntityType, ...]] = get_args(SearchEntityType)
Source = Literal["keyword", "semantic"]

# The original paper's value. At 60 the gap between rank 1 and 2 is small, so
# one branch cannot force its favourite to the top alone: agreement wins.
K: Final = 60


@dataclass(frozen=True, slots=True)
class RankedHit:
    entity_type: SearchEntityType
    entity_id: str
    title: str
    snippet: str
    # The branch's own score: for debugging, never used by the fusion.
    score: float


@dataclass(frozen=True, slots=True)
class FusedHit:
    entity_type: SearchEntityType
    entity_id: str
    title: str
    snippet: str
    score: float
    fused_score: float
    # Which retrievers found it, sorted — "keyword, semantic" when both.
    matched_by: tuple[Source, ...]


@dataclass(frozen=True, slots=True)
class RankedList:
    source: Source
    hits: Sequence[RankedHit]


def rank_fusion(lists: Sequence[RankedList], limit: int) -> list[FusedHit]:
    accumulated: dict[tuple[str, str], tuple[RankedHit, float, set[Source]]] = {}
    for ranked in lists:
        for position, hit in enumerate(ranked.hits, start=1):
            # The same id could exist as a task and a document; merging those
            # would be a silent correctness bug.
            key = (hit.entity_type, hit.entity_id)
            contribution = 1 / (K + position)
            existing = accumulated.get(key)
            if existing is None:
                accumulated[key] = (hit, contribution, {ranked.source})
                continue
            best, score, sources = existing
            sources.add(ranked.source)
            # The keyword snippet holds the matched terms, highlighted; the
            # semantic one is only the opening of the text.
            accumulated[key] = (hit if ranked.source == "keyword" else best, score + contribution, sources)

    fused = [
        FusedHit(
            entity_type=hit.entity_type,
            entity_id=hit.entity_id,
            title=hit.title,
            snippet=hit.snippet,
            score=hit.score,
            fused_score=score,
            matched_by=tuple(sorted(sources)),
        )
        for hit, score, sources in accumulated.values()
    ]
    # Deterministic tie-break, so identical queries never shuffle.
    fused.sort(key=lambda hit: (-hit.fused_score, hit.entity_id))
    return fused[:limit]


__all__ = [
    "SEARCH_ENTITY_TYPES",
    "FusedHit",
    "K",
    "RankedHit",
    "RankedList",
    "SearchEntityType",
    "Source",
    "rank_fusion",
]
