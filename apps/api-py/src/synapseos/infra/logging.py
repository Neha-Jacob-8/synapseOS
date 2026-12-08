"""Structured logging.

JSON lines in production (one event per line, machine-parsed), readable
console output elsewhere. Every line carries the request id. Credentials are
redacted by key before anything is rendered — the same list the TypeScript
logger redacted.
"""

from __future__ import annotations

import logging
from collections.abc import MutableMapping
from typing import Any

import structlog

from synapseos.infra.request_context import current_request_id

_REDACTED_KEYS = frozenset(
    {
        "authorization",
        "cookie",
        "set-cookie",
        "x-api-key",
        "password",
        "currentpassword",
        "newpassword",
        "temporarypassword",
        "refreshtoken",
        "accesstoken",
    }
)

_LEVELS = {
    "fatal": logging.CRITICAL,
    "error": logging.ERROR,
    "warn": logging.WARNING,
    "info": logging.INFO,
    "debug": logging.DEBUG,
    "trace": logging.DEBUG,
}


def _redact(value: Any) -> Any:
    if isinstance(value, dict):
        return {
            key: "[redacted]" if str(key).lower() in _REDACTED_KEYS else _redact(inner)
            for key, inner in value.items()
        }
    if isinstance(value, list | tuple):
        return [_redact(inner) for inner in value]
    return value


def _redact_processor(_: Any, __: str, event: MutableMapping[str, Any]) -> MutableMapping[str, Any]:
    return {
        key: "[redacted]" if key.lower() in _REDACTED_KEYS else _redact(value) for key, value in event.items()
    }


def _add_request_id(_: Any, __: str, event: MutableMapping[str, Any]) -> MutableMapping[str, Any]:
    request_id = current_request_id()
    if request_id is not None:
        event.setdefault("requestId", request_id)
    return event


def configure_logging(level: str, production: bool) -> None:
    renderer: Any = structlog.processors.JSONRenderer() if production else structlog.dev.ConsoleRenderer()
    structlog.configure(
        processors=[
            structlog.contextvars.merge_contextvars,
            structlog.processors.add_log_level,
            structlog.processors.TimeStamper(fmt="iso"),
            _add_request_id,
            _redact_processor,
            structlog.processors.format_exc_info,
            renderer,
        ],
        wrapper_class=structlog.make_filtering_bound_logger(_LEVELS[level]),
        cache_logger_on_first_use=True,
    )
    _route_standard_logging(renderer, _LEVELS[level])


def _route_standard_logging(renderer: Any, level: int) -> None:
    """Libraries log through the standard library — uvicorn above all. Render
    those records with the same processors, so production output is JSON
    lines throughout rather than JSON with plain text mixed in."""
    formatter = structlog.stdlib.ProcessorFormatter(
        foreign_pre_chain=[
            structlog.stdlib.add_log_level,
            structlog.stdlib.add_logger_name,
            structlog.processors.TimeStamper(fmt="iso"),
            _add_request_id,
            _redact_processor,
        ],
        processors=[structlog.stdlib.ProcessorFormatter.remove_processors_meta, renderer],
    )
    handler = logging.StreamHandler()
    handler.setFormatter(formatter)
    handler.set_name("synapseos")
    root = logging.getLogger()
    # Replace only our own handler, so a test runner's capture handlers survive.
    root.handlers = [existing for existing in root.handlers if existing.get_name() != "synapseos"] + [handler]
    root.setLevel(level)
    for name in ("uvicorn", "uvicorn.error"):
        server = logging.getLogger(name)
        server.handlers = []
        server.propagate = True
    # Every request is already logged once, with its id and duration, by the
    # HTTP middleware; uvicorn's access line would be a second, poorer copy.
    logging.getLogger("uvicorn.access").disabled = True


def get_logger(name: str) -> Any:
    return structlog.get_logger(name)
