"""Phase 10 — headers and request budgets, through the real app."""

from __future__ import annotations

from synapseos.infra.rate_limit import RATE_LIMITS
from tests.harness import API, Harness

EMAIL = "hardening@synapseos.test"
PASSWORD = "hardening-launch-code"


async def test_sends_security_headers_and_never_lets_a_response_be_cached(harness: Harness) -> None:
    response = await harness.http.get(f"{API}/accounts")
    headers = response.headers
    assert headers["x-content-type-options"] == "nosniff"
    assert headers["strict-transport-security"] == "max-age=31536000; includeSubDomains"
    assert headers["referrer-policy"] == "no-referrer"
    assert headers["x-frame-options"] == "SAMEORIGIN"
    assert headers["cache-control"] == "no-store"
    assert "x-powered-by" not in headers


async def test_slows_password_guessing_against_one_account_then_says_when_to_retry(harness: Harness) -> None:
    await harness.seed_identity(email=EMAIL, password=PASSWORD)

    async def attempt() -> int:
        response = await harness.http.post(
            f"{API}/auth/login", json={"email": EMAIL, "password": "wrong-password-guess"}
        )
        return response.status_code

    for _ in range(RATE_LIMITS["login"].limit):
        assert await attempt() == 401
    limited = await harness.http.post(
        f"{API}/auth/login", json={"email": EMAIL, "password": "wrong-password-guess"}
    )
    assert limited.status_code == 429
    assert limited.json()["code"] == "rate_limited.login"
    assert int(limited.headers["retry-after"]) > 0

    # The budget is per account: another email from the same address is unaffected.
    other = await harness.http.post(
        f"{API}/auth/login", json={"email": "someone-else@synapseos.test", "password": "x"}
    )
    assert other.status_code == 401
