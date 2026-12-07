"""Shared test configuration.

Integration tests use the real Postgres and Redis from docker compose, on the
same `_test` database the TypeScript suite uses (TEST_DATABASE_URL).
"""

from __future__ import annotations

import os
from typing import Any

from synapseos.infra.config import Settings, load_settings

TEST_DATABASE_URL = os.environ.get(
    "TEST_DATABASE_URL",
    "postgresql://synapseos:synapseos_dev_password@localhost:5433/synapseos_test?schema=public",
)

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
