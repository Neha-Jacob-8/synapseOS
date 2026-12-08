"""`/search` — hybrid retrieval, scoped inside both branches."""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Query, Request
from pydantic import Field

from synapseos.infra.http.auth import CurrentScope, container_of, route_policy
from synapseos.infra.http.validation import ResponseBody
from synapseos.modules.search.domain import SearchEntityType

router = APIRouter(prefix="/search", tags=["search"])


class SearchHitResponse(ResponseBody):
    entityType: SearchEntityType
    entityId: str = Field(json_schema_extra={"format": "uuid"})
    title: str
    snippet: str = Field(
        description=(
            "Excerpt around the match. Matched terms are wrapped in <mark> when the keyword branch found "
            "this hit. Treat as TEXT and escape it — do not render as raw HTML."
        )
    )
    matchedBy: list[str] = Field(
        description=(
            "Which retrievers found this. Both means the keyword and semantic branches agreed, which is "
            "the strongest relevance signal available."
        )
    )
    score: float = Field(description="Reciprocal-rank-fusion score. Comparable within one response only.")


class SearchResponse(ResponseBody):
    hits: list[SearchHitResponse]
    semanticEnabled: bool = Field(
        description=(
            "False when no embedding provider is configured — results are keyword-only. Worth showing the "
            'user, since it changes what "no results" means.'
        )
    )


@router.get(
    "",
    operation_id="Search_query",
    summary="Search tasks and documents",
    description=(
        "Searches everything by default; pass `type` to narrow to one kind. Combines full-text and vector "
        'retrieval — so "how do I migrate the database" finds a document titled "Migration runbook" that '
        "shares no exact wording with the query."
    ),
)
@route_policy(workspace_scope=True)
async def query(
    request: Request,
    scope: CurrentScope,
    q: Annotated[
        str,
        Query(
            min_length=1,
            max_length=400,
            description=(
                'Supports web-search syntax: "quoted phrases", OR, and a leading - to exclude. Malformed '
                "input is tolerated rather than rejected."
            ),
        ),
    ],
    type: Annotated[
        list[SearchEntityType] | None,
        Query(
            description=(
                "Omit to search everything. Repeat to combine: ?type=TASK&type=MEETING. MEETING hits match "
                "the title or transcript."
            )
        ),
    ] = None,
    limit: Annotated[int, Query(ge=1, le=50)] = 20,
) -> SearchResponse:
    outcome = await container_of(request).search.search(scope, query=q, limit=limit, types=type)
    return SearchResponse(
        hits=[
            SearchHitResponse(
                entityType=hit.entity_type,
                entityId=hit.entity_id,
                title=hit.title,
                snippet=hit.snippet,
                matchedBy=list(hit.matched_by),
                score=hit.fused_score,
            )
            for hit in outcome.hits
        ],
        semanticEnabled=outcome.semantic_enabled,
    )
