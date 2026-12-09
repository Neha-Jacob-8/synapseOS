"""End to end against a RUNNING server — the release image in CI.

Nothing here imports the application: every step is an HTTP call a browser
would make, including the presigned upload straight to object storage and
the refresh-cookie round trip. It proves the image, its configuration, its
migrations and its background workers fit together, which no in-process test
can.

    E2E_BASE_URL=http://localhost:3000 \\
    E2E_ADMIN_EMAIL=... E2E_ADMIN_PASSWORD=... \\
    uv run pytest e2e

The Admin must already exist (`python -m synapseos.seed`). Every run uses
fresh accounts, so it can be repeated against the same database.
"""

from __future__ import annotations

import asyncio
import os
import uuid
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

import httpx
import pytest

BASE_URL = os.environ.get("E2E_BASE_URL", "http://localhost:3000")
ADMIN_EMAIL = os.environ.get("E2E_ADMIN_EMAIL", "")
ADMIN_PASSWORD = os.environ.get("E2E_ADMIN_PASSWORD", "")
API = "/api/v1"
NEW_PASSWORD = "correct-horse-battery-staple-e2e"
REFRESH_COOKIE = "synapseos_refresh"

pytestmark = pytest.mark.skipif(not ADMIN_EMAIL or not ADMIN_PASSWORD, reason="E2E_ADMIN_* not set")


@pytest.fixture
async def client() -> AsyncIterator[httpx.AsyncClient]:
    async with httpx.AsyncClient(base_url=BASE_URL, timeout=20) as http:
        yield http


def bearer(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


async def eventually[T](check: Callable[[], Awaitable[T | None]], what: str, seconds: float = 30) -> T:
    """Background work (workers, projections) lands within seconds, not instantly."""
    deadline = asyncio.get_running_loop().time() + seconds
    while True:
        result = await check()
        if result is not None:
            return result
        if asyncio.get_running_loop().time() > deadline:
            raise AssertionError(f"Timed out waiting for {what}")
        await asyncio.sleep(0.5)


async def login(client: httpx.AsyncClient, email: str, password: str) -> httpx.Response:
    response = await client.post(f"{API}/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    return response


async def onboard(client: httpx.AsyncClient, creator: str, email: str, name: str, role: str) -> str:
    """Created by someone with authority, then first sign-in and the forced
    password change — the only way an account comes into use."""
    created = await client.post(
        f"{API}/accounts", headers=bearer(creator), json={"email": email, "displayName": name, "role": role}
    )
    assert created.status_code == 201, created.text
    temporary = created.json()["temporaryPassword"]
    first = await login(client, email, temporary)
    assert first.json()["mustChangePassword"] is True
    changed = await client.post(
        f"{API}/auth/password",
        headers=bearer(first.json()["accessToken"]),
        json={"currentPassword": temporary, "newPassword": NEW_PASSWORD},
    )
    assert changed.status_code == 200, changed.text
    return str(changed.json()["accessToken"])


async def test_the_core_journey_end_to_end(client: httpx.AsyncClient) -> None:
    run = uuid.uuid4().hex[:8]
    admin = (await login(client, ADMIN_EMAIL, ADMIN_PASSWORD)).json()["accessToken"]

    # Accounts: Admin → HR → employee, each through the real onboarding.
    hr = await onboard(client, admin, f"hr-{run}@synapseos.test", "E2E HR", "HR")
    employee_email = f"employee-{run}@synapseos.test"
    employee = await onboard(client, hr, employee_email, "E2E Employee", "EMPLOYEE")
    me = await client.get(f"{API}/auth/me", headers=bearer(employee))
    assert me.json()["role"] == "EMPLOYEE"

    # Tasks.
    title = f"Rollback runbook {run}"
    created = await client.post(
        f"{API}/tasks", headers=bearer(employee), json={"title": title, "priority": "HIGH"}
    )
    assert created.status_code == 201, created.text
    task_id = created.json()["id"]
    started = await client.post(
        f"{API}/tasks/{task_id}/status", headers=bearer(employee), json={"status": "IN_PROGRESS"}
    )
    assert started.json()["status"] == "IN_PROGRESS"

    # Documents: presigned PUT straight to storage, then the pipeline.
    content = f"Handover notes {run}. The rollback runbook lives in the ops wiki.".encode()
    ticket = await client.post(
        f"{API}/documents/upload-url",
        headers=bearer(employee),
        json={"filename": "handover.txt", "mimeType": "text/plain", "sizeBytes": len(content)},
    )
    assert ticket.status_code == 201, ticket.text
    async with httpx.AsyncClient(timeout=20) as storage:
        put = await storage.put(
            ticket.json()["uploadUrl"], content=content, headers={"Content-Type": "text/plain"}
        )
    assert put.is_success, f"upload to storage failed: {put.status_code} {put.text[:200]}"
    document_id = ticket.json()["documentId"]
    confirmed = await client.post(f"{API}/documents/{document_id}/confirm", headers=bearer(employee))
    assert confirmed.status_code == 200, confirmed.text

    async def extracted() -> dict[str, Any] | None:
        document = (await client.get(f"{API}/documents/{document_id}", headers=bearer(employee))).json()
        # Extraction is ours; the summary needs a real model key, which a
        # release check does not have — either outcome is past extraction.
        return document if document["wordCount"] is not None else None

    document = await eventually(extracted, "the document to be extracted")
    assert document["wordCount"] > 5

    # Search (the indexing worker) and the dashboard (the projection worker)
    # both catch up through the outbox relay.
    async def found() -> list[Any] | None:
        response = await client.get(f"{API}/search", headers=bearer(employee), params={"q": run})
        hits = response.json()["hits"]
        kinds = {hit["entityType"] for hit in hits}
        return hits if {"TASK", "DOCUMENT"} <= kinds else None

    hits = await eventually(found, "search to index the task and the document")
    assert task_id in {hit["entityId"] for hit in hits}

    async def projected() -> dict[str, Any] | None:
        body = (await client.get(f"{API}/dashboard", headers=bearer(employee))).json()
        return body if body["tasks"]["inProgress"] == 1 else None

    dashboard = await eventually(projected, "the dashboard to show the task")
    assert dashboard["upcomingTasks"][0]["title"] == title

    # Isolation: the HR user's own workspace is not the employee's...
    assert (await client.get(f"{API}/tasks", headers=bearer(hr))).json()["total"] == 0
    # ...and seeing it takes audited elevated access, which an Admin never has.
    elevated = await client.get(
        f"{API}/tasks",
        headers=bearer(hr),
        params={"subjectUserId": me.json()["id"], "justification": "E2E review"},
    )
    assert elevated.json()["total"] == 1
    refused = await client.get(
        f"{API}/tasks", headers=bearer(admin), params={"subjectUserId": me.json()["id"]}
    )
    assert refused.status_code == 404

    # Sessions: the refresh cookie rotates, and logout ends it.
    session = await login(client, employee_email, NEW_PASSWORD)
    cookie = session.cookies.get(REFRESH_COOKIE)
    assert cookie, "login set no refresh cookie"
    refreshed = await client.post(f"{API}/auth/refresh", headers={"Cookie": f"{REFRESH_COOKIE}={cookie}"})
    assert refreshed.status_code == 200, refreshed.text
    successor = refreshed.cookies.get(REFRESH_COOKIE)
    assert successor, "refresh set no cookie"
    used = await client.post(f"{API}/auth/refresh", headers={"Cookie": f"{REFRESH_COOKIE}={successor}"})
    assert used.status_code == 200, used.text
    replayed = await client.post(f"{API}/auth/refresh", headers={"Cookie": f"{REFRESH_COOKIE}={cookie}"})
    assert replayed.status_code == 401
    # The original came back after its successor was used, so it was copied:
    # the whole session ends, including the newest access token.
    revoked = await client.get(f"{API}/auth/me", headers=bearer(used.json()["accessToken"]))
    assert revoked.status_code == 401

    other = (await login(client, employee_email, NEW_PASSWORD)).json()["accessToken"]
    logout = await client.post(f"{API}/auth/logout", headers=bearer(other))
    assert logout.status_code == 204
    assert (await client.get(f"{API}/auth/me", headers=bearer(other))).status_code == 401


async def test_production_http_surface(client: httpx.AsyncClient) -> None:
    ready = await client.get("/health/ready")
    assert ready.status_code == 200, ready.text

    anonymous = await client.get(f"{API}/tasks")
    assert anonymous.status_code == 401
    assert anonymous.headers["content-type"].startswith("application/problem+json")
    assert anonymous.headers["x-request-id"]
    assert anonymous.headers["content-security-policy"].startswith("default-src 'none'")
    assert "strict-transport-security" in anonymous.headers
    assert anonymous.headers["cache-control"] == "no-store"
    # Interactive docs and the raw spec are development conveniences only.
    assert (await client.get("/api/docs")).status_code == 404
    assert (await client.get("/api/docs-json")).status_code == 404
