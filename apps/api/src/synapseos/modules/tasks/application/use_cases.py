"""Task use cases. Each takes the request's already-authorized scope."""

from __future__ import annotations

from datetime import datetime
from typing import Any

from synapseos.kernel import Clock, NotFoundError, TaskId, WorkspaceScope, new_id
from synapseos.modules.tasks.application.ports import TaskPage, TaskQuery, TaskRepository
from synapseos.modules.tasks.domain import Task, TaskPriority, TaskStatus

_UNSET: Any = object()


def _not_found() -> NotFoundError:
    return NotFoundError("Task", "tasks.not_found")


class TaskUseCases:
    def __init__(self, tasks: TaskRepository, clock: Clock) -> None:
        self._tasks = tasks
        self._clock = clock

    async def create(
        self,
        scope: WorkspaceScope,
        *,
        title: str,
        description: str | None = None,
        priority: TaskPriority = "MEDIUM",
        due_at: datetime | None = None,
        created_from_action_item_id: str | None = None,
    ) -> Task:
        # Idempotent per action item: accepting the same item twice returns the
        # task the first acceptance created.
        if created_from_action_item_id is not None:
            existing = await self._tasks.find_by_action_item(scope, created_from_action_item_id)
            if existing is not None:
                return existing
        task = Task.create(
            id=TaskId(new_id()),
            # Always the SUBJECT: HR acting with elevated access files into the
            # employee's workspace, never its own.
            owner_id=scope.subject_user_id,
            title=title,
            description=description,
            priority=priority,
            due_at=due_at,
            created_from_action_item_id=created_from_action_item_id,
            now=self._clock.now(),
        )
        await self._tasks.save(scope, task)
        return task

    async def list(self, scope: WorkspaceScope, query: TaskQuery) -> TaskPage:
        return await self._tasks.search(scope, query)

    async def get(self, scope: WorkspaceScope, id: TaskId) -> Task:
        task = await self._tasks.find_by_id(scope, id)
        if task is None:
            raise _not_found()
        return task

    async def update(
        self,
        scope: WorkspaceScope,
        id: TaskId,
        *,
        title: str = _UNSET,
        description: str | None = _UNSET,
        priority: TaskPriority = _UNSET,
        due_at: datetime | None = _UNSET,
    ) -> Task:
        """Only the fields passed change; `None` clears a nullable field."""
        task = await self.get(scope, id)
        now = self._clock.now()
        if title is not _UNSET:
            task.rename(title, now)
        if description is not _UNSET:
            task.describe(description, now)
        if priority is not _UNSET:
            task.prioritise(priority, now)
        if due_at is not _UNSET:
            task.schedule(due_at, now)
        await self._tasks.save(scope, task)
        return task

    async def change_status(self, scope: WorkspaceScope, id: TaskId, status: TaskStatus) -> Task:
        task = await self.get(scope, id)
        task.transition_to(status, self._clock.now())
        await self._tasks.save(scope, task)
        return task

    async def delete(self, scope: WorkspaceScope, id: TaskId) -> None:
        if not await self._tasks.delete(scope, id):
            raise _not_found()

    async def summarise(self, scope: WorkspaceScope) -> dict[TaskStatus, int]:
        return await self._tasks.count_by_status(scope)
