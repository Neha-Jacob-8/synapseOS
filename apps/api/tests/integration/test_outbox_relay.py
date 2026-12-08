"""The relay against a real Postgres and Redis. `drain()` is driven explicitly
rather than waiting on the poll interval — a test that sleeps for a timer is
flaky on a loaded machine."""

from __future__ import annotations

import json

from synapseos.infra.outbox_relay import DOCUMENT_INGESTION, SEARCH_INDEXING
from tests.harness import Harness

TASK_ID = "11111111-1111-4111-8111-111111111111"


async def record(harness: Harness, event_name: str, aggregate_id: str = TASK_ID) -> str:
    rows = await harness.query(
        "INSERT INTO outbox_events (event_name, aggregate_type, aggregate_id, payload, correlation_id) "
        "VALUES (:name, 'Task', :aggregate, CAST(:payload AS jsonb), 'test-correlation') RETURNING id",
        name=event_name,
        aggregate=aggregate_id,
        payload=json.dumps({"taskId": aggregate_id}),
    )
    return str(rows[0]["id"])


async def published_at(harness: Harness, id: str) -> object:
    return (await harness.query("SELECT published_at FROM outbox_events WHERE id = :id", id=id))[0][
        "published_at"
    ]


async def test_publishes_a_pending_event_and_marks_it_handled(harness: Harness) -> None:
    event = await record(harness, "tasks.created")
    assert await harness.container.relay.drain() == 1
    assert await published_at(harness, event) is not None
    assert (await harness.container.queues.depth(SEARCH_INDEXING)).waiting == 1


async def test_the_job_carries_the_typescript_payload_shape(harness: Harness) -> None:
    event = await record(harness, "tasks.created")
    await harness.container.relay.drain()
    job = await harness.container.queues.claim(SEARCH_INDEXING)
    assert job is not None
    assert job.id == f"outbox-{event}"
    assert job.name == "tasks.created"
    assert job.data == {
        "eventName": "tasks.created",
        "aggregateType": "Task",
        "aggregateId": TASK_ID,
        "correlationId": "test-correlation",
        "payload": {"taskId": TASK_ID},
    }


async def test_does_not_publish_the_same_event_twice(harness: Harness) -> None:
    await record(harness, "tasks.created")
    assert await harness.container.relay.drain() == 1
    assert await harness.container.relay.drain() == 0
    assert (await harness.container.queues.depth(SEARCH_INDEXING)).waiting == 1


async def test_collapses_a_redelivered_event_into_the_job_already_queued(harness: Harness) -> None:
    event = await record(harness, "tasks.created")
    await harness.container.relay.drain()
    # The crash window: published to the queue, died before marking.
    await harness.query("UPDATE outbox_events SET published_at = NULL WHERE id = :id RETURNING id", id=event)
    await harness.container.relay.drain()
    assert (await harness.container.queues.depth(SEARCH_INDEXING)).waiting == 1


async def test_routes_each_event_name_to_its_own_queue(harness: Harness) -> None:
    await record(harness, "tasks.created")
    await record(harness, "documents.ingested", "22222222-2222-4222-8222-222222222222")
    await harness.container.relay.drain()
    assert (await harness.container.queues.depth(SEARCH_INDEXING)).waiting == 1
    assert (await harness.container.queues.depth(DOCUMENT_INGESTION)).waiting == 1


async def test_marks_an_unroutable_event_handled_instead_of_spinning_on_it(harness: Harness) -> None:
    event = await record(harness, "something.nobody.routes")
    await harness.container.relay.drain()
    assert await published_at(harness, event) is not None


async def test_publishes_oldest_first(harness: Harness) -> None:
    older = await record(harness, "tasks.created", "33333333-3333-4333-8333-333333333333")
    await harness.query(
        "UPDATE outbox_events SET occurred_at = '2020-01-01T00:00:00Z' WHERE id = :id RETURNING id", id=older
    )
    await record(harness, "tasks.completed", "44444444-4444-4444-8444-444444444444")
    assert await harness.container.relay.drain() == 2
    rows = await harness.query("SELECT event_name FROM outbox_events ORDER BY published_at")
    assert rows[0]["event_name"] == "tasks.created"


async def test_reports_events_that_have_exhausted_their_attempts(harness: Harness) -> None:
    event = await record(harness, "tasks.created")
    await harness.query(
        "UPDATE outbox_events SET attempts = 10, last_error = 'redis unavailable' WHERE id = :id RETURNING id",
        id=event,
    )
    assert await harness.container.relay.drain() == 0
    assert await harness.container.relay.stuck_count() == 1


async def test_with_the_relay_enabled_the_app_runs_the_pipeline_by_itself(harness: Harness) -> None:
    """The lifespan starts the relay and the workers when OUTBOX_RELAY_ENABLED,
    and stops them cleanly. A separate app, so the shared one stays passive."""
    import asyncio

    from synapseos.app import create_app
    from tests.conftest import INTEGRATION_ENV, make_settings

    app = create_app(make_settings(**{**INTEGRATION_ENV, "OUTBOX_RELAY_ENABLED": "true"}))
    container = app.state.container
    document_id = "55555555-5555-4555-8555-555555555555"
    await harness.query(
        "INSERT INTO outbox_events (event_name, aggregate_type, aggregate_id, payload) "
        "VALUES ('documents.ingested', 'Document', :id, CAST(:payload AS jsonb)) RETURNING id",
        id=document_id,
        payload=json.dumps({"documentId": document_id, "ownerId": "66666666-6666-4666-8666-666666666666"}),
    )
    async with app.router.lifespan_context(app):
        for _ in range(100):
            # Relayed, and the worker consumed it (the document does not
            # exist, so the job completes as skipped).
            depth = await container.queues.depth(DOCUMENT_INGESTION)
            pending = await harness.query("SELECT id FROM outbox_events WHERE published_at IS NULL")
            if not pending and depth.waiting == 0 and depth.active == 0:
                break
            await asyncio.sleep(0.05)
        else:
            raise AssertionError("the background relay and worker did not drain the event")
