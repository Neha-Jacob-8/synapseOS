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
from synapseos.infra.embedding import JinaEmbeddingProvider
from synapseos.infra.groq import GroqClient
from synapseos.infra.jobs import JobQueues, Periodic, Worker
from synapseos.infra.outbox_relay import OutboxRelay
from synapseos.infra.rate_limit import RateLimiter
from synapseos.infra.row_security import install_row_security
from synapseos.infra.storage import S3AudioStorage, S3BucketStorage, create_s3_client
from synapseos.kernel import AccessPolicy, AudioStorage, Clock, EmbeddingProvider, FileStorage, SystemClock
from synapseos.modules.assistant.infrastructure.wiring import AssistantServices, build_assistant
from synapseos.modules.audit.infrastructure.wiring import AuditServices, build_audit
from synapseos.modules.dashboard.infrastructure.wiring import DashboardServices, build_dashboard
from synapseos.modules.documents.infrastructure.groq_summariser import GroqDocumentSummariser
from synapseos.modules.documents.infrastructure.wiring import DocumentServices, build_documents
from synapseos.modules.health import HealthProbe
from synapseos.modules.health.infrastructure.database_probe import DatabaseHealthProbe
from synapseos.modules.identity.infrastructure.wiring import IdentityServices, build_identity
from synapseos.modules.meetings.infrastructure.wiring import MeetingServices, build_meetings
from synapseos.modules.search.infrastructure.wiring import SearchServices, build_search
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
    embeddings: EmbeddingProvider
    audit: AuditServices
    identity: IdentityServices
    tasks: TaskServices
    documents: DocumentServices
    search: SearchServices
    meetings: MeetingServices
    assistant: AssistantServices
    dashboard: DashboardServices
    groq: GroqClient | None = None
    health_probes: list[HealthProbe] = field(default_factory=list)

    @classmethod
    def build(cls, settings: Settings, *, clock: Clock | None = None) -> Container:
        engine = create_engine(settings)
        install_row_security(engine)
        redis = create_redis(settings)
        clock = clock or SystemClock()
        policy = AccessPolicy()
        audit = build_audit(engine)
        s3 = create_s3_client(settings)
        storage = S3BucketStorage(s3, settings.STORAGE_BUCKET_DOCUMENTS)
        queues = JobQueues(redis)
        embeddings = JinaEmbeddingProvider(
            settings.JINA_API_KEY, settings.JINA_EMBEDDING_MODEL, settings.JINA_EMBEDDING_DIMENSIONS
        )
        # One connection pool for every Groq caller; None when no key is set.
        groq = GroqClient(settings.GROQ_API_KEY) if settings.GROQ_API_KEY else None
        audio_storage = S3AudioStorage(s3, settings.STORAGE_BUCKET_AUDIO)
        identity = build_identity(
            settings=settings, db=engine, redis=redis, clock=clock, audit=audit.trail, policy=policy
        )
        tasks = build_tasks(engine, clock, identity.subject_directory)
        documents = build_documents(settings=settings, db=engine, storage=storage, queues=queues, clock=clock)
        search = build_search(
            db=engine, queues=queues, embeddings=embeddings, min_similarity=settings.SEARCH_MIN_SIMILARITY
        )
        meetings = build_meetings(
            settings=settings,
            db=engine,
            storage=audio_storage,
            queues=queues,
            clock=clock,
            tasks=tasks.use_cases,
            groq=groq,
        )
        return cls(
            settings=settings,
            engine=engine,
            redis=redis,
            clock=clock,
            access_policy=policy,
            rate_limiter=RateLimiter(redis, enabled=settings.RATE_LIMIT_ENABLED),
            storage=storage,
            audio_storage=audio_storage,
            queues=queues,
            relay=OutboxRelay(engine, queues),
            embeddings=embeddings,
            audit=audit,
            identity=identity,
            tasks=tasks,
            documents=documents,
            search=search,
            meetings=meetings,
            assistant=build_assistant(
                settings=settings,
                db=engine,
                clock=clock,
                groq=groq,
                tasks=tasks.use_cases,
                meetings=meetings.use_cases,
                action_items=meetings.action_items,
                documents=documents.use_cases,
                search=search.search,
            ),
            dashboard=build_dashboard(settings=settings, db=engine, queues=queues, clock=clock, groq=groq),
            groq=groq,
            health_probes=[DatabaseHealthProbe(engine)],
        )

    @property
    def workers(self) -> list[Worker | Periodic]:
        return [
            self.documents.worker,
            self.meetings.worker,
            self.search.worker,
            self.search.backfill_sweep,
            self.dashboard.worker,
        ]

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
        if self.groq is not None:
            await self.groq.aclose()
        if isinstance(self.embeddings, JinaEmbeddingProvider):
            await self.embeddings.aclose()
        await self.redis.aclose()
        await self.engine.dispose()
