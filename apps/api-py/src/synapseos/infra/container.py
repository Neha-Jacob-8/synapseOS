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
from synapseos.infra.jobs import JobQueues, Worker
from synapseos.infra.outbox_relay import OutboxRelay
from synapseos.infra.rate_limit import RateLimiter
from synapseos.infra.storage import S3AudioStorage, S3BucketStorage, create_s3_client
from synapseos.kernel import AccessPolicy, AudioStorage, Clock, FileStorage, SystemClock
from synapseos.modules.audit.infrastructure.wiring import AuditServices, build_audit
from synapseos.modules.documents.infrastructure.groq_summariser import GroqDocumentSummariser
from synapseos.modules.documents.infrastructure.wiring import DocumentServices, build_documents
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
    storage: FileStorage
    audio_storage: AudioStorage
    queues: JobQueues
    relay: OutboxRelay
    audit: AuditServices
    identity: IdentityServices
    tasks: TaskServices
    documents: DocumentServices
    health_probes: list[HealthProbe] = field(default_factory=list)

    @classmethod
    def build(cls, settings: Settings, *, clock: Clock | None = None) -> Container:
        engine = create_engine(settings)
        redis = create_redis(settings)
        clock = clock or SystemClock()
        policy = AccessPolicy()
        audit = build_audit(engine)
        s3 = create_s3_client(settings)
        storage = S3BucketStorage(s3, settings.STORAGE_BUCKET_DOCUMENTS)
        queues = JobQueues(redis)
        return cls(
            settings=settings,
            engine=engine,
            redis=redis,
            clock=clock,
            access_policy=policy,
            rate_limiter=RateLimiter(redis, enabled=settings.RATE_LIMIT_ENABLED),
            storage=storage,
            audio_storage=S3AudioStorage(s3, settings.STORAGE_BUCKET_AUDIO),
            queues=queues,
            relay=OutboxRelay(engine, queues),
            audit=audit,
            identity=build_identity(
                settings=settings, db=engine, redis=redis, clock=clock, audit=audit.trail, policy=policy
            ),
            tasks=build_tasks(engine, clock),
            documents=build_documents(
                settings=settings, db=engine, storage=storage, queues=queues, clock=clock
            ),
            health_probes=[DatabaseHealthProbe(engine)],
        )

    @property
    def workers(self) -> list[Worker]:
        return [self.documents.worker]

    async def start_background(self) -> None:
        """The relay and the queue workers, in-process. Gated by
        OUTBOX_RELAY_ENABLED so running them on a replica is a decision."""
        self.relay.start()
        for worker in self.workers:
            worker.start()

    async def stop_background(self) -> None:
        # Workers first, so nothing is claimed mid-shutdown; then the relay.
        for worker in self.workers:
            await worker.stop()
        await self.relay.stop()

    async def close(self) -> None:
        await self.stop_background()
        if isinstance(self.documents.summariser, GroqDocumentSummariser):
            await self.documents.summariser.aclose()
        await self.redis.aclose()
        await self.engine.dispose()
