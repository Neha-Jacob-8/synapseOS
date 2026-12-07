from __future__ import annotations

import time

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.modules.health.application.probes import HealthProbe, ProbeResult


class DatabaseHealthProbe(HealthProbe):
    name = "database"

    def __init__(self, engine: AsyncEngine) -> None:
        self._engine = engine

    async def probe(self) -> ProbeResult:
        started = time.perf_counter()
        try:
            async with self._engine.connect() as connection:
                await connection.execute(text("SELECT 1"))
        except Exception as error:  # any failure means "not ready", reported, not raised
            return ProbeResult(
                healthy=False,
                details={
                    "responseTimeMs": round((time.perf_counter() - started) * 1000),
                    "message": str(error),
                },
            )
        return ProbeResult(
            healthy=True, details={"responseTimeMs": round((time.perf_counter() - started) * 1000)}
        )
