"""Domain events — the sanctioned way for one module to react to another
without either importing the other (§2.1).

Entities collect events rather than publishing them, so nothing is emitted for
a transaction that rolls back; the repository writes them to the outbox in the
same transaction as the change (§3.2).
"""

from __future__ import annotations

import dataclasses
from datetime import datetime
from typing import Any, ClassVar

from synapseos.kernel.clock import iso


def _camel(name: str) -> str:
    head, *rest = name.split("_")
    return head + "".join(part.title() for part in rest)


def _json(value: Any) -> Any:
    if isinstance(value, datetime):
        return iso(value)
    if isinstance(value, list | tuple):
        return [_json(item) for item in value]
    if isinstance(value, dict):
        return {key: _json(item) for key, item in value.items()}
    return value


@dataclasses.dataclass(frozen=True, kw_only=True)
class DomainEvent:
    event_name: ClassVar[str]
    occurred_at: datetime

    def payload(self) -> dict[str, Any]:
        """The JSON consumers read: camelCase, ISO timestamps — the shape the
        TypeScript implementation wrote, so either side can consume it."""
        body = {_camel(field.name): _json(getattr(self, field.name)) for field in dataclasses.fields(self)}
        return {"eventName": self.event_name, "correlationId": None, **body}


class AggregateRoot:
    def __init__(self) -> None:
        self._pending_events: list[DomainEvent] = []

    def _record(self, event: DomainEvent) -> None:
        self._pending_events.append(event)

    def pull_events(self) -> list[DomainEvent]:
        events, self._pending_events = self._pending_events, []
        return events

    @property
    def has_pending_events(self) -> bool:
        return bool(self._pending_events)
