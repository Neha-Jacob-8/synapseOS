"""Moves committed outbox rows onto job queues (§3.2).

At-least-once: a row is marked published only after every queue accepted it,
so a crash in between republishes — and the job id (`outbox-<row id>`)
collapses the duplicate into the job already queued.
"""

from __future__ import annotations

import asyncio
import contextlib
from typing import Final

import structlog
from sqlalchemy import func, select, update
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.jobs import JobQueues
from synapseos.infra.schema import outbox_events
from synapseos.kernel import utc_now

MEETING_PROCESSING: Final = "meeting-processing"
DOCUMENT_INGESTION: Final = "document-ingestion"
SEARCH_INDEXING: Final = "search-indexing"
DASHBOARD_PROJECTION: Final = "dashboard-projection"

# One event can matter to several consumers; each gets its own copy.
ROUTES: Final[dict[str, tuple[str, ...]]] = {
    "documents.ingested": (DOCUMENT_INGESTION, DASHBOARD_PROJECTION),
    "documents.retry_requested": (DOCUMENT_INGESTION, DASHBOARD_PROJECTION),
    "meetings.transcription_requested": (MEETING_PROCESSING, DASHBOARD_PROJECTION),
    "meetings.summary_requested": (MEETING_PROCESSING, DASHBOARD_PROJECTION),
    "tasks.created": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "tasks.changed": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "tasks.completed": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "tasks.deleted": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "tasks.reassigned": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "documents.indexable": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "documents.deleted": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "meetings.indexable": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "meetings.deleted": (SEARCH_INDEXING, DASHBOARD_PROJECTION),
    "documents.failed": (DASHBOARD_PROJECTION,),
    "meetings.failed": (DASHBOARD_PROJECTION,),
    "meetings.action_item_resolved": (DASHBOARD_PROJECTION,),
}

BATCH_SIZE: Final = 100
POLL_SECONDS: Final = 1.0
MAX_ATTEMPTS: Final = 10

logger = structlog.get_logger("outbox")


class OutboxRelay:
    def __init__(self, db: AsyncEngine, queues: JobQueues) -> None:
        self._db = db
        self._queues = queues
        self._lock = asyncio.Lock()
        self._task: asyncio.Task[None] | None = None
        self._stopping = asyncio.Event()

    async def drain(self) -> int:
        """Publish one batch. Returns how many events were published."""
        if self._lock.locked():
            return 0
        async with self._lock:
            async with self._db.connect() as conn:
                pending = (
                    await conn.execute(
                        select(outbox_events)
                        .where(
                            outbox_events.c.published_at.is_(None), outbox_events.c.attempts < MAX_ATTEMPTS
                        )
                        .order_by(outbox_events.c.occurred_at)
                        .limit(BATCH_SIZE)
                    )
                ).all()

            published = 0
            for event in pending:
                queues = ROUTES.get(event.event_name)
                if queues is None:
                    # Marked handled so the relay does not spin on it forever.
                    logger.warning("outbox_event_unroutable", event_name=event.event_name, id=str(event.id))
                    await self._mark_published(event.id)
                    continue
                try:
                    for queue in queues:
                        await self._queues.enqueue(
                            queue,
                            event.event_name,
                            {
                                "eventName": event.event_name,
                                "aggregateType": event.aggregate_type,
                                "aggregateId": str(event.aggregate_id),
                                "correlationId": event.correlation_id,
                                "payload": event.payload,
                                # Only when traced: untraced jobs keep the TypeScript shape.
                                **({"traceContext": event.trace_context} if event.trace_context else {}),
                            },
                            job_id=f"outbox-{event.id}",
                        )
                    await self._mark_published(event.id)
                    published += 1
                except Exception as error:
                    logger.exception("outbox_publish_failed", id=str(event.id), event_name=event.event_name)
                    async with self._db.begin() as conn:
                        await conn.execute(
                            update(outbox_events)
                            .where(outbox_events.c.id == event.id)
                            .values(attempts=outbox_events.c.attempts + 1, last_error=str(error)[:2_000])
                        )
            return published

    async def _mark_published(self, id: object) -> None:
        async with self._db.begin() as conn:
            await conn.execute(
                update(outbox_events).where(outbox_events.c.id == id).values(published_at=utc_now())
            )

    async def stuck_count(self) -> int:
        """Events that exhausted their attempts. Growth here means a queue has
        been unreachable for a long time."""
        async with self._db.connect() as conn:
            count: int = (
                await conn.execute(
                    select(func.count())
                    .select_from(outbox_events)
                    .where(outbox_events.c.published_at.is_(None), outbox_events.c.attempts >= MAX_ATTEMPTS)
                )
            ).scalar_one()
        return count

    async def _loop(self) -> None:
        while not self._stopping.is_set():
            try:
                await self.drain()
            except Exception:
                logger.exception("outbox_drain_failed")
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._stopping.wait(), timeout=POLL_SECONDS)

    def start(self) -> None:
        self._stopping.clear()
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self._stopping.set()
        if self._task is not None:
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
