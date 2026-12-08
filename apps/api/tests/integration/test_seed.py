"""The first-Admin bootstrap, against the real database and the real login."""

from __future__ import annotations

import asyncio

from synapseos.seed import seed_admin
from tests.conftest import make_settings
from tests.harness import API, Harness

EMAIL = "Founder@SynapseOS.test"
PASSWORD = "a-long-operator-chosen-password"


async def admins(harness: Harness) -> list[dict[str, object]]:
    return await harness.query("SELECT email, role, status FROM identities WHERE role = 'ADMIN'")


async def test_seeds_an_active_admin_who_can_sign_in_with_the_chosen_password(harness: Harness) -> None:
    config = make_settings(BOOTSTRAP_ADMIN_EMAIL=EMAIL, BOOTSTRAP_ADMIN_PASSWORD=PASSWORD)
    message = await seed_admin(config, harness.container.engine)
    assert message.startswith("Seeded Admin founder@synapseos.test")

    assert await admins(harness) == [{"email": "founder@synapseos.test", "role": "ADMIN", "status": "ACTIVE"}]
    login = await harness.http.post(f"{API}/auth/login", json={"email": EMAIL.lower(), "password": PASSWORD})
    assert login.status_code == 200, login.text
    assert login.json()["mustChangePassword"] is False


async def test_never_seeds_a_second_admin(harness: Harness) -> None:
    config = make_settings(BOOTSTRAP_ADMIN_EMAIL=EMAIL, BOOTSTRAP_ADMIN_PASSWORD=PASSWORD)
    other = make_settings(BOOTSTRAP_ADMIN_EMAIL="second@synapseos.test", BOOTSTRAP_ADMIN_PASSWORD=PASSWORD)
    engine = harness.container.engine

    # Started together: the lock lets exactly one of them create an Admin.
    results = await asyncio.gather(seed_admin(config, engine), seed_admin(other, engine))
    assert sum(result.startswith("Seeded Admin") for result in results) == 1
    assert len(await admins(harness)) == 1

    assert (await seed_admin(config, engine)) == "An Admin already exists (1). Seed skipped."
    assert len(await admins(harness)) == 1


async def test_does_nothing_without_the_bootstrap_variables(harness: Harness) -> None:
    message = await seed_admin(make_settings(), harness.container.engine)
    assert message == "BOOTSTRAP_ADMIN_EMAIL / BOOTSTRAP_ADMIN_PASSWORD not set — nothing to seed."
    assert await admins(harness) == []
