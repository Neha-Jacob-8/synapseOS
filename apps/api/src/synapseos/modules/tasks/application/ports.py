from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass, field
from typing import Literal

from synapseos.kernel import AuditRecord, TaskId, WorkspaceScope
from synapseos.modules.tasks.domain import Task, TaskPriority, TaskStatus

TaskSortField = Literal["dueAt", "priority", "createdAt", "updatedAt", "title"]


@dataclass(frozen=True, slots=True)
class TaskFilter:
    status: Sequence[TaskStatus] | None = None
    priority: Sequence[TaskPriority] | None = None
    overdue_only: bool = False
    search: str | None = None


@dataclass(frozen=True, slots=True)
class TaskQuery:
    limit: int
    offset: int
    filter: TaskFilter = field(default_factory=TaskFilter)
    sort_by: TaskSortField = "createdAt"
    direction: Literal["asc", "desc"] = "asc"


@dataclass(frozen=True, slots=True)
class TaskPage:
    items: list[Task]
    total: int


class TaskRepository(ABC):
    """Every method takes the scope and filters on its subject — there is no
    way to reach a task without one."""

    @abstractmethod
    async def find_by_id(self, scope: WorkspaceScope, id: TaskId) -> Task | None: ...

    @abstractmethod
    async def find_by_action_item(self, scope: WorkspaceScope, action_item_id: str) -> Task | None: ...

    @abstractmethod
    async def search(self, scope: WorkspaceScope, query: TaskQuery) -> TaskPage: ...

    @abstractmethod
    async def save(self, scope: WorkspaceScope, task: Task) -> None:
        """Writes the task and its pending events in one transaction."""

    @abstractmethod
    async def reassign(self, scope: WorkspaceScope, task: Task, audit: AuditRecord) -> bool:
        """Moves the task out of the scope's workspace to `task.owner_id`, with
        its events and the audit entry, in one transaction. False when the task
        is no longer in the scope's workspace (a concurrent reassign or delete)."""

    @abstractmethod
    async def delete(self, scope: WorkspaceScope, id: TaskId) -> bool: ...

    @abstractmethod
    async def count_by_status(self, scope: WorkspaceScope) -> dict[TaskStatus, int]: ...
