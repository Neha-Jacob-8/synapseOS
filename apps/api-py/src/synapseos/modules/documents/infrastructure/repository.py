"""Documents in Postgres, scoped by owner like every workspace table."""

from __future__ import annotations

from typing import Any

from sqlalchemy import and_, delete, func, or_, select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.outbox import write_events, write_outbox
from synapseos.infra.schema import documents
from synapseos.kernel import DocumentId, UserId, WorkspaceScope
from synapseos.modules.documents.application.ports import DocumentPage, DocumentQuery, DocumentRepository
from synapseos.modules.documents.domain import Document

# Listings never carry `extracted_text`: it can be megabytes per row.
_LISTING_COLUMNS = [column for column in documents.c if column.name != "extracted_text"]


def to_document(row: Any, *, with_text: bool = True) -> Document:
    return Document(
        id=DocumentId(row.id),
        owner_id=UserId(row.owner_id),
        filename=row.filename,
        mime_type=row.mime_type,
        size_bytes=row.size_bytes,
        storage_key=row.storage_key,
        content_hash=row.content_hash,
        status=row.status,
        failure_reason=row.failure_reason,
        extracted_text=row.extracted_text if with_text else None,
        word_count=row.word_count,
        summary=row.summary,
        key_points=row.key_points,
        uploaded_at=row.uploaded_at,
        ready_at=row.ready_at,
    )


def _escape_like(value: str) -> str:
    return value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


class SqlDocumentRepository(DocumentRepository):
    def __init__(self, db: AsyncEngine) -> None:
        self._db = db

    async def _one(self, *where: Any) -> Document | None:
        async with self._db.connect() as conn:
            row = (await conn.execute(select(documents).where(*where))).first()
        return None if row is None else to_document(row)

    async def find_by_id(self, scope: WorkspaceScope, id: DocumentId) -> Document | None:
        return await self._one(documents.c.id == id, documents.c.owner_id == scope.subject_user_id)

    async def find_for_worker(self, id: DocumentId, owner_id: UserId) -> Document | None:
        # Still (id, owner): only the source of the owner differs.
        return await self._one(documents.c.id == id, documents.c.owner_id == owner_id)

    async def search(self, scope: WorkspaceScope, query: DocumentQuery) -> DocumentPage:
        conditions: list[Any] = [documents.c.owner_id == scope.subject_user_id]
        if query.status:
            conditions.append(documents.c.status.in_(list(query.status)))
        if query.search and query.search.strip():
            pattern = f"%{_escape_like(query.search)}%"
            conditions.append(or_(documents.c.filename.ilike(pattern), documents.c.summary.ilike(pattern)))
        where = and_(*conditions)
        async with self._db.connect() as conn:
            rows = await conn.execute(
                select(*_LISTING_COLUMNS)
                .where(where)
                .order_by(documents.c.uploaded_at.desc())
                .limit(query.limit)
                .offset(query.offset)
            )
            items = [to_document(row, with_text=False) for row in rows]
            total = (
                await conn.execute(select(func.count()).select_from(documents).where(where))
            ).scalar_one()
        return DocumentPage(items=items, total=total)

    async def save(self, scope: WorkspaceScope, document: Document) -> None:
        await self._persist(document, scope.subject_user_id)

    async def save_from_worker(self, document: Document) -> None:
        await self._persist(document, document.owner_id)

    async def _persist(self, document: Document, owner_id: UserId) -> None:
        events = document.pull_events()
        values = {
            "status": document.status,
            "failure_reason": document.failure_reason,
            "content_hash": document.content_hash,
            "extracted_text": document.extracted_text,
            "word_count": document.word_count,
            "summary": document.summary,
            # JSON null when absent, as the TypeScript implementation wrote it.
            "key_points": document.key_points,
            "ready_at": document.ready_at,
        }
        statement = pg_insert(documents).values(
            id=document.id,
            owner_id=owner_id,
            filename=document.filename,
            mime_type=document.mime_type,
            size_bytes=document.size_bytes,
            storage_key=document.storage_key,
            uploaded_at=document.uploaded_at,
            **values,
        )
        async with self._db.begin() as conn:
            await conn.execute(
                statement.on_conflict_do_update(
                    index_elements=[documents.c.id],
                    set_={**values, "updated_at": statement.excluded.updated_at},
                    where=documents.c.owner_id == owner_id,
                )
            )
            # The row and its events commit together, or neither does (§3.2).
            await write_events(conn, aggregate_type="Document", aggregate_id=document.id, events=events)

    async def delete(self, scope: WorkspaceScope, id: DocumentId) -> bool:
        async with self._db.begin() as conn:
            result = await conn.execute(
                delete(documents).where(documents.c.id == id, documents.c.owner_id == scope.subject_user_id)
            )
            if result.rowcount == 0:
                return False
            await write_outbox(
                conn,
                event_name="documents.deleted",
                aggregate_type="Document",
                aggregate_id=id,
                payload={"documentId": id, "ownerId": scope.subject_user_id},
            )
            return True
