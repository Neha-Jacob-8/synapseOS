"""Keeps each user's dashboard snapshot current. Every event about a user's
tasks, meetings or documents lands here; the handler rebuilds that user's
snapshot, skipping when one built after the event already exists."""

from __future__ import annotations

import json
from datetime import UTC, datetime
from typing import Final

from synapseos.infra.jobs import Job
from synapseos.modules.dashboard.application.use_cases import RefreshDashboard

CONCURRENCY: Final = 2


class DashboardProjectionHandler:
    def __init__(self, refresh: RefreshDashboard) -> None:
        self._refresh = refresh

    async def __call__(self, job: Job) -> None:
        """Any routed event carrying an `ownerId`."""
        payload = job.data.get("payload")
        owner_id = payload.get("ownerId") if isinstance(payload, dict) else None
        if not isinstance(owner_id, str):
            raise ValueError(f"Dashboard job without an owner: {json.dumps(job.data)[:200]}")
        # The event was committed before it was enqueued, so any snapshot
        # built after that already includes it.
        not_before = (
            None if job.enqueued_at_ms is None else datetime.fromtimestamp(job.enqueued_at_ms / 1000, UTC)
        )
        await self._refresh(owner_id, not_before)
        # A reassignment changes two dashboards: the task left one and joined the other.
        previous = payload.get("previousOwnerId") if isinstance(payload, dict) else None
        if isinstance(previous, str) and previous != owner_id:
            await self._refresh(previous, not_before)
