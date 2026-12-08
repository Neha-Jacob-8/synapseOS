"""`/dashboard` — the landing page. Workspace-scoped like every content
route, so HR elevated access sees the chosen employee's dashboard, audited."""

from __future__ import annotations

from typing import Literal

from fastapi import APIRouter, Request
from pydantic import Field

from synapseos.infra.http.auth import CurrentScope, container_of, route_policy
from synapseos.infra.http.validation import ResponseBody
from synapseos.kernel import iso
from synapseos.modules.dashboard.application.use_cases import RecommendationsResult
from synapseos.modules.dashboard.domain import DashboardView, PipelineCounts

router = APIRouter(prefix="/dashboard", tags=["dashboard"])


class TaskCountsResponse(ResponseBody):
    open: int
    inProgress: int
    overdue: int
    dueToday: int = Field(description="Due between now and the end of today (UTC).")
    dueThisWeek: int = Field(description="Due in the next 7 days.")
    completedThisWeek: int = Field(description="Completed in the last 7 days.")


class UpcomingTaskResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    title: str
    status: Literal["TODO", "IN_PROGRESS"]
    priority: Literal["LOW", "MEDIUM", "HIGH", "URGENT"]
    dueAt: str | None = Field(json_schema_extra={"format": "date-time"})
    overdue: bool


class RecentMeetingResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    title: str
    status: str
    heldAt: str = Field(
        description="When it was recorded, else uploaded.", json_schema_extra={"format": "date-time"}
    )
    undecidedActionItems: int = Field(description="Action items still awaiting accept or discard.")


class RecentDocumentResponse(ResponseBody):
    id: str = Field(json_schema_extra={"format": "uuid"})
    filename: str
    status: str
    uploadedAt: str = Field(json_schema_extra={"format": "date-time"})


class PipelineCountsResponse(ResponseBody):
    documents: int
    meetings: int


class DashboardResponse(ResponseBody):
    tasks: TaskCountsResponse
    upcomingTasks: list[UpcomingTaskResponse] = Field(
        description="Up to five open tasks, soonest due first; undated tasks last."
    )
    recentMeetings: list[RecentMeetingResponse]
    recentDocuments: list[RecentDocumentResponse]
    undecidedActionItems: int = Field(
        description="Meeting action items awaiting a decision, across all meetings."
    )
    processing: PipelineCountsResponse = Field(description="Uploads still being processed.")
    failed: PipelineCountsResponse = Field(description="Uploads whose processing failed.")
    refreshedAt: str = Field(
        description="When the read model was last rebuilt. Updates arrive within seconds of a change.",
        json_schema_extra={"format": "date-time"},
    )


class RecommendationResponse(ResponseBody):
    taskId: str = Field(json_schema_extra={"format": "uuid"})
    title: str
    reason: str


class RecommendationsResponse(ResponseBody):
    status: Literal["ready", "empty", "unavailable"] = Field(
        description="`empty`: no open tasks. `unavailable`: no model configured, or it failed — show nothing."
    )
    items: list[RecommendationResponse]
    generatedAt: str | None = Field(json_schema_extra={"format": "date-time"})
    cached: bool = Field(
        description="True when served from cache: suggestions are recomputed only when the open tasks change."
    )


def _counts(counts: PipelineCounts) -> PipelineCountsResponse:
    return PipelineCountsResponse(documents=counts.documents, meetings=counts.meetings)


def dashboard_response(view: DashboardView) -> DashboardResponse:
    t = view.tasks
    return DashboardResponse(
        tasks=TaskCountsResponse(
            open=t.open,
            inProgress=t.in_progress,
            overdue=t.overdue,
            dueToday=t.due_today,
            dueThisWeek=t.due_this_week,
            completedThisWeek=t.completed_this_week,
        ),
        upcomingTasks=[
            UpcomingTaskResponse(
                id=item.task.id,
                title=item.task.title,
                status=item.task.status,
                priority=item.task.priority,
                dueAt=item.task.due_at,
                overdue=item.overdue,
            )
            for item in view.upcoming_tasks
        ],
        recentMeetings=[
            RecentMeetingResponse(
                id=m.id,
                title=m.title,
                status=m.status,
                heldAt=m.held_at,
                undecidedActionItems=m.undecided_action_items,
            )
            for m in view.recent_meetings
        ],
        recentDocuments=[
            RecentDocumentResponse(id=d.id, filename=d.filename, status=d.status, uploadedAt=d.uploaded_at)
            for d in view.recent_documents
        ],
        undecidedActionItems=view.undecided_action_items,
        processing=_counts(view.processing),
        failed=_counts(view.failed),
        refreshedAt=iso(view.refreshed_at),
    )


def recommendations_response(result: RecommendationsResult) -> RecommendationsResponse:
    if result.status != "ready" or result.generated_at is None:
        return RecommendationsResponse(status=result.status, items=[], generatedAt=None, cached=False)
    return RecommendationsResponse(
        status="ready",
        items=[
            RecommendationResponse(taskId=item.task_id, title=item.title, reason=item.reason)
            for item in result.items
        ],
        generatedAt=iso(result.generated_at),
        cached=result.cached,
    )


@router.get(
    "",
    operation_id="Dashboard_get",
    summary="The workspace overview",
    description=(
        "Task counts, upcoming tasks, recent meetings and documents, and pipeline status — from a "
        "precomputed read model, so this is fast enough to load on every visit."
    ),
)
@route_policy(workspace_scope=True)
async def get(request: Request, scope: CurrentScope) -> DashboardResponse:
    return dashboard_response(await container_of(request).dashboard.get_dashboard(scope))


@router.get(
    "/recommendations",
    operation_id="Dashboard_recommend",
    summary="What to work on next",
    description=(
        "Up to three open tasks with a short reason each. Computed by a model only when the open "
        "tasks have changed since the last suggestion; otherwise served from cache. Load it "
        "separately from the dashboard — it can take a few seconds when it has to recompute."
    ),
)
@route_policy(workspace_scope=True, rate_limit="model")
async def recommend(request: Request, scope: CurrentScope) -> RecommendationsResponse:
    return recommendations_response(await container_of(request).dashboard.recommendations(scope))
