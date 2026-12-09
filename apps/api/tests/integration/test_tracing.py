"""Tracing end to end (Phase 10): one trace from the HTTP request, through the
outbox row and the job queue, into the worker's own queries."""

from __future__ import annotations

from collections.abc import AsyncIterator

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind

from synapseos.infra import tracing
from tests.conftest import INTEGRATION_ENV, make_settings
from tests.harness import API, Harness, account

EXPORTER = InMemorySpanExporter()


def in_memory(_: object) -> TracerProvider:
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(EXPORTER))
    return provider


@pytest.fixture
async def traced() -> AsyncIterator[Harness]:
    tracing.provider_factory = in_memory
    h = await Harness.start(
        make_settings(**INTEGRATION_ENV, OTEL_EXPORTER_OTLP_ENDPOINT="http://collector.invalid:4318")
    )
    await h.reset()
    EXPORTER.clear()
    yield h
    await h.reset()
    await h.stop()


async def test_one_trace_runs_from_the_request_through_the_outbox_into_the_worker(traced: Harness) -> None:
    who = await account(traced, "traced@synapseos.test")
    EXPORTER.clear()
    created = await traced.http.post(f"{API}/tasks", token=who.token, json={"title": "Traced"})
    assert created.status_code == 201

    server = next(
        span
        for span in EXPORTER.get_finished_spans()
        if span.kind == SpanKind.SERVER and span.name == "POST /api/v1/tasks"
    )
    trace_id = server.context.trace_id

    # The outbox row carries the request's trace...
    (row,) = await traced.query("SELECT trace_context FROM outbox_events WHERE event_name = 'tasks.created'")
    traceparent = row["trace_context"]["traceparent"]
    assert traceparent.split("-")[1] == f"{trace_id:032x}"

    # ...through the relay and the queue to the worker, whose span joins it.
    await traced.container.relay.drain()
    assert await traced.container.dashboard.worker.run_until_idle() == 1
    spans = EXPORTER.get_finished_spans()
    (consumer,) = [s for s in spans if s.name == "dashboard-projection process"]
    assert consumer.kind == SpanKind.CONSUMER
    assert consumer.context.trace_id == trace_id
    worker_queries = [
        s for s in spans if s.parent is not None and s.parent.span_id == consumer.context.span_id
    ]
    assert worker_queries, "the worker's database work is not under its span"
    assert all(s.context.trace_id == trace_id for s in worker_queries)


async def test_health_probes_are_not_traced(traced: Harness) -> None:
    EXPORTER.clear()
    assert (await traced.http.get("/health")).status_code == 200
    assert not [s for s in EXPORTER.get_finished_spans() if s.kind == SpanKind.SERVER]
