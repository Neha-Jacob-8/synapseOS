"""A real application against the real test Postgres and Redis.

Most of what the integration tests check lives in the pipeline — the guard
chain, the revocation store, the audit write — so the harness uses the same
`create_app` the server does, never an approximation of it.
"""

from __future__ import annotations

import asyncio
import contextvars
import re
import uuid
from collections.abc import Mapping
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlsplit

import httpx
from argon2 import PasswordHasher, Type
from fastapi import APIRouter, FastAPI
from sqlalchemy import text

from synapseos.app import create_app
from synapseos.infra.config import Settings
from synapseos.infra.container import Container
from synapseos.infra.http.auth import CurrentScope, route_policy
from synapseos.infra.row_security import as_system, clear_row_access
from synapseos.kernel import new_id
from synapseos.modules.identity.interface.refresh_cookie import REFRESH_COOKIE
from tests.database import ensure_app_role

API = "/api/v1"

# Seeded passwords use PRODUCTION Argon2 parameters, exactly as the seed
# script does — the app's cheaper test parameters must still verify them.
_SEED_HASHER = PasswordHasher(
    time_cost=2, memory_cost=19_456, parallelism=1, hash_len=32, salt_len=16, type=Type.ID
)

# Stands in for the workspace-content endpoints: declares the scope
# requirement, receives an authorized scope, reads nothing else.
probe_router = APIRouter(prefix=f"{API}/workspace-probe")


@probe_router.get("")
@route_policy(workspace_scope=True)
async def workspace_probe(scope: CurrentScope) -> dict[str, str]:
    return {
        "subjectUserId": scope.subject_user_id,
        "actorUserId": scope.actor_user_id,
        "grantReason": scope.grant_reason,
    }


class Http:
    """No cookie jar: like supertest, every request carries exactly the
    headers the test gives it, so a replayed refresh token is really replayed."""

    def __init__(self, client: httpx.AsyncClient) -> None:
        self._client = client

    async def request(
        self,
        method: str,
        url: str,
        *,
        token: str | None = None,
        json: Any = None,
        headers: Mapping[str, str] | None = None,
        params: Mapping[str, str] | None = None,
        cookie: str | None = None,
    ) -> httpx.Response:
        merged = dict(headers or {})
        if token is not None:
            merged["Authorization"] = f"Bearer {token}"
        if cookie is not None:
            merged["Cookie"] = f"{REFRESH_COOKIE}={cookie}"
        self._client.cookies.clear()
        try:
            # Its own task, as under a real server: what the request binds in
            # its context (the row-security subject, the request id) must not
            # leak back into the test, or into the next request.
            clean = contextvars.copy_context()
            clean.run(clear_row_access)
            return await asyncio.create_task(
                self._client.request(method, url, json=json, headers=merged, params=params), context=clean
            )
        finally:
            self._client.cookies.clear()

    async def get(self, url: str, **kwargs: Any) -> httpx.Response:
        return await self.request("GET", url, **kwargs)

    async def post(self, url: str, **kwargs: Any) -> httpx.Response:
        return await self.request("POST", url, **kwargs)

    async def patch(self, url: str, **kwargs: Any) -> httpx.Response:
        return await self.request("PATCH", url, **kwargs)

    async def put(self, url: str, **kwargs: Any) -> httpx.Response:
        return await self.request("PUT", url, **kwargs)

    async def delete(self, url: str, **kwargs: Any) -> httpx.Response:
        return await self.request("DELETE", url, **kwargs)


def refresh_cookie_of(response: httpx.Response) -> str | None:
    for header in response.headers.get_list("set-cookie"):
        name, _, rest = header.partition("=")
        if name == REFRESH_COOKIE:
            value = rest.split(";", 1)[0].strip('"')
            return value or None
    return None


class Harness:
    def __init__(self, app: FastAPI, client: httpx.AsyncClient) -> None:
        self.app = app
        self.http = Http(client)
        self._client = client

    @property
    def container(self) -> Container:
        container: Container = self.app.state.container
        return container

    @classmethod
    async def start(
        cls, settings: Settings, *routers: APIRouter, container: Container | None = None
    ) -> Harness:
        # Fail closed: these tests TRUNCATE every table and FLUSHDB.
        if not re.search(r"_test(\?|$)", settings.DATABASE_URL):
            raise RuntimeError("Harness refuses a database whose name does not end in `_test`.")
        if urlsplit(settings.REDIS_URL).path.strip("/") in ("", "0"):
            raise RuntimeError("Harness refuses Redis database 0 — it calls FLUSHDB. Use /1 or higher.")

        await ensure_app_role()
        app = create_app(settings, container=container)
        for router in (probe_router, *routers):
            app.include_router(router)
        client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False), base_url="http://test"
        )
        return cls(app, client)

    async def stop(self) -> None:
        await self._client.aclose()
        await self.container.close()

    async def reset(self) -> None:
        """Every table, discovered rather than listed, except migration bookkeeping."""
        async with self.container.engine.begin() as conn:
            tables = (
                await conn.execute(
                    text(
                        "SELECT tablename FROM pg_tables WHERE schemaname = current_schema() "
                        "AND tablename NOT IN ('_prisma_migrations', 'alembic_version')"
                    )
                )
            ).scalars()
            names = ", ".join(f'"{name}"' for name in tables)
            await conn.execute(text(f"TRUNCATE TABLE {names} RESTART IDENTITY CASCADE"))
        await self.container.redis.flushdb()

    async def seed_identity(
        self,
        *,
        email: str,
        password: str,
        role: str = "EMPLOYEE",
        display_name: str = "Seeded",
        must_change_password: bool = False,
    ) -> str:
        """An ACTIVE account with a known password, as the seed script makes one."""
        user_id = new_id()
        async with self.container.engine.begin() as conn:
            await conn.execute(
                text(
                    "INSERT INTO identities (id, email, display_name, role, status, updated_at) "
                    "VALUES (:id, :email, :name, CAST(:role AS role), 'ACTIVE', now())"
                ),
                {"id": user_id, "email": email, "name": display_name, "role": role},
            )
            await conn.execute(
                text(
                    "INSERT INTO password_credentials (identity_id, hash, must_change_password, updated_at) "
                    "VALUES (:id, :hash, :must, now())"
                ),
                {"id": user_id, "hash": _SEED_HASHER.hash(password), "must": must_change_password},
            )
        return user_id

    async def query(self, sql: str, **params: Any) -> list[dict[str, Any]]:
        """Raw SQL, committed; rows with UUIDs as strings — the form every API
        response uses. Write statements need RETURNING to produce rows.
        As the system: fixtures set up and inspect every user's rows."""
        with as_system():
            return await self._query(sql, params)

    async def _query(self, sql: str, params: Mapping[str, Any]) -> list[dict[str, Any]]:
        async with self.container.engine.begin() as conn:
            rows = await conn.execute(text(sql), params)
            if not rows.returns_rows:
                return []
            return [
                {
                    key: str(value) if isinstance(value, uuid.UUID) else value
                    for key, value in row._mapping.items()
                }
                for row in rows
            ]


@dataclass(frozen=True)
class Account:
    token: str
    user_id: str

    @property
    def auth(self) -> dict[str, str]:
        return {"Authorization": f"Bearer {self.token}"}


@dataclass(frozen=True)
class Org:
    """The cast most workspace tests need: an Admin, an HR user, and two
    employees who must never see each other's data."""

    admin: Account
    hr: Account
    employee: Account
    colleague: Account


SEED_PASSWORD = "correct-horse-battery-staple"


async def sign_in(harness: Harness, email: str, password: str = SEED_PASSWORD) -> Account:
    response = await harness.http.post(f"{API}/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, response.text
    body = response.json()
    return Account(body["accessToken"], body["user"]["id"])


async def account(harness: Harness, email: str, role: str = "EMPLOYEE", name: str = "Seeded") -> Account:
    """An ACTIVE account, signed in. Onboarding through the API is covered by
    the identity suite; other suites only need someone to act as."""
    await harness.seed_identity(email=email, password=SEED_PASSWORD, role=role, display_name=name)
    return await sign_in(harness, email)


async def org(harness: Harness, prefix: str = "") -> Org:
    return Org(
        admin=await account(harness, f"{prefix}admin@synapseos.test", "ADMIN", "Administrator"),
        hr=await account(harness, f"{prefix}hr@synapseos.test", "HR", "Hema Rao"),
        employee=await account(harness, f"{prefix}employee@synapseos.test", "EMPLOYEE", "Priya Raman"),
        colleague=await account(harness, f"{prefix}colleague@synapseos.test", "EMPLOYEE", "Sam Okafor"),
    )
