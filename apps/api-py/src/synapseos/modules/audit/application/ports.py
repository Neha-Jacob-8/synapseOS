from __future__ import annotations

from abc import ABC, abstractmethod
from dataclasses import dataclass
from datetime import datetime

from synapseos.kernel import UserId


@dataclass(frozen=True, slots=True)
class AuditEntryView:
    id: str
    action: str
    actor_user_id: UserId
    actor_display_name: str
    subject_user_id: UserId | None
    subject_display_name: str | None
    justification: str | None
    correlation_id: str | None
    occurred_at: datetime


@dataclass(frozen=True, slots=True)
class AuditQueryFilter:
    limit: int
    subject_user_id: UserId | None = None
    actor_user_id: UserId | None = None
    before: datetime | None = None


class AuditQuery(ABC):
    @abstractmethod
    async def list(self, filter: AuditQueryFilter) -> list[AuditEntryView]: ...
