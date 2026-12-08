from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from typing import Literal

import structlog

from synapseos.kernel import Clock, WorkspaceScope
from synapseos.modules.dashboard.application.ports import (
    DashboardSource,
    DashboardStore,
    StoredSnapshot,
    TaskPrioritiser,
)
from synapseos.modules.dashboard.domain import DashboardView, Recommendation, tasks_fingerprint, view_of

logger = structlog.get_logger("dashboard")


class RefreshDashboard:
    """Rebuild one user's snapshot. Called by the projection worker for every
    event about that user, and by a read that finds no snapshot yet.

    `not_before` collapses bursts: an event enqueued at T is already reflected
    in any snapshot built after T (the event was committed with its data,
    before the relay picked it up), so twenty events from one bulk change cost
    one rebuild, not twenty."""

    def __init__(self, store: DashboardStore, source: DashboardSource, clock: Clock) -> None:
        self._store = store
        self._source = source
        self._clock = clock

    async def __call__(
        self, owner_id: str, not_before: datetime | None = None
    ) -> StoredSnapshot | Literal["fresh"]:
        if not_before is not None:
            current = await self._store.find(owner_id)
            if current is not None and current.refreshed_at >= not_before:
                return "fresh"

        now = self._clock.now()
        data = await self._source.compute(owner_id, now)
        await self._store.save(owner_id, data, tasks_fingerprint(data.open_tasks), now)
        saved = await self._store.find(owner_id)
        if saved is None:  # pragma: no cover — written a moment ago
            raise RuntimeError("Dashboard snapshot vanished after saving")
        return saved


async def _snapshot_of(store: DashboardStore, refresh: RefreshDashboard, owner_id: str) -> StoredSnapshot:
    snapshot = await store.find(owner_id)
    if snapshot is not None:
        return snapshot
    # First visit, or the projection was wiped: build it now.
    built = await refresh(owner_id)
    if built == "fresh":  # pragma: no cover — only with not_before
        raise RuntimeError("A forced rebuild reported fresh")
    return built


class GetDashboard:
    def __init__(self, store: DashboardStore, refresh: RefreshDashboard, clock: Clock) -> None:
        self._store = store
        self._refresh = refresh
        self._clock = clock

    async def __call__(self, scope: WorkspaceScope) -> DashboardView:
        """One primary-key read in the steady state."""
        snapshot = await _snapshot_of(self._store, self._refresh, scope.subject_user_id)
        return view_of(snapshot.data, snapshot.refreshed_at, self._clock.now())


@dataclass(frozen=True, slots=True)
class RecommendationsResult:
    status: Literal["ready", "empty", "unavailable"]
    items: tuple[Recommendation, ...] = ()
    generated_at: datetime | None = None
    # True when served from cache because the task set has not changed.
    cached: bool = False


class GetRecommendations:
    """What to work on next. Recomputed only when the open-task set has
    changed since the last suggestion (§3.4) — at most once per change, and
    only for someone who actually looks, rather than for every user on every
    edit."""

    def __init__(
        self, store: DashboardStore, refresh: RefreshDashboard, prioritiser: TaskPrioritiser, clock: Clock
    ) -> None:
        self._store = store
        self._refresh = refresh
        self._prioritiser = prioritiser
        self._clock = clock

    async def __call__(self, scope: WorkspaceScope) -> RecommendationsResult:
        if not self._prioritiser.is_available:
            return RecommendationsResult("unavailable")

        owner_id = scope.subject_user_id
        current = await _snapshot_of(self._store, self._refresh, owner_id)
        if not current.data.open_tasks:
            return RecommendationsResult("empty")

        if (
            current.recommendations is not None
            and current.recommendations_version == current.tasks_version
            and current.recommendations_generated_at is not None
        ):
            return RecommendationsResult(
                "ready", current.recommendations, current.recommendations_generated_at, cached=True
            )

        now = self._clock.now()
        try:
            items = await self._prioritiser.prioritise(current.data.open_tasks, now)
        except Exception:
            # Suggestions are optional; their failure must never break the page.
            logger.warning("task_prioritisation_failed", owner_id=owner_id, exc_info=True)
            return RecommendationsResult("unavailable")
        await self._store.save_recommendations(owner_id, current.tasks_version, items, now)
        return RecommendationsResult("ready", tuple(items), now, cached=False)
