"""Writing to the transactional outbox (§3.2).

Called INSIDE the transaction that makes the change: an event is published if
and only if the change committed. The relay (step 4) moves rows to queues.
"""

from __future__ import annotations

from collections.abc import Iterable
from datetime import datetime
from typing import Any

from sqlalchemy import insert
from sqlalchemy.ext.asyncio import AsyncConnection

from synapseos.infra.request_context import current_request_id
from synapseos.infra.schema import outbox_events
from synapseos.infra.tracing import current_trace_context
from synapseos.kernel import DomainEvent, utc_now


def correlation_id() -> str | None:
    return (current_request_id() or "")[:64] or None


async def write_outbox(
    conn: AsyncConnection,
    *,
    event_name: str,
    aggregate_type: str,
    aggregate_id: str,
    payload: dict[str, Any],
    occurred_at: datetime | None = None,
) -> None:
    await conn.execute(
        insert(outbox_events).values(
            event_name=event_name,
            aggregate_type=aggregate_type,
            aggregate_id=aggregate_id,
            payload=payload,
            correlation_id=correlation_id(),
            trace_context=current_trace_context(),
            occurred_at=occurred_at or utc_now(),
        )
    )


async def write_events(
    conn: AsyncConnection, *, aggregate_type: str, aggregate_id: str, events: Iterable[DomainEvent]
) -> None:
    for event in events:
        await write_outbox(
            conn,
            event_name=event.event_name,
            aggregate_type=aggregate_type,
            aggregate_id=aggregate_id,
            payload=event.payload(),
            occurred_at=event.occurred_at,
        )
