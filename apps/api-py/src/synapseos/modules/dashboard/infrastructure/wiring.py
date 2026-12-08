from __future__ import annotations

from dataclasses import dataclass

import structlog
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.config import Settings
from synapseos.infra.groq import GroqClient
from synapseos.infra.jobs import JobQueues, Worker
from synapseos.infra.outbox_relay import DASHBOARD_PROJECTION
from synapseos.kernel import Clock
from synapseos.modules.dashboard.application.ports import DashboardStore, TaskPrioritiser
from synapseos.modules.dashboard.application.use_cases import (
    GetDashboard,
    GetRecommendations,
    RefreshDashboard,
)
from synapseos.modules.dashboard.infrastructure.prioritiser import GroqTaskPrioritiser
from synapseos.modules.dashboard.infrastructure.projection_worker import (
    CONCURRENCY,
    DashboardProjectionHandler,
)
from synapseos.modules.dashboard.infrastructure.sql_dashboard import SqlDashboardSource, SqlDashboardStore

logger = structlog.get_logger("dashboard")


@dataclass(frozen=True, slots=True)
class DashboardServices:
    store: DashboardStore
    prioritiser: TaskPrioritiser
    refresh: RefreshDashboard
    get_dashboard: GetDashboard
    recommendations: GetRecommendations
    projector: DashboardProjectionHandler
    worker: Worker


def build_dashboard(
    *,
    settings: Settings,
    db: AsyncEngine,
    queues: JobQueues,
    clock: Clock,
    groq: GroqClient | None,
    prioritiser: TaskPrioritiser | None = None,
) -> DashboardServices:
    if prioritiser is None:
        if groq is None:
            logger.warning("recommendations_disabled", reason="GROQ_API_KEY is not set")
        prioritiser = GroqTaskPrioritiser(groq, settings.GROQ_MODEL)
    store = SqlDashboardStore(db)
    refresh = RefreshDashboard(store, SqlDashboardSource(db), clock)
    projector = DashboardProjectionHandler(refresh)
    return DashboardServices(
        store=store,
        prioritiser=prioritiser,
        refresh=refresh,
        get_dashboard=GetDashboard(store, refresh, clock),
        recommendations=GetRecommendations(store, refresh, prioritiser, clock),
        projector=projector,
        worker=Worker(queues, DASHBOARD_PROJECTION, projector, concurrency=CONCURRENCY),
    )
