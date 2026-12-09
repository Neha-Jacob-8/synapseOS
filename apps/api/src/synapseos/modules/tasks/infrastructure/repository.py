"""Tasks in Postgres. The scope's subject becomes the `owner_id` predicate of
every statement — the one place workspace isolation turns into SQL."""

from __future__ import annotations

from typing import Any

from sqlalchemy import and_, delete, func, insert, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.db import is_unique_violation
from synapseos.infra.outbox import correlation_id, write_events, write_outbox
from synapseos.infra.row_security import as_system
from synapseos.infra.schema import audit_entries, tasks
from synapseos.kernel import AuditRecord, ConflictError, TaskId, UserId, WorkspaceScope, utc_now
from synapseos.modules.tasks.application.ports import TaskPage, TaskQuery, TaskRepository
from synapseos.modules.tasks.domain import TASK_STATUSES, Task, TaskStatus

_SORT_COLUMNS = {
    "createdAt": tasks.c.created_at,
    "updatedAt": tasks.c.updated_at,
    "title": tasks.c.title,
}


def to_task(row: Any) -> Task:
    return Task(
        id=TaskId(row.id),
        owner_id=UserId(row.owner_id),
        title=row.title,
        description=row.description,
        status=row.status,
        priority=row.priority,
        due_at=row.due_at,
        completed_at=row.completed_at,
        created_from_action_item_id=row.created_from_action_item_id,
        created_at=row.created_at,
        updated_at=row.updated_at,
    )


def escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class SqlTaskRepository(TaskRepository):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    @staticmethod
    def _owned(scope: WorkspaceScope) -> Any:
        return tasks.c.owner_id == scope.subject_user_id

    async def _one(self, *where: Any) -> Task | None:
        async with self._db.connect() as conn:
            row = (await conn.execute(select(tasks).where(*where))).first()
        return None if row is None else to_task(row)

    async def find_by_id(self, scope: WorkspaceScope, id: TaskId) -> Task | None:
        return await self._one(tasks.c.id == id, self._owned(scope))

    async def find_by_action_item(self, scope: WorkspaceScope, action_item_id: str) -> Task | None:
        return await self._one(tasks.c.created_from_action_item_id == action_item_id, self._owned(scope))

    async def search(self, scope: WorkspaceScope, query: TaskQuery) -> TaskPage:
        conditions: list[Any] = [self._owned(scope)]
        f = query.filter
        if f.overdue_only:
            # Overdue means OPEN and past due; it supersedes a status filter.
            conditions += [tasks.c.status.in_(["TODO", "IN_PROGRESS"]), tasks.c.due_at < utc_now()]
        elif f.status:
            conditions.append(tasks.c.status.in_(list(f.status)))
        if f.priority:
            conditions.append(tasks.c.priority.in_(list(f.priority)))
        if f.search and f.search.strip():
            pattern = f"%{escape_like(f.search)}%"
            conditions.append(or_(tasks.c.title.ilike(pattern), tasks.c.description.ilike(pattern)))
        where = and_(*conditions)

        ascending = query.direction == "asc"
        if query.sort_by == "priority":
            # The enum runs LOW→URGENT; "ascending priority" in the UI means
            # most urgent first.
            order = [
                tasks.c.priority.desc() if ascending else tasks.c.priority.asc(),
                tasks.c.created_at.desc(),
            ]
        elif query.sort_by == "dueAt":
            # Undated tasks last either way: no due date is not "very late".
            due = tasks.c.due_at.asc() if ascending else tasks.c.due_at.desc()
            order = [due.nulls_last(), tasks.c.created_at.desc()]
        else:
            column = _SORT_COLUMNS[query.sort_by]
            order = [column.asc() if ascending else column.desc()]

        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(tasks).where(where).order_by(*order).limit(query.limit).offset(query.offset)
            )
            items = [to_task(row) for row in rows]
            total = (await conn.execute(select(func.count()).select_from(tasks).where(where))).scalar_one()
        return TaskPage(items=items, total=total)

    async def save(self, scope: WorkspaceScope, task: Task) -> None:
        events = task.pull_events()
        values = {
            "title": task.title,
            "description": task.description,
            "status": task.status,
            "priority": task.priority,
            "due_at": task.due_at,
            "completed_at": task.completed_at,
            "updated_at": task.updated_at,
        }
        statement = pg_insert(tasks).values(
            id=task.id,
            owner_id=scope.subject_user_id,
            created_from_action_item_id=task.created_from_action_item_id,
            created_at=task.created_at,
            **values,
        )
        try:
            async with self._db.begin() as conn:
                await conn.execute(
                    statement.on_conflict_do_update(
                        index_elements=[tasks.c.id],
                        set_=values,
                        # Never let an upsert cross workspaces.
                        where=tasks.c.owner_id == scope.subject_user_id,
                    )
                )
                await write_events(conn, aggregate_type="Task", aggregate_id=task.id, events=events)
        except IntegrityError as error:
            if is_unique_violation(error) and "created_from_action_item_id" in str(error.orig):
                raise ConflictError(
                    "A task was already created from this action item", "tasks.action_item_already_linked"
                ) from None
            raise

    async def reassign(self, scope: WorkspaceScope, task: Task, audit: AuditRecord) -> bool:
        # The one write that moves a row OUT of the subject's workspace, which
        # row-level security rightly refuses to a subject-bound connection. It
        # runs as the system, still confined by the source-workspace predicate
        # below; the use case has already authorized both ends.
        with as_system():
            return await self._reassign(scope, task, audit)

    async def _reassign(self, scope: WorkspaceScope, task: Task, audit: AuditRecord) -> bool:
        async with self._db.begin() as conn:
            # Still in the source workspace? A concurrent reassign or delete
            # leaves zero rows, and nothing below is written.
            result = await conn.execute(
                update(tasks)
                .where(tasks.c.id == task.id, self._owned(scope))
                .values(owner_id=task.owner_id, updated_at=task.updated_at)
            )
            if result.rowcount == 0:
                return False
            await write_events(conn, aggregate_type="Task", aggregate_id=task.id, events=task.pull_events())
            # Same transaction: a reassignment without its audit entry cannot exist.
            await conn.execute(
                insert(audit_entries).values(
                    action=audit.action,
                    actor_user_id=audit.actor_user_id,
                    subject_user_id=audit.subject_user_id,
                    metadata=audit.metadata,
                    correlation_id=correlation_id(),
                )
            )
            return True

    async def delete(self, scope: WorkspaceScope, id: TaskId) -> bool:
        async with self._db.begin() as conn:
            result = await conn.execute(delete(tasks).where(tasks.c.id == id, self._owned(scope)))
            if result.rowcount == 0:
                return False
            await write_outbox(
                conn,
                event_name="tasks.deleted",
                aggregate_type="Task",
                aggregate_id=id,
                payload={"taskId": id, "ownerId": scope.subject_user_id},
            )
            return True

    async def count_by_status(self, scope: WorkspaceScope) -> dict[TaskStatus, int]:
        counts: dict[TaskStatus, int] = dict.fromkeys(TASK_STATUSES, 0)
        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(tasks.c.status, func.count()).where(self._owned(scope)).group_by(tasks.c.status)
            )
            for status, count in rows:
                counts[status] = count
        return counts
