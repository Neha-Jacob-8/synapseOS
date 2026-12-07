"""The HTTP surface every later module relies on, through the real app
factory and the real test database."""

from __future__ import annotations

from collections.abc import AsyncIterator

import httpx
import pytest
from fastapi import FastAPI

from synapseos.app import create_app
from synapseos.infra.http.auth import route_policy
from synapseos.kernel import ConflictError, NotFoundError
from tests.conftest import make_settings


def _app(**overrides: str) -> FastAPI:
    app = create_app(make_settings(**overrides))

    # Routes that exist only to exercise the error mapping.
    @app.get("/api/v1/_probe/not-found")
    @route_policy(public=True)
    async def not_found() -> None:
        raise NotFoundError("Task", "tasks.not_found")

    @app.get("/api/v1/_probe/conflict")
    @route_policy(public=True)
    async def conflict() -> None:
        raise ConflictError("Already done", "tasks.already_done", {"taskId": "t-1"})

    @app.get("/api/v1/_probe/crash")
    @route_policy(public=True)
    async def crash() -> None:
        raise RuntimeError("database password is hunter2")

    @app.get("/api/v1/_probe/query")
    @route_policy(public=True)
    async def query(limit: int) -> dict[str, int]:
        return {"limit": limit}

    return app


@pytest.fixture
async def client() -> AsyncIterator[httpx.AsyncClient]:
    app = _app()
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test"
    ) as http:
        yield http
    await app.state.container.close()


async def test_liveness_and_readiness_against_the_real_database(client: httpx.AsyncClient) -> None:
    live = await client.get("/health")
    assert live.status_code == 200
    assert live.json()["status"] == "ok"

    ready = await client.get("/health/ready")
    assert ready.status_code == 200
    body = ready.json()
    assert body["status"] == "ok"
    assert body["info"]["database"]["status"] == "up"
    assert body["error"] == {}


async def test_readiness_is_503_when_the_database_is_unreachable() -> None:
    app = create_app(make_settings(DATABASE_URL="postgresql://synapseos:wrong@localhost:5433/nowhere_test"))
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://test") as http:
        ready = await http.get("/health/ready")
    await app.state.container.close()
    assert ready.status_code == 503
    body = ready.json()
    assert body["status"] == "error"
    assert body["error"]["database"]["status"] == "down"


async def test_domain_errors_are_problem_json_with_stable_codes(client: httpx.AsyncClient) -> None:
    response = await client.get("/api/v1/_probe/not-found", headers={"X-Request-Id": "req-123"})
    assert response.status_code == 404
    assert response.headers["content-type"] == "application/problem+json"
    assert response.json() == {
        "type": "https://synapseos.internal/problems/tasks.not_found",
        "title": "Task not found",
        "status": 404,
        "detail": "Task not found",
        "code": "tasks.not_found",
        "instance": "/api/v1/_probe/not-found",
        "requestId": "req-123",
    }

    conflict = await client.get("/api/v1/_probe/conflict")
    assert conflict.status_code == 409
    assert conflict.json()["errors"] == {"taskId": "t-1"}


async def test_validation_unknown_routes_and_crashes(client: httpx.AsyncClient) -> None:
    invalid = await client.get("/api/v1/_probe/query?limit=many")
    assert invalid.status_code == 400
    assert invalid.json()["code"] == "http.400"
    assert invalid.json()["errors"]["validation"]

    missing = await client.get("/api/v1/nothing-here")
    assert missing.status_code == 404
    assert missing.json()["code"] == "http.404"

    crash = await client.get("/api/v1/_probe/crash")
    assert crash.status_code == 500
    assert crash.json()["code"] == "internal.unexpected"


async def test_internal_detail_is_hidden_in_production() -> None:
    app = _app(
        NODE_ENV="production",
        GROQ_API_KEY="gsk_x",
        AUTH_COOKIE_SAMESITE="none",
        CORS_ALLOWED_ORIGINS="https://app.example",
        JWT_SECRET="a" * 48,
    )
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test"
    ) as http:
        crash = await http.get("/api/v1/_probe/crash")
        headers = (await http.get("/health")).headers
    await app.state.container.close()
    assert crash.json()["detail"] == "An unexpected error occurred"
    assert "hunter2" not in crash.text
    assert headers["content-security-policy"] == "default-src 'none';frame-ancestors 'none'"


async def test_request_ids_security_headers_and_no_store(client: httpx.AsyncClient) -> None:
    generated = await client.get("/health")
    assert len(generated.headers["x-request-id"]) == 36
    echoed = await client.get("/health", headers={"X-Request-Id": "abc"})
    assert echoed.headers["x-request-id"] == "abc"

    headers = generated.headers
    assert headers["cache-control"] == "no-store"
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["strict-transport-security"] == "max-age=31536000; includeSubDomains"
    assert headers["referrer-policy"] == "no-referrer"
    assert headers["x-frame-options"] == "SAMEORIGIN"
    assert "server" not in headers
    # Development keeps CSP off so /api/docs works.
    assert "content-security-policy" not in headers


async def test_cors_allows_the_configured_origin_with_credentials_only(client: httpx.AsyncClient) -> None:
    preflight = await client.options(
        "/api/v1/tasks",
        headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "PATCH",
            "Access-Control-Request-Headers": "content-type,authorization",
        },
    )
    assert preflight.status_code == 200
    assert preflight.headers["access-control-allow-origin"] == "http://localhost:5173"
    assert preflight.headers["access-control-allow-credentials"] == "true"

    stranger = await client.options(
        "/api/v1/tasks", headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"}
    )
    assert "access-control-allow-origin" not in stranger.headers
