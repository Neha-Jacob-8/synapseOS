from __future__ import annotations

from abc import ABC, abstractmethod
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import datetime

from synapseos.modules.dashboard.domain import DashboardData, ProjectedTask, Recommendation


@dataclass(frozen=True, slots=True)
class StoredSnapshot:
    data: DashboardData
    tasks_version: str
    refreshed_at: datetime
    recommendations: tuple[Recommendation, ...] | None
    recommendations_version: str | None
    recommendations_generated_at: datetime | None


class DashboardStore(ABC):
    """The read model's storage. Keyed by owner — a dashboard is only ever
    read for the subject of an authorized scope."""

    @abstractmethod
    async def find(self, owner_id: str) -> StoredSnapshot | None: ...

    @abstractmethod
    async def save(
        self, owner_id: str, data: DashboardData, tasks_version: str, refreshed_at: datetime
    ) -> None:
        """Recommendations are left alone: their version says whether they still apply."""

    @abstractmethod
    async def save_recommendations(
        self, owner_id: str, version: str, recommendations: Sequence[Recommendation], generated_at: datetime
    ) -> None: ...


class DashboardSource(ABC):
    """Builds a user's projection from the source of truth."""

    @abstractmethod
    async def compute(self, owner_id: str, now: datetime) -> DashboardData: ...


class TaskPrioritiser(ABC):
    """Suggests what to work on next (§3.4: low effort, cached). Optional:
    without a model, the dashboard still renders and says recommendations
    are off."""

    @property
    @abstractmethod
    def is_available(self) -> bool: ...

    @abstractmethod
    async def prioritise(self, tasks: Sequence[ProjectedTask], now: datetime) -> list[Recommendation]: ...
