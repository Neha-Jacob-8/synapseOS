"""The HTTP surface's cross-cutting behaviour, as pure ASGI middleware.

Request ids, security headers, `Cache-Control: no-store` and access logging —
the same behaviour the TypeScript API applied in `configureApp` — in one
place so the app, the tests and the spec generator all get identical
behaviour.
"""

from __future__ import annotations

import time
import uuid
from collections.abc import Iterable

from starlette.types import ASGIApp, Message, Receive, Scope, Send

from synapseos.infra.logging import get_logger
from synapseos.infra.request_context import request_id

access_log = get_logger("http")


def security_headers(*, strict_csp: bool) -> list[tuple[bytes, bytes]]:
    """Helmet's defaults as configured in the TypeScript API. The API serves JSON
    only, so production CSP forbids loading anything at all; outside production
    it is off so the interactive docs (Swagger UI) can run."""
    headers = {
        "cross-origin-opener-policy": "same-origin",
        "cross-origin-resource-policy": "same-site",
        "origin-agent-cluster": "?1",
        "referrer-policy": "no-referrer",
        "strict-transport-security": "max-age=31536000; includeSubDomains",
        "x-content-type-options": "nosniff",
        "x-dns-prefetch-control": "off",
        "x-download-options": "noopen",
        "x-frame-options": "SAMEORIGIN",
        "x-permitted-cross-domain-policies": "none",
        "x-xss-protection": "0",
        # Authenticated responses must never be written to a browser's disk cache
        # (they would survive logout on a shared machine).
        "cache-control": "no-store",
    }
    if strict_csp:
        headers["content-security-policy"] = "default-src 'none';frame-ancestors 'none'"
    return [(key.encode(), value.encode()) for key, value in headers.items()]


class HttpSurfaceMiddleware:
    """Request id in and out, security headers on every response, one access-log line."""

    def __init__(
        self, app: ASGIApp, *, strict_csp: bool, quiet_paths: Iterable[str] = ("/health", "/health/ready")
    ) -> None:
        self.app = app
        self.headers = security_headers(strict_csp=strict_csp)
        self.quiet_paths = frozenset(quiet_paths)

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        incoming = dict(scope.get("headers") or [])
        rid = (incoming.get(b"x-request-id") or b"").decode("latin-1")[:128] or str(uuid.uuid4())
        token = request_id.set(rid)
        started = time.perf_counter()
        status_holder = {"status": 500}

        async def send_with_headers(message: Message) -> None:
            if message["type"] == "http.response.start":
                status_holder["status"] = message["status"]
                existing = [
                    (k, v)
                    for k, v in message.get("headers", [])
                    if k.lower() not in {b"server", b"x-powered-by"}
                ]
                present = {key.lower() for key, _ in existing}
                existing += [(k, v) for k, v in self.headers if k not in present]
                existing.append((b"x-request-id", rid.encode("latin-1")))
                message["headers"] = existing
            await send(message)

        try:
            await self.app(scope, receive, send_with_headers)
        finally:
            if scope["path"] not in self.quiet_paths:
                status = status_holder["status"]
                log = (
                    access_log.error
                    if status >= 500
                    else access_log.warning
                    if status >= 400
                    else access_log.info
                )
                log(
                    "request completed",
                    method=scope["method"],
                    path=scope["path"],
                    status=status,
                    durationMs=round((time.perf_counter() - started) * 1000, 1),
                )
            request_id.reset(token)
