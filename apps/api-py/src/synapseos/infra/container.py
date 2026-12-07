"""Everything the app needs, built once at start-up.

Explicit wiring rather than a DI framework: a module's dependencies are
listed where they are constructed, and a test replaces one by building the
container with an override.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from sqlalchemy.ext.asyncio import AsyncEngine, AsyncSession, async_sessionmaker

from synapseos.infra.config import Settings
from synapseos.infra.db import create_engine, create_session_factory
from synapseos.kernel import Clock, SystemClock
from synapseos.modules.health import HealthProbe
from synapseos.modules.health.infrastructure.database_probe import DatabaseHealthProbe


@dataclass
class Container:
    settings: Settings
    engine: AsyncEngine
    sessions: async_sessionmaker[AsyncSession]
    clock: Clock
    health_probes: list[HealthProbe] = field(default_factory=list)

    @classmethod
    def build(cls, settings: Settings, *, clock: Clock | None = None) -> Container:
        engine = create_engine(settings)
        return cls(
            settings=settings,
            engine=engine,
            sessions=create_session_factory(engine),
            clock=clock or SystemClock(),
            health_probes=[DatabaseHealthProbe(engine)],
        )

    async def close(self) -> None:
        await self.engine.dispose()
