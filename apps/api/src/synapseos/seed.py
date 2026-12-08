"""Bootstrap the first Admin: `python -m synapseos.seed`.

This exists because account creation requires an authenticated Admin, so the
first one cannot come from the API — that would mean an unauthenticated
endpoint capable of minting administrative authority, which is a back door
whether or not it is guarded by a "is the table empty" check that races.

Idempotent and refuses to run against a populated table: seeding is a
one-time bootstrap, not a fixture loader. Reads BOOTSTRAP_ADMIN_EMAIL and
BOOTSTRAP_ADMIN_PASSWORD.
"""

from __future__ import annotations

import asyncio
import sys

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncEngine

from synapseos.infra.config import Settings, env_file_path, load_settings
from synapseos.infra.db import create_engine
from synapseos.kernel import new_id
from synapseos.modules.identity.infrastructure.argon2_hasher import PRODUCTION_PARAMS, Argon2PasswordHasher


async def seed_admin(settings: Settings, engine: AsyncEngine) -> str:
    """Returns what happened, as one line for the operator."""
    email = (settings.BOOTSTRAP_ADMIN_EMAIL or "").strip().lower()
    password = settings.BOOTSTRAP_ADMIN_PASSWORD or ""
    if not email or not password:
        return "BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD not set — nothing to seed."

    # Production parameters always: this credential outlives the process.
    hashed = await Argon2PasswordHasher(PRODUCTION_PARAMS).hash(password)
    identity_id = new_id()
    async with engine.begin() as conn:
        # One transaction, and a lock, so two seeds started together cannot
        # both see "no Admin" and create two.
        await conn.execute(text("LOCK TABLE identities IN SHARE ROW EXCLUSIVE MODE"))
        existing = (
            await conn.execute(text("SELECT count(*) FROM identities WHERE role = 'ADMIN'"))
        ).scalar_one()
        if existing > 0:
            return f"An Admin already exists ({existing}). Seed skipped."
        await conn.execute(
            text(
                "INSERT INTO identities (id, email, display_name, role, status, updated_at) "
                "VALUES (:id, :email, 'Administrator', 'ADMIN', 'ACTIVE', now())"
            ),
            # ACTIVE, not PENDING: the operator chose this password themselves,
            # so there is no temporary credential to rotate.
            {"id": identity_id, "email": email},
        )
        await conn.execute(
            text(
                "INSERT INTO password_credentials (identity_id, hash, must_change_password, updated_at) "
                "VALUES (:id, :hash, false, now())"
            ),
            {"id": identity_id, "hash": hashed},
        )
    return f"Seeded Admin {email} ({identity_id}).\nChange this password before exposing the API to anyone."


async def _main() -> int:
    settings = load_settings(env_file=env_file_path())
    engine = create_engine(settings)
    try:
        print(await seed_admin(settings, engine))
    except Exception as error:
        print(f"Seed failed: {error}", file=sys.stderr)
        return 1
    finally:
        await engine.dispose()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(_main()))
