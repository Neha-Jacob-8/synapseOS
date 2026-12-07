"""The audit trail in Postgres. Entries are append-only: nothing in the API
updates or deletes them."""

from __future__ import annotations

from typing import Any

from sqlalchemy import insert, select
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.request_context import current_request_id
from synapseos.infra.schema import audit_entries, identities
from synapseos.kernel import AuditRecord, AuditTrail, ElevatedAccessRecord, UserId
from synapseos.modules.audit.application.ports import AuditEntryView, AuditQuery, AuditQueryFilter


class SqlAuditTrail(AuditTrail):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def _write(self, **values: Any) -> None:
        async with self._db.begin() as conn:
            # The request id, so an entry ties back to its log lines. Clipped to
            # the column: a long client-supplied id must not fail the write — for
            # elevated access that would deny the request.
            correlation_id = (current_request_id() or "")[:64] or None
            await conn.execute(insert(audit_entries).values(correlation_id=correlation_id, **values))

    async def record_elevated_access(self, record: ElevatedAccessRecord) -> None:
        await self._write(
            action="WORKSPACE_ELEVATED_ACCESS",
            actor_user_id=record.actor_user_id,
            subject_user_id=record.subject_user_id,
            justification=record.justification,
        )

    async def record(self, entry: AuditRecord) -> None:
        await self._write(
            action=entry.action,
            actor_user_id=entry.actor_user_id,
            subject_user_id=entry.subject_user_id,
            metadata=entry.metadata,
        )


class SqlAuditQuery(AuditQuery):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def list(self, filter: AuditQueryFilter) -> list[AuditEntryView]:
        actor = identities.alias("actor")
        subject = identities.alias("subject")
        query = (
            select(
                audit_entries,
                actor.c.display_name.label("actor_display_name"),
                subject.c.display_name.label("subject_display_name"),
            )
            .join(actor, actor.c.id == audit_entries.c.actor_user_id)
            .outerjoin(subject, subject.c.id == audit_entries.c.subject_user_id)
            .order_by(audit_entries.c.occurred_at.desc())
            .limit(filter.limit)
        )
        if filter.subject_user_id is not None:
            query = query.where(audit_entries.c.subject_user_id == filter.subject_user_id)
        if filter.actor_user_id is not None:
            query = query.where(audit_entries.c.actor_user_id == filter.actor_user_id)
        if filter.before is not None:
            query = query.where(audit_entries.c.occurred_at < filter.before)

        async with self._db.connect() as conn:
            rows = await conn.execute(query)
        return [
            AuditEntryView(
                id=row.id,
                action=row.action,
                actor_user_id=UserId(row.actor_user_id),
                actor_display_name=row.actor_display_name,
                subject_user_id=None if row.subject_user_id is None else UserId(row.subject_user_id),
                subject_display_name=row.subject_display_name,
                justification=row.justification,
                correlation_id=row.correlation_id,
                occurred_at=row.occurred_at,
            )
            for row in rows
        ]
