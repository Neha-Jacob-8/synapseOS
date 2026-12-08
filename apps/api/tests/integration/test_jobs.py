"""The Redis job queue: the guarantees BullMQ gave the TypeScript workers."""

from __future__ import annotations

import time

import pytest

from synapseos.infra.jobs import BACKOFF_MS, PREFIX, Job, JobQueues, Worker
from tests.harness import Harness

QUEUE = "test-queue"


@pytest.fixture
def queues(harness: Harness) -> JobQueues:
    return harness.container.queues


async def make_due(harness: Harness, job_id: str) -> None:
    """Skip a backoff delay without sleeping through it."""
    await harness.container.redis.zadd(f"{PREFIX}:{QUEUE}:pending", {job_id: 0})


async def test_a_job_id_deduplicates(queues: JobQueues) -> None:
    assert await queues.enqueue(QUEUE, "work", {"n": 1}, job_id="same") is True
    assert await queues.enqueue(QUEUE, "work", {"n": 2}, job_id="same") is False
    assert (await queues.depth(QUEUE)).waiting == 1


async def test_a_completed_job_id_still_deduplicates(queues: JobQueues) -> None:
    seen: list[Job] = []

    async def handler(job: Job) -> None:
        seen.append(job)

    await queues.enqueue(QUEUE, "work", {}, job_id="done-once")
    assert await Worker(queues, QUEUE, handler).run_until_idle() == 1
    assert await queues.enqueue(QUEUE, "work", {}, job_id="done-once") is False
    assert len(seen) == 1


async def test_a_delayed_job_is_not_claimed_early(queues: JobQueues) -> None:
    await queues.enqueue(QUEUE, "later", {}, delay_ms=60_000)
    assert await queues.claim(QUEUE) is None
    assert (await queues.depth(QUEUE)).waiting == 1


async def test_a_failure_backs_off_then_retries(harness: Harness, queues: JobQueues) -> None:
    attempts: list[int] = []

    async def flaky(job: Job) -> None:
        attempts.append(job.attempts_made)
        if job.attempts_made == 0:
            raise RuntimeError("transient")

    await queues.enqueue(QUEUE, "flaky", {}, job_id="flaky")
    worker = Worker(queues, QUEUE, flaky)
    before = time.time() * 1000
    assert await worker.run_one() is True
    # Scheduled one backoff interval out, not immediately.
    score = await harness.container.redis.zscore(f"{PREFIX}:{QUEUE}:pending", "flaky")
    assert score is not None
    assert score >= before + BACKOFF_MS - 50
    assert await worker.run_one() is False

    await make_due(harness, "flaky")
    assert await worker.run_one() is True
    assert attempts == [0, 1]
    assert await queues.depth(QUEUE) == type(await queues.depth(QUEUE))(0, 0, 0)


async def test_a_job_keeps_its_enqueue_time_across_retries(harness: Harness, queues: JobQueues) -> None:
    """Projections compare it with their last rebuild; a retry must not look newer."""
    seen: list[int | None] = []

    async def flaky(job: Job) -> None:
        seen.append(job.enqueued_at_ms)
        if len(seen) == 1:
            raise RuntimeError("transient")

    before = int(time.time() * 1000)
    await queues.enqueue(QUEUE, "flaky", {}, job_id="stamped")
    after = int(time.time() * 1000)
    worker = Worker(queues, QUEUE, flaky)
    await worker.run_one()
    await make_due(harness, "stamped")
    await worker.run_one()

    assert len(seen) == 2
    assert seen[0] == seen[1]
    assert seen[0] is not None
    assert before <= seen[0] <= after


async def test_an_exhausted_job_is_dead_lettered(harness: Harness, queues: JobQueues) -> None:
    finals: list[bool] = []

    async def broken(job: Job) -> None:
        finals.append(job.final_attempt)
        raise RuntimeError("always")

    await queues.enqueue(QUEUE, "broken", {"x": 1}, job_id="broken", max_attempts=3)
    worker = Worker(queues, QUEUE, broken)
    for _ in range(3):
        await make_due(harness, "broken")
        assert await worker.run_one() is True

    assert finals == [False, False, True]
    depth = await queues.depth(QUEUE)
    assert (depth.waiting, depth.active, depth.failed) == (0, 0, 1)
    [letter] = await queues.dead_letters()
    assert letter["queue"] == QUEUE
    assert letter["jobId"] == "broken"
    assert letter["attemptsMade"] == 3
    assert letter["failedReason"] == "always"
    assert letter["payload"] == {"x": 1}


async def test_the_poll_loop_processes_and_stops_cleanly(queues: JobQueues) -> None:
    import asyncio

    done = asyncio.Event()

    async def handler(job: Job) -> None:
        done.set()

    worker = Worker(queues, QUEUE, handler, concurrency=2, poll_seconds=0.02)
    worker.start()
    try:
        await queues.enqueue(QUEUE, "loop", {})
        await asyncio.wait_for(done.wait(), timeout=5)
    finally:
        await worker.stop()
    assert (await queues.depth(QUEUE)).active == 0
