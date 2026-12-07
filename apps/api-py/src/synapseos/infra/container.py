"""Everything the app needs, built once at start-up.

Explicit wiring rather than a DI framework: each module's `build_*` function
lists its dependencies where they are constructed, and a test replaces one by
building the container with an override.
"""

from __future__ import annotations

from dataclasses import dataclass, field

from redis.asyncio import Redis
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.config import Settings
from synapseos.infra.db import create_engine
from synapseos.infra.rate_limit import RateLimiter
from synapseos.kernel import AccessPolicy, Clock, SystemClock
from synapseos.modules.audit.infrastructure.wiring import AuditServices, build_audit
from synapseos.modules.health import HealthProbe
from synapseos.modules.health.infrastructure.database_probe import DatabaseHealthProbe
from synapseos.modules.identity.infrastructure.wiring import IdentityServices, build_identity
from synapseos.modules.tasks.infrastructure.wiring import TaskServices, build_tasks


def create_redis(settings: Settings) -> Redis:
    return Redis.from_url(settings.REDIS_URL, socket_timeout=5, socket_connect_timeout=5)


@dataclass
class Container:
    settings: Settings
    engine: AsyncEngine
    redis: Redis
    clock: Clock
    access_policy: AccessPolicy
    rate_limiter: RateLimiter
    audit: AuditServices
    identity: IdentityServices
    tasks: TaskServices
    health_probes: list[HealthProbe] = field(default_factory=list)

    @classmethod
    def build(cls, settings: Settings, *, clock: Clock | None = None) -> Container:
        engine = create_engine(settings)
        redis = create_redis(settings)
        clock = clock or SystemClock()
        policy = AccessPolicy()
        audit = build_audit(engine)
        return cls(
            settings=settings,
            engine=engine,
            redis=redis,
            clock=clock,
            access_policy=policy,
            rate_limiter=RateLimiter(redis, enabled=settings.RATE_LIMIT_ENABLED),
            audit=audit,
            identity=build_identity(
                settings=settings, db=engine, redis=redis, clock=clock, audit=audit.trail, policy=policy
            ),
            tasks=build_tasks(engine, clock),
            health_probes=[DatabaseHealthProbe(engine)],
        )

    async def close(self) -> None:
        await self.redis.aclose()
        await self.engine.dispose()
