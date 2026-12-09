"""The task aggregate and its state machine."""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import ClassVar, Final, Literal, get_args

from synapseos.kernel import AggregateRoot, ConflictError, DomainEvent, TaskId, UserId, ValidationError

TaskStatus = Literal["TODO", "IN_PROGRESS", "DONE", "CANCELLED"]
TaskPriority = Literal["LOW", "MEDIUM", "HIGH", "URGENT"]
TASK_STATUSES: Final[tuple[TaskStatus, ...]] = get_args(TaskStatus)
TASK_PRIORITIES: Final[tuple[TaskPriority, ...]] = get_args(TaskPriority)

_ALLOWED: Final[dict[TaskStatus, tuple[TaskStatus, ...]]] = {
    "TODO": ("IN_PROGRESS", "DONE", "CANCELLED"),
    "IN_PROGRESS": ("TODO", "DONE", "CANCELLED"),
    "DONE": ("TODO", "IN_PROGRESS"),
    "CANCELLED": ("TODO",),
}

MAX_TITLE = 200
MAX_DESCRIPTION = 10_000


@dataclass(frozen=True, kw_only=True)
class TaskCreated(DomainEvent):
    event_name: ClassVar[str] = "tasks.created"
    task_id: TaskId
    owner_id: UserId
    title: str


@dataclass(frozen=True, kw_only=True)
class TaskChanged(DomainEvent):
    event_name: ClassVar[str] = "tasks.changed"
    task_id: TaskId
    owner_id: UserId


@dataclass(frozen=True, kw_only=True)
class TaskReassigned(DomainEvent):
    """Both owners' read models change: consumers refresh `ownerId` AND
    `previousOwnerId`."""

    event_name: ClassVar[str] = "tasks.reassigned"
    task_id: TaskId
    owner_id: UserId
    previous_owner_id: UserId
    reassigned_by: UserId


@dataclass(frozen=True, kw_only=True)
class TaskCompleted(DomainEvent):
    event_name: ClassVar[str] = "tasks.completed"
    task_id: TaskId
    owner_id: UserId
    completed_at: datetime


def _title(raw: str) -> str:
    title = raw.strip()
    if not title:
        raise ValidationError("Title is required", "tasks.title_required")
    if len(title) > MAX_TITLE:
        raise ValidationError(f"Title must be at most {MAX_TITLE} characters", "tasks.title_too_long")
    return title


def _description(raw: str | None) -> str | None:
    if raw is None:
        return None
    description = raw.strip()
    if not description:
        return None
    if len(description) > MAX_DESCRIPTION:
        raise ValidationError(
            f"Description must be at most {MAX_DESCRIPTION} characters", "tasks.description_too_long"
        )
    return description


class Task(AggregateRoot):
    def __init__(
        self,
        *,
        id: TaskId,
        owner_id: UserId,
        title: str,
        description: str | None,
        status: TaskStatus,
        priority: TaskPriority,
        due_at: datetime | None,
        completed_at: datetime | None,
        created_from_action_item_id: str | None,
        created_at: datetime,
        updated_at: datetime,
    ) -> None:
        super().__init__()
        self.id = id
        self.owner_id = owner_id
        self._title = title
        self._description = description
        self._status: TaskStatus = status
        self._priority: TaskPriority = priority
        self._due_at = due_at
        self._completed_at = completed_at
        self.created_from_action_item_id = created_from_action_item_id
        self.created_at = created_at
        self._updated_at = updated_at

    @property
    def title(self) -> str:
        return self._title

    @property
    def description(self) -> str | None:
        return self._description

    @property
    def due_at(self) -> datetime | None:
        return self._due_at

    @property
    def completed_at(self) -> datetime | None:
        return self._completed_at

    @property
    def updated_at(self) -> datetime:
        return self._updated_at

    @property
    def status(self) -> TaskStatus:
        return self._status

    @property
    def priority(self) -> TaskPriority:
        return self._priority

    @property
    def is_open(self) -> bool:
        return self._status in ("TODO", "IN_PROGRESS")

    def is_overdue(self, now: datetime) -> bool:
        return self.is_open and self._due_at is not None and self._due_at < now

    @classmethod
    def create(
        cls,
        *,
        id: TaskId,
        owner_id: UserId,
        title: str,
        now: datetime,
        description: str | None = None,
        priority: TaskPriority = "MEDIUM",
        due_at: datetime | None = None,
        created_from_action_item_id: str | None = None,
    ) -> Task:
        task = cls(
            id=id,
            owner_id=owner_id,
            title=_title(title),
            description=_description(description),
            status="TODO",
            priority=priority,
            due_at=due_at,
            completed_at=None,
            created_from_action_item_id=created_from_action_item_id,
            created_at=now,
            updated_at=now,
        )
        task._record(TaskCreated(task_id=task.id, owner_id=owner_id, title=task.title, occurred_at=now))
        return task

    def rename(self, title: str, now: datetime) -> None:
        self._title = _title(title)
        self._touch(now)

    def describe(self, description: str | None, now: datetime) -> None:
        self._description = _description(description)
        self._touch(now)

    def prioritise(self, priority: TaskPriority, now: datetime) -> None:
        self._priority = priority
        self._touch(now)

    def schedule(self, due_at: datetime | None, now: datetime) -> None:
        self._due_at = due_at
        self._touch(now)

    def transition_to(self, status: TaskStatus, now: datetime) -> None:
        if status == self._status:
            raise ConflictError(f"Task is already {status}", "tasks.status_unchanged", {"status": status})
        if status not in _ALLOWED[self._status]:
            raise ConflictError(
                f"A {self._status} task cannot move to {status}",
                "tasks.invalid_transition",
                {"from": self._status, "to": status},
            )
        self._status = status
        if status == "DONE":
            self._completed_at = now
            self._record(
                TaskCompleted(task_id=self.id, owner_id=self.owner_id, completed_at=now, occurred_at=now)
            )
        else:
            self._completed_at = None
        self._touch(now)

    def reassign(self, new_owner_id: UserId, *, by: UserId, now: datetime) -> UserId:
        """The ONE way `owner_id` changes after creation (§1.3 invariant 1).
        Who may call it, and who may receive the task, is the use case's
        business; the aggregate only refuses a no-op. Returns the previous owner."""
        if new_owner_id == self.owner_id:
            raise ConflictError("The task already belongs to that person", "tasks.already_owned")
        previous = self.owner_id
        self.owner_id = new_owner_id
        self._updated_at = now
        self._record(
            TaskReassigned(
                task_id=self.id,
                owner_id=new_owner_id,
                previous_owner_id=previous,
                reassigned_by=by,
                occurred_at=now,
            )
        )
        return previous

    def _touch(self, now: datetime) -> None:
        self._updated_at = now
        # One event per save is enough for consumers to re-read the task.
        if not self.has_pending_events:
            self._record(TaskChanged(task_id=self.id, owner_id=self.owner_id, occurred_at=now))
