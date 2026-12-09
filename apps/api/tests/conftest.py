"""Shared test configuration.

Integration tests use the real Postgres and Redis from docker compose, on the
same `_test` database the TypeScript suite uses (TEST_DATABASE_URL).
"""

from __future__ import annotations

import os
from typing import Any

from synapseos.infra.config import Settings, load_settings
from tests.database import APP_DATABASE_URL, TEST_DATABASE_URL

BASE_ENV: dict[str, Any] = {
    "NODE_ENV": "test",
    "DATABASE_URL": TEST_DATABASE_URL,
    "REDIS_URL": os.environ.get("TEST_REDIS_URL", "redis://localhost:6379/1"),
    "STORAGE_ENDPOINT": "http://localhost:9000",
    "STORAGE_ACCESS_KEY_ID": "synapseos",
    "STORAGE_SECRET_ACCESS_KEY": "synapseos_dev_password",
    "JWT_SECRET": "test-only-signing-key-0123456789abcdefghijklmnop",
    "CORS_ALLOWED_ORIGINS": "http://localhost:5173",
}


def make_settings(**overrides: Any) -> Settings:
    """Settings from explicit values only — never the developer's .env."""
    return load_settings(env_file=None, **{**BASE_ENV, **overrides})


# ── Integration harness ─────────────────────────────────────────────────────

from collections.abc import AsyncIterator  # noqa: E402

import pytest  # noqa: E402

from synapseos.infra.row_security import as_system  # noqa: E402
from tests.harness import Harness  # noqa: E402

# What the TypeScript suite's setup-env pinned: no background relay racing the
# tests, and the single-agent harness route available.
# And the application connects as an ordinary role, so row-level security is
# in force for every integration test (see tests/database.py).
INTEGRATION_ENV = {
    "OUTBOX_RELAY_ENABLED": "false",
    "ASSISTANT_HARNESS_ENABLED": "true",
    "DATABASE_URL": APP_DATABASE_URL,
}


@pytest.fixture(scope="session")
async def session_harness() -> AsyncIterator[Harness]:
    harness = await Harness.start(make_settings(**INTEGRATION_ENV))
    yield harness
    await harness.stop()


@pytest.fixture(autouse=True)
async def acts_as_system() -> AsyncIterator[None]:
    """Test code plays the parts of fixtures and workers, which span users, so
    it acts as the system. Requests do not inherit this: the harness starts
    each one in a clean context, exactly as a server does."""
    with as_system():
        yield


@pytest.fixture
async def harness(session_harness: Harness) -> Harness:
    """The shared app, with every table and the Redis test database emptied."""
    await session_harness.reset()
    return session_harness
