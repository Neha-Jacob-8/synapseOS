"""OpenTelemetry tracing, end to end: API → outbox → worker → model call.

Opt-in. With OTEL_EXPORTER_OTLP_ENDPOINT unset nothing is installed and the
OpenTelemetry API stays a no-op, so the only cost is a function call.

The outbox is the one hop automatic instrumentation cannot see: an event is
written in a request and handled seconds later by a worker. The request's
trace context is stored on the outbox row (W3C `traceparent`), carried in the
job, and restored around the handler, so the worker's spans — its queries and
its Groq or Jina calls — land in the trace of the request that caused them.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping
from contextlib import contextmanager
from typing import TYPE_CHECKING, Any, Final

from opentelemetry import context, propagate, trace
from opentelemetry.trace import SpanKind, Status, StatusCode

if TYPE_CHECKING:
    from fastapi import FastAPI
    from opentelemetry.sdk.trace import TracerProvider
    from sqlalchemy.ext.asyncio import AsyncEngine

    from synapseos.infra.config import Settings

tracer: Final = trace.get_tracer("synapseos")

# Process-wide: the instrumentations and the global provider are installed once.
_installed = False


def otlp_provider(settings: Settings) -> TracerProvider:
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import BatchSpanProcessor

    endpoint = (settings.OTEL_EXPORTER_OTLP_ENDPOINT or "").rstrip("/")
    provider = TracerProvider(
        resource=Resource.create(
            {"service.name": settings.OTEL_SERVICE_NAME, "deployment.environment": settings.NODE_ENV}
        )
    )
    provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter(endpoint=f"{endpoint}/v1/traces")))
    return provider


# Replaced in tests with an in-memory provider.
provider_factory: Callable[[Settings], TracerProvider] = otlp_provider


def install_tracing(settings: Settings, app: FastAPI, engine: AsyncEngine) -> bool:
    """Returns whether tracing is on for this app."""
    global _installed
    if not settings.OTEL_EXPORTER_OTLP_ENDPOINT:
        return False

    from opentelemetry.instrumentation.fastapi import FastAPIInstrumentor
    from opentelemetry.instrumentation.httpx import HTTPXClientInstrumentor
    from opentelemetry.instrumentation.redis import RedisInstrumentor
    from opentelemetry.instrumentation.sqlalchemy import SQLAlchemyInstrumentor

    if not _installed:
        trace.set_tracer_provider(provider_factory(settings))
        HTTPXClientInstrumentor().instrument()  # type: ignore[no-untyped-call]
        RedisInstrumentor().instrument()  # type: ignore[no-untyped-call]
        _installed = True
    SQLAlchemyInstrumentor().instrument(engine=engine.sync_engine, enable_commenter=False)  # type: ignore[no-untyped-call]
    # Probes are polled every few seconds by the orchestrator: noise, not signal.
    FastAPIInstrumentor.instrument_app(app, excluded_urls="/health")
    return True


def current_trace_context() -> dict[str, str] | None:
    """The active span as W3C headers, for storing beside an outbox event.
    None outside a recording span, so untraced deployments store nothing."""
    if not trace.get_current_span().get_span_context().is_valid:
        return None
    carrier: dict[str, str] = {}
    propagate.inject(carrier)
    return carrier or None


@contextmanager
def job_span(
    queue: str, job_name: str, job_id: str, carried: Mapping[str, Any] | None
) -> Iterator[trace.Span]:
    """A consumer span for one job, parented on the trace that enqueued it."""
    parent = propagate.extract(dict(carried or {}))
    token = context.attach(parent)
    try:
        with tracer.start_as_current_span(
            f"{queue} process",
            kind=SpanKind.CONSUMER,
            attributes={
                "messaging.destination.name": queue,
                "messaging.message.id": job_id,
                "job.name": job_name,
            },
            record_exception=False,
            set_status_on_exception=False,
        ) as span:
            yield span
    finally:
        context.detach(token)


def mark_failed(span: trace.Span, error: BaseException) -> None:
    span.record_exception(error)
    span.set_status(Status(StatusCode.ERROR, type(error).__name__))
