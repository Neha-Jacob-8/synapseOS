"""Background jobs on Redis.

The guarantees the TypeScript implementation got from BullMQ, kept:

  • A job id is a de-duplication key: adding a job whose id is already known
    (waiting, running, or finished within the last hour) is a no-op. The outbox
    relay relies on this, because it may publish the same event twice.
  • Failed jobs retry with exponential backoff (5 attempts, 5 s doubling).
  • A job that exhausts its attempts lands in a dead-letter list, logged.

Layout, per queue `q`:
  {prefix}:{q}:pending  sorted set, score = ms when the job may run
  {prefix}:{q}:active   set of job ids being processed
  {prefix}:{q}:failed   set of job ids that exhausted their attempts
  {prefix}:{q}:job:{id} JSON record of the job
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import time
import uuid
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, Final

import structlog
from redis.asyncio import Redis

from synapseos.infra.row_security import as_system
from synapseos.infra.tracing import job_span, mark_failed
from synapseos.kernel import iso, utc_now

PREFIX: Final = "synapseos:jobs"
DEAD_LETTER_QUEUE: Final = "dead-letter"

MAX_ATTEMPTS: Final = 5
BACKOFF_MS: Final = 5_000
KEEP_COMPLETED_SECONDS: Final = 3_600
KEEP_FAILED_SECONDS: Final = 7 * 24 * 3_600

logger = structlog.get_logger("jobs")

# Claim the earliest job that is due, atomically, so two workers never take
# the same one.
_CLAIM = """
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, 1)
if #due == 0 then return nil end
redis.call('ZREM', KEYS[1], due[1])
redis.call('SADD', KEYS[2], due[1])
return due[1]
"""


@dataclass(frozen=True, slots=True)
class Job:
    id: str
    queue: str
    name: str
    data: dict[str, Any]
    attempts_made: int
    max_attempts: int
    # When it was first enqueued (BullMQ's `job.timestamp`). None only for a
    # job recorded before this field existed.
    enqueued_at_ms: int | None = None

    @property
    def final_attempt(self) -> bool:
        """True while running the last attempt it will get."""
        return self.attempts_made + 1 >= self.max_attempts


@dataclass(frozen=True, slots=True)
class QueueDepth:
    waiting: int
    active: int
    failed: int


def _key(queue: str, *parts: str) -> str:
    return ":".join((PREFIX, queue, *parts))


def _now_ms() -> int:
    return int(time.time() * 1000)


class JobQueues:
    def __init__(self, redis: Redis) -> None:
        self._redis = redis
        self._claim = redis.register_script(_CLAIM)

    async def enqueue(
        self,
        queue: str,
        name: str,
        data: dict[str, Any],
        *,
        job_id: str | None = None,
        delay_ms: int = 0,
        max_attempts: int = MAX_ATTEMPTS,
    ) -> bool:
        """Returns False when a job with that id is already known."""
        job_id = job_id or str(uuid.uuid4())
        record = {
            "name": name,
            "data": data,
            "attempts_made": 0,
            "max_attempts": max_attempts,
            "state": "waiting",
            "enqueued_at_ms": _now_ms(),
        }
        created = await self._redis.set(_key(queue, "job", job_id), json.dumps(record), nx=True)
        if not created:
            return False
        await self._redis.zadd(_key(queue, "pending"), {job_id: _now_ms() + delay_ms})
        return True

    async def claim(self, queue: str) -> Job | None:
        raw_id = await self._claim(keys=[_key(queue, "pending"), _key(queue, "active")], args=[_now_ms()])
        if raw_id is None:
            return None
        job_id = raw_id.decode() if isinstance(raw_id, bytes) else str(raw_id)
        raw = await self._redis.get(_key(queue, "job", job_id))
        if raw is None:  # expired underneath us; nothing to do
            await self._redis.srem(_key(queue, "active"), job_id)
            return None
        record = json.loads(raw)
        return Job(
            job_id,
            queue,
            record["name"],
            record["data"],
            record["attempts_made"],
            record["max_attempts"],
            record.get("enqueued_at_ms"),
        )

    async def complete(self, job: Job) -> None:
        await self._store(
            job, state="completed", attempts_made=job.attempts_made + 1, ttl=KEEP_COMPLETED_SECONDS
        )
        await self._redis.srem(_key(job.queue, "active"), job.id)

    async def fail(self, job: Job, error: BaseException) -> None:
        attempts = job.attempts_made + 1
        await self._redis.srem(_key(job.queue, "active"), job.id)
        if attempts < job.max_attempts:
            await self._store(job, state="waiting", attempts_made=attempts, error=str(error))
            delay = BACKOFF_MS * 2 ** (attempts - 1)
            await self._redis.zadd(_key(job.queue, "pending"), {job.id: _now_ms() + delay})
            return
        await self._store(
            job, state="failed", attempts_made=attempts, error=str(error), ttl=KEEP_FAILED_SECONDS
        )
        await self._redis.sadd(_key(job.queue, "failed"), job.id)
        logger.error(
            "job_dead_lettered", queue=job.queue, job_id=job.id, attempts=attempts, reason=str(error)[:500]
        )
        await self._redis.rpush(
            _key(DEAD_LETTER_QUEUE, "entries"),
            json.dumps(
                {
                    "queue": job.queue,
                    "jobName": job.name,
                    "jobId": job.id,
                    "attemptsMade": attempts,
                    "failedReason": str(error)[:2_000],
                    "payload": job.data,
                    "failedAt": iso(utc_now()),
                }
            ),
        )

    async def _store(
        self, job: Job, *, state: str, attempts_made: int, error: str | None = None, ttl: int | None = None
    ) -> None:
        record = {
            "name": job.name,
            "data": job.data,
            "attempts_made": attempts_made,
            "max_attempts": job.max_attempts,
            "state": state,
            "error": error,
            "enqueued_at_ms": job.enqueued_at_ms,
        }
        await self._redis.set(_key(job.queue, "job", job.id), json.dumps(record), ex=ttl)

    async def depth(self, queue: str) -> QueueDepth:
        waiting, active, failed = await asyncio.gather(
            self._redis.zcard(_key(queue, "pending")),
            self._redis.scard(_key(queue, "active")),
            self._redis.scard(_key(queue, "failed")),
        )
        return QueueDepth(int(waiting), int(active), int(failed))

    async def dead_letters(self) -> list[dict[str, Any]]:
        return [
            json.loads(raw) for raw in await self._redis.lrange(_key(DEAD_LETTER_QUEUE, "entries"), 0, -1)
        ]


Handler = Callable[[Job], Awaitable[None]]


class Worker:
    """Runs a queue's handler in-process. A raised exception is a failed
    attempt; returning normally completes the job."""

    def __init__(
        self,
        queues: JobQueues,
        queue: str,
        handler: Handler,
        *,
        concurrency: int = 1,
        poll_seconds: float = 0.25,
    ) -> None:
        self._queues = queues
        self.queue = queue
        self._handler = handler
        self._concurrency = concurrency
        self._poll = poll_seconds
        self._tasks: list[asyncio.Task[None]] = []
        self._stopping = asyncio.Event()

    async def run_one(self) -> bool:
        """Process at most one due job. Returns whether there was one. Tests
        drive workers through this rather than waiting on the poll loop."""
        job = await self._queues.claim(self.queue)
        if job is None:
            return False
        carried = job.data.get("traceContext")
        with job_span(self.queue, job.name, job.id, carried if isinstance(carried, dict) else None) as span:
            try:
                # Jobs span users (a projection rebuilds whoever the event names),
                # and carry no request scope: they act as the system.
                with as_system():
                    await self._handler(job)
            except Exception as error:
                mark_failed(span, error)
                logger.warning("job_failed", queue=self.queue, job=job.name, job_id=job.id, exc_info=True)
                await self._queues.fail(job, error)
            else:
                await self._queues.complete(job)
        return True

    async def run_until_idle(self, limit: int = 100) -> int:
        processed = 0
        while processed < limit and await self.run_one():
            processed += 1
        return processed

    async def _loop(self) -> None:
        while not self._stopping.is_set():
            try:
                busy = await self.run_one()
            except Exception:
                logger.exception("worker_loop_error", queue=self.queue)
                busy = False
            if not busy:
                with contextlib.suppress(TimeoutError):
                    await asyncio.wait_for(self._stopping.wait(), timeout=self._poll)

    def start(self) -> None:
        self._stopping.clear()
        self._tasks = [asyncio.create_task(self._loop()) for _ in range(self._concurrency)]
        logger.info("worker_started", queue=self.queue, concurrency=self._concurrency)

    async def stop(self) -> None:
        self._stopping.set()
        await asyncio.gather(*self._tasks, return_exceptions=True)
        self._tasks = []


class Periodic:
    """Runs `action` every `interval_seconds` in-process — the embedding
    backfill sweep. Same start/stop shape as `Worker`."""

    def __init__(
        self, name: str, action: Callable[[], Awaitable[object]], *, interval_seconds: float
    ) -> None:
        self.name = name
        self._action = action
        self._interval = interval_seconds
        self._task: asyncio.Task[None] | None = None
        self._stopping = asyncio.Event()

    async def _loop(self) -> None:
        while not self._stopping.is_set():
            with contextlib.suppress(TimeoutError):
                await asyncio.wait_for(self._stopping.wait(), timeout=self._interval)
            if self._stopping.is_set():
                return
            try:
                with as_system():
                    await self._action()
            except Exception:
                logger.exception("periodic_task_failed", name=self.name)

    def start(self) -> None:
        self._stopping.clear()
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self._stopping.set()
        if self._task is not None:
            await asyncio.gather(self._task, return_exceptions=True)
            self._task = None
