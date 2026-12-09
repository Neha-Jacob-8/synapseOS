"""The test database, and the ordinary role the integration suite connects as.

Postgres superusers ignore row-level security, and the compose and CI
databases are created with one. So migrations run as that superuser while
the application under test connects as `synapseos_app` — NOSUPERUSER,
NOBYPASSRLS, like a production deployment — and every integration test runs
with the policies of migration 0004 in force.
"""

from __future__ import annotations

import os
from urllib.parse import urlsplit, urlunsplit

import asyncpg

TEST_DATABASE_URL = os.environ.get(
    "TEST_DATABASE_URL",
    "postgresql://synapseos:synapseos_dev_password@localhost:5433/synapseos_test?schema=public",
)

APP_ROLE = "synapseos_app"
APP_PASSWORD = "synapseos_app_test_password"


def _with_user(url: str, user: str, password: str) -> str:
    parts = urlsplit(url)
    host = parts.hostname or "localhost"
    netloc = f"{user}:{password}@{host}" + (f":{parts.port}" if parts.port else "")
    return urlunsplit(parts._replace(netloc=netloc))


APP_DATABASE_URL = _with_user(TEST_DATABASE_URL, APP_ROLE, APP_PASSWORD)

_ensured = False


async def ensure_app_role() -> None:
    """Idempotent: the role (cluster-wide) and its grants on the test schema."""
    global _ensured
    if _ensured:
        return
    admin = await asyncpg.connect(urlunsplit(urlsplit(TEST_DATABASE_URL)._replace(query="")))
    try:
        exists = await admin.fetchval("SELECT 1 FROM pg_roles WHERE rolname = $1", APP_ROLE)
        if not exists:
            await admin.execute(
                f"CREATE ROLE {APP_ROLE} LOGIN PASSWORD '{APP_PASSWORD}' "
                "NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE"
            )
        await admin.execute(
            f"""
            GRANT USAGE ON SCHEMA public TO {APP_ROLE};
            GRANT SELECT, INSERT, UPDATE, DELETE, TRUNCATE ON ALL TABLES IN SCHEMA public TO {APP_ROLE};
            GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO {APP_ROLE};
            """
        )
    finally:
        await admin.close()
    _ensured = True
