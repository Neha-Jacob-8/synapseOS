"""Keeps the search index in step with tasks, documents and meetings.

Reads the SOURCE ROW at index time rather than trusting the event payload: by
the time the job runs the row may have changed again, and indexing the stale
payload would leave the index one edit behind. Reading current state also
makes the job idempotent.

This is the one place that reads other modules' tables directly. The
alternative — importing every indexed module's repository — would make search
depend on all of them; a read-only projection confined to this file is the
lesser coupling.
"""

from __future__ import annotations

import json
from typing import Final

import structlog
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.jobs import Job
from synapseos.infra.schema import documents, meetings, tasks, transcript_segments
from synapseos.modules.search.application.ports import IndexableEntity
from synapseos.modules.search.application.use_cases import IndexEntity

CONCURRENCY: Final = 4
BACKFILL_INTERVAL_SECONDS: Final = 15.0

logger = structlog.get_logger("search")


class SearchIndexingHandler:
    def __init__(self, db: AsyncEngine, index: IndexEntity) -> None:
        self._db = db
        self._index = index

    async def __call__(self, job: Job) -> None:
        aggregate_id = job.data.get("aggregateId")
        aggregate_type = job.data.get("aggregateType")
        if not isinstance(aggregate_id, str):
            raise ValueError(f"Malformed indexing job: {json.dumps(job.data)[:200]}")
        if aggregate_type == "Task":
            await self.index_task(aggregate_id)
        elif aggregate_type == "Document":
            await self.index_document(aggregate_id)
        elif aggregate_type == "Meeting":
            await self.index_meeting(aggregate_id)
        else:
            logger.warning("indexing_job_for_unknown_aggregate", aggregate_type=aggregate_type)

    async def index_task(self, task_id: str) -> None:
        async with self._db.connect() as conn:
            task = (await conn.execute(select(tasks).where(tasks.c.id == task_id))).first()
        if task is None:
            # Deleted since the event — which is also how deletion is handled.
            await self._index.remove("TASK", task_id)
            return
        await self._index.upsert(
            IndexableEntity(
                entity_type="TASK",
                entity_id=task_id,
                owner_id=str(task.owner_id),
                title=task.title,
                content=f"{task.title}\n{task.description or ''}".strip(),
                source_updated_at=task.updated_at,
            )
        )

    async def index_document(self, document_id: str) -> None:
        async with self._db.connect() as conn:
            document = (await conn.execute(select(documents).where(documents.c.id == document_id))).first()
        if document is None:
            await self._index.remove("DOCUMENT", document_id)
            return
        # Nothing worth searching before extraction: a filename-only hit with
        # an empty snippet reads as broken search.
        body = document.extracted_text if document.extracted_text is not None else document.summary
        if body is None or not body.strip():
            return
        await self._index.upsert(
            IndexableEntity(
                entity_type="DOCUMENT",
                entity_id=document_id,
                owner_id=str(document.owner_id),
                title=document.filename,
                # Summary first: dense and human-written.
                content=f"{document.summary or ''}\n\n{body}".strip(),
                source_updated_at=document.updated_at,
            )
        )

    async def index_meeting(self, meeting_id: str) -> None:
        """One entry per meeting — title, summary and the whole transcript."""
        async with self._db.connect() as conn:
            meeting = (await conn.execute(select(meetings).where(meetings.c.id == meeting_id))).first()
            segments = (
                await conn.execute(
                    select(transcript_segments.c.speaker, transcript_segments.c.text)
                    .where(transcript_segments.c.meeting_id == meeting_id)
                    .order_by(transcript_segments.c.position)
                )
            ).all()
        if meeting is None:
            await self._index.remove("MEETING", meeting_id)
            return
        # Searchable once there is a transcript, whatever the summary is doing.
        if meeting.transcribed_at is None:
            return
        transcript = "\n".join(
            segment.text if segment.speaker is None else f"{segment.speaker}: {segment.text}"
            for segment in segments
        )
        if not transcript.strip() and meeting.summary is None:
            return
        await self._index.upsert(
            IndexableEntity(
                entity_type="MEETING",
                entity_id=meeting_id,
                owner_id=str(meeting.owner_id),
                title=meeting.title,
                content="\n\n".join(
                    part for part in (meeting.title, meeting.summary or "", transcript) if part
                ),
                source_updated_at=meeting.updated_at,
            )
        )
