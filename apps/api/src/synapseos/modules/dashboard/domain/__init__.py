"""The dashboard read model.

`DashboardData` is what the projection stores; `DashboardView` is what the
API returns. The split is about TIME: whether a task is overdue changes at
midnight with no event to say so, so the projection stores due dates and the
view works out "overdue" and "due this week" against the clock on every read.
Everything else is stored as it will be shown.

Dates inside the projection are ISO strings, exactly as stored in the JSON
column — the TypeScript implementation wrote the same shape.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Final, Literal

OpenTaskStatus = Literal["TODO", "IN_PROGRESS"]

UPCOMING_TASKS: Final = 5


@dataclass(frozen=True, slots=True)
class ProjectedTask:
    id: str
    title: str
    status: OpenTaskStatus
    priority: str
    due_at: str | None


@dataclass(frozen=True, slots=True)
class ProjectedMeeting:
    id: str
    title: str
    status: str
    held_at: str
    undecided_action_items: int


@dataclass(frozen=True, slots=True)
class ProjectedDocument:
    id: str
    filename: str
    status: str
    uploaded_at: str


@dataclass(frozen=True, slots=True)
class PipelineCounts:
    documents: int
    meetings: int


@dataclass(frozen=True, slots=True)
class DashboardData:
    # Open tasks (TODO and IN_PROGRESS), soonest due first, capped.
    open_tasks: tuple[ProjectedTask, ...]
    open_task_count: int
    # Completion times over the last 30 days, for "done this week".
    recent_completions: tuple[str, ...]
    recent_meetings: tuple[ProjectedMeeting, ...]
    recent_documents: tuple[ProjectedDocument, ...]
    undecided_action_items: int
    processing: PipelineCounts
    failed: PipelineCounts


@dataclass(frozen=True, slots=True)
class TaskCounts:
    open: int
    in_progress: int
    overdue: int
    due_today: int
    due_this_week: int
    completed_this_week: int


@dataclass(frozen=True, slots=True)
class UpcomingTask:
    task: ProjectedTask
    overdue: bool


@dataclass(frozen=True, slots=True)
class DashboardView:
    tasks: TaskCounts
    upcoming_tasks: tuple[UpcomingTask, ...]
    recent_meetings: tuple[ProjectedMeeting, ...]
    recent_documents: tuple[ProjectedDocument, ...]
    undecided_action_items: int
    processing: PipelineCounts
    failed: PipelineCounts
    refreshed_at: datetime


@dataclass(frozen=True, slots=True)
class Recommendation:
    task_id: str
    title: str
    reason: str


def _parse(value: str) -> datetime:
    return datetime.fromisoformat(value)


def view_of(data: DashboardData, refreshed_at: datetime, now: datetime) -> DashboardView:
    today = now.astimezone(UTC).replace(hour=0, minute=0, second=0, microsecond=0)
    tomorrow = today + timedelta(days=1)
    week_end = today + timedelta(days=7)

    def due(task: ProjectedTask) -> datetime | None:
        return None if task.due_at is None else _parse(task.due_at)

    def is_overdue(task: ProjectedTask) -> bool:
        at = due(task)
        return at is not None and at < now

    def due_before(task: ProjectedTask, end: datetime) -> bool:
        at = due(task)
        return at is not None and now <= at < end

    week_start = today - timedelta(days=6)
    return DashboardView(
        tasks=TaskCounts(
            open=data.open_task_count,
            in_progress=sum(1 for task in data.open_tasks if task.status == "IN_PROGRESS"),
            overdue=sum(1 for task in data.open_tasks if is_overdue(task)),
            due_today=sum(1 for task in data.open_tasks if due_before(task, tomorrow)),
            due_this_week=sum(1 for task in data.open_tasks if due_before(task, week_end)),
            completed_this_week=sum(1 for at in data.recent_completions if _parse(at) >= week_start),
        ),
        # Overdue first, then soonest due; undated work after anything dated.
        upcoming_tasks=tuple(
            UpcomingTask(task, is_overdue(task)) for task in data.open_tasks[:UPCOMING_TASKS]
        ),
        recent_meetings=data.recent_meetings,
        recent_documents=data.recent_documents,
        undecided_action_items=data.undecided_action_items,
        processing=data.processing,
        failed=data.failed,
        refreshed_at=refreshed_at,
    )


_FNV_OFFSET: Final = 0x811C9DC5
_FNV_PRIME: Final = 0x01000193
_MASK: Final = 0xFFFFFFFF


def _utf16_units(text: str) -> list[int]:
    raw = text.encode("utf-16-be")
    return [int.from_bytes(raw[index : index + 2], "big") for index in range(0, len(raw), 2)]


def tasks_fingerprint(tasks: tuple[ProjectedTask, ...] | list[ProjectedTask]) -> str:
    """Fingerprint of the open-task set, for deciding when recommendations are
    stale. Order-independent, and only over what a recommendation reasons
    about — a renamed task changes it, a refreshed snapshot of the same tasks
    does not.

    Bit-for-bit the TypeScript function (UTF-16 code units, JS sort order),
    so a snapshot written by either implementation is judged the same way."""
    canonical = "\n".join(
        sorted(
            (f"{task.id}|{task.title}|{task.status}|{task.priority}|{task.due_at or ''}" for task in tasks),
            key=lambda line: line.encode("utf-16-be"),
        )
    )
    # FNV-1a, 64-bit as two 32-bit halves: stable, dependency-free, and this
    # is a change detector, not a security boundary.
    h1, h2 = _FNV_OFFSET, _FNV_PRIME
    for code in _utf16_units(canonical):
        h1 = ((h1 ^ code) * _FNV_PRIME) & _MASK
        h2 = ((h2 ^ code) * _FNV_OFFSET) & _MASK
    return f"{len(tasks)}-{h1:08x}{h2:08x}"
