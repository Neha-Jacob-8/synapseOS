"""Alembic environment. The database URL comes from the same validated
settings as the app (DATABASE_URL), never from alembic.ini."""

from __future__ import annotations

import asyncio
import os

from alembic import context
from sqlalchemy.ext.asyncio import create_async_engine

from synapseos.infra.config import load_settings


def _url() -> str:
    env_file = os.environ.get("SYNAPSEOS_ENV_FILE", "../api/.env")
    return load_settings(env_file=env_file if os.path.exists(env_file) else None).sqlalchemy_url


def _run(connection: object) -> None:
    context.configure(connection=connection, target_metadata=None, transaction_per_migration=True)
    with context.begin_transaction():
        context.run_migrations()


async def _online() -> None:
    engine = create_async_engine(_url())
    async with engine.connect() as connection:
        await connection.run_sync(_run)
    await engine.dispose()


if context.is_offline_mode():
    context.configure(url=_url(), literal_binds=True)
    with context.begin_transaction():
        context.run_migrations()
else:
    asyncio.run(_online())
