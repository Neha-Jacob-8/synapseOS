"""The projection's source and its storage.

The source reads other modules' tables to build a projection — the same
arrangement as the search index: a projection reads what other modules own,
and owns only what it writes. Every query is by owner.

The stored JSON is camelCase, the shape the TypeScript implementation wrote,
so a snapshot written by either one reads back in the other.
"""

from __future__ import annotations

from collections.abc import Sequence
from datetime import datetime, timedelta
from typing import Any, Final, cast

from sqlalchemy import func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.schema import action_items, dashboard_snapshots, documents, meetings, tasks
from synapseos.kernel import iso
from synapseos.modules.dashboard.application.ports import DashboardSource, DashboardStore, StoredSnapshot
from synapseos.modules.dashboard.domain import (
    DashboardData,
    OpenTaskStatus,
    PipelineCounts,
    ProjectedDocument,
    ProjectedMeeting,
    ProjectedTask,
    Recommendation,
)

# Open tasks kept in the projection. Past this, the dashboard is not where you triage.
OPEN_TASK_CAP: Final = 200
RECENT: Final = 5
OPEN: Final = ("TODO", "IN_PROGRESS")
DOCUMENTS_PROCESSING: Final = ("EXTRACTING", "SUMMARISING")
MEETINGS_PROCESSING: Final = ("TRANSCRIBING", "SUMMARISING")
DOCUMENTS_FAILED: Final = ("FAILED_EXTRACTION", "FAILED_SUMMARY")
MEETINGS_FAILED: Final = ("FAILED_TRANSCRIPTION", "FAILED_SUMMARY")


class SqlDashboardSource(DashboardSource):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def compute(self, owner_id: str, now: datetime) -> DashboardData:
        open_filter = (tasks.c.owner_id == owner_id) & tasks.c.status.in_(OPEN)
        undecided_filter = (action_items.c.owner_id == owner_id) & (action_items.c.status == "PROPOSED")
        # One transaction, so the counts and the lists agree with each other.
        async with self._db.begin() as conn:
            open_tasks = (
                await conn.execute(
                    select(tasks.c.id, tasks.c.title, tasks.c.status, tasks.c.priority, tasks.c.due_at)
                    .where(open_filter)
                    .order_by(
                        tasks.c.due_at.asc().nulls_last(), tasks.c.priority.desc(), tasks.c.created_at.asc()
                    )
                    .limit(OPEN_TASK_CAP)
                )
            ).all()
            open_count = (
                await conn.execute(select(func.count()).select_from(tasks).where(open_filter))
            ).scalar_one()
            completions = (
                await conn.execute(
                    select(tasks.c.completed_at).where(
                        (tasks.c.owner_id == owner_id)
                        & (tasks.c.status == "DONE")
                        & (tasks.c.completed_at >= now - timedelta(days=30))
                    )
                )
            ).scalars()
            recent_meetings = (
                await conn.execute(
                    select(
                        meetings.c.id,
                        meetings.c.title,
                        meetings.c.status,
                        meetings.c.recorded_at,
                        meetings.c.uploaded_at,
                    )
                    .where((meetings.c.owner_id == owner_id) & (meetings.c.status != "AWAITING_UPLOAD"))
                    .order_by(meetings.c.recorded_at.desc().nulls_last(), meetings.c.uploaded_at.desc())
                    .limit(RECENT)
                )
            ).all()
            recent_documents = (
                await conn.execute(
                    select(documents.c.id, documents.c.filename, documents.c.status, documents.c.uploaded_at)
                    .where((documents.c.owner_id == owner_id) & (documents.c.status != "AWAITING_UPLOAD"))
                    .order_by(documents.c.uploaded_at.desc())
                    .limit(RECENT)
                )
            ).all()
            undecided_by_meeting = {
                str(meeting_id): int(count)
                for meeting_id, count in (
                    await conn.execute(
                        select(action_items.c.meeting_id, func.count())
                        .where(undecided_filter)
                        .group_by(action_items.c.meeting_id)
                    )
                ).all()
            }
            document_statuses = await _status_counts(conn, documents, owner_id)
            meeting_statuses = await _status_counts(conn, meetings, owner_id)

        def total(counts: dict[str, int], statuses: Sequence[str]) -> int:
            return sum(counts.get(status, 0) for status in statuses)

        return DashboardData(
            open_tasks=tuple(
                ProjectedTask(
                    id=str(row.id),
                    title=row.title,
                    status=cast(OpenTaskStatus, row.status),
                    priority=row.priority,
                    due_at=None if row.due_at is None else iso(row.due_at),
                )
                for row in open_tasks
            ),
            open_task_count=int(open_count),
            recent_completions=tuple(iso(at) for at in completions if at is not None),
            recent_meetings=tuple(
                ProjectedMeeting(
                    id=str(row.id),
                    title=row.title,
                    status=row.status,
                    held_at=iso(row.recorded_at or row.uploaded_at),
                    undecided_action_items=undecided_by_meeting.get(str(row.id), 0),
                )
                for row in recent_meetings
            ),
            recent_documents=tuple(
                ProjectedDocument(str(row.id), row.filename, row.status, iso(row.uploaded_at))
                for row in recent_documents
            ),
            undecided_action_items=sum(undecided_by_meeting.values()),
            processing=PipelineCounts(
                total(document_statuses, DOCUMENTS_PROCESSING), total(meeting_statuses, MEETINGS_PROCESSING)
            ),
            failed=PipelineCounts(
                total(document_statuses, DOCUMENTS_FAILED), total(meeting_statuses, MEETINGS_FAILED)
            ),
        )


async def _status_counts(conn: Any, table: Any, owner_id: str) -> dict[str, int]:
    rows = await conn.execute(
        select(table.c.status, func.count()).where(table.c.owner_id == owner_id).group_by(table.c.status)
    )
    return {str(status): int(count) for status, count in rows.all()}


# ── The stored JSON ───────────────────────────────────────────────────────


def encode_data(data: DashboardData) -> dict[str, Any]:
    return {
        "openTasks": [
            {"id": t.id, "title": t.title, "status": t.status, "priority": t.priority, "dueAt": t.due_at}
            for t in data.open_tasks
        ],
        "openTaskCount": data.open_task_count,
        "recentCompletions": list(data.recent_completions),
        "recentMeetings": [
            {
                "id": m.id,
                "title": m.title,
                "status": m.status,
                "heldAt": m.held_at,
                "undecidedActionItems": m.undecided_action_items,
            }
            for m in data.recent_meetings
        ],
        "recentDocuments": [
            {"id": d.id, "filename": d.filename, "status": d.status, "uploadedAt": d.uploaded_at}
            for d in data.recent_documents
        ],
        "undecidedActionItems": data.undecided_action_items,
        "processing": {"documents": data.processing.documents, "meetings": data.processing.meetings},
        "failed": {"documents": data.failed.documents, "meetings": data.failed.meetings},
    }


def decode_data(raw: dict[str, Any]) -> DashboardData:
    return DashboardData(
        open_tasks=tuple(
            ProjectedTask(t["id"], t["title"], t["status"], t["priority"], t.get("dueAt"))
            for t in raw.get("openTasks", [])
        ),
        open_task_count=int(raw.get("openTaskCount", 0)),
        recent_completions=tuple(raw.get("recentCompletions", [])),
        recent_meetings=tuple(
            ProjectedMeeting(
                m["id"], m["title"], m["status"], m["heldAt"], int(m.get("undecidedActionItems", 0))
            )
            for m in raw.get("recentMeetings", [])
        ),
        recent_documents=tuple(
            ProjectedDocument(d["id"], d["filename"], d["status"], d["uploadedAt"])
            for d in raw.get("recentDocuments", [])
        ),
        undecided_action_items=int(raw.get("undecidedActionItems", 0)),
        processing=PipelineCounts(**raw.get("processing", {"documents": 0, "meetings": 0})),
        failed=PipelineCounts(**raw.get("failed", {"documents": 0, "meetings": 0})),
    )


def _encode_recommendations(items: Sequence[Recommendation]) -> list[dict[str, str]]:
    return [{"taskId": item.task_id, "title": item.title, "reason": item.reason} for item in items]


def _decode_recommendations(raw: Any) -> tuple[Recommendation, ...] | None:
    if raw is None:
        return None
    return tuple(Recommendation(item["taskId"], item["title"], item["reason"]) for item in raw)


class SqlDashboardStore(DashboardStore):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def find(self, owner_id: str) -> StoredSnapshot | None:
        async with self._db.connect() as conn:
            row = (
                await conn.execute(
                    select(dashboard_snapshots).where(dashboard_snapshots.c.owner_id == owner_id)
                )
            ).first()
        if row is None:
            return None
        return StoredSnapshot(
            data=decode_data(row.data),
            tasks_version=row.tasks_version,
            refreshed_at=row.refreshed_at,
            recommendations=_decode_recommendations(row.recommendations),
            recommendations_version=row.recommendations_version,
            recommendations_generated_at=row.recommendations_generated_at,
        )

    async def save(
        self, owner_id: str, data: DashboardData, tasks_version: str, refreshed_at: datetime
    ) -> None:
        values = {"data": encode_data(data), "tasks_version": tasks_version, "refreshed_at": refreshed_at}
        statement = insert(dashboard_snapshots).values(owner_id=owner_id, **values)
        async with self._db.begin() as conn:
            await conn.execute(statement.on_conflict_do_update(index_elements=["owner_id"], set_=values))

    async def save_recommendations(
        self, owner_id: str, version: str, recommendations: Sequence[Recommendation], generated_at: datetime
    ) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                update(dashboard_snapshots)
                .where(dashboard_snapshots.c.owner_id == owner_id)
                .values(
                    recommendations=_encode_recommendations(recommendations),
                    recommendations_version=version,
                    recommendations_generated_at=generated_at,
                )
            )
