"""Phase 1 exit criteria, ported from the TypeScript suite.

"Every role transition is covered by an integration test, including the
negative cases: Admin cannot read an employee workspace; HR access to an
employee workspace writes exactly one audit entry; a deactivated user's
existing refresh token is rejected." Real Postgres, real Redis, real guards.
"""

from __future__ import annotations

import asyncio
import re
from dataclasses import dataclass

import pytest

from tests.harness import API, Harness, refresh_cookie_of

ADMIN_EMAIL = "admin@synapseos.test"
ADMIN_PASSWORD = "bootstrap-admin-launch-code"
STRONG_PASSWORD = "correct-horse-battery-staple"


@dataclass
class Session:
    access_token: str
    refresh_token: str
    must_change_password: bool
    user_id: str


@pytest.fixture
async def h(harness: Harness) -> Harness:
    await harness.seed_identity(
        email=ADMIN_EMAIL, password=ADMIN_PASSWORD, role="ADMIN", display_name="Administrator"
    )
    return harness


async def login(h: Harness, email: str, password: str) -> Session:
    response = await h.http.post(f"{API}/auth/login", json={"email": email, "password": password})
    assert response.status_code == 200, f"login failed for {email}: {response.text}"
    refresh = refresh_cookie_of(response)
    assert refresh is not None
    body = response.json()
    return Session(body["accessToken"], refresh, body["mustChangePassword"], body["user"]["id"])


async def create_account(h: Harness, session: Session, email: str, name: str, role: str) -> dict[str, str]:
    response = await h.http.post(
        f"{API}/accounts",
        token=session.access_token,
        json={"email": email, "displayName": name, "role": role},
    )
    assert response.status_code == 201, response.text
    body: dict[str, str] = response.json()
    return body


async def onboard(h: Harness, creator: Session, email: str, name: str, role: str) -> Session:
    """Provision an account and complete its forced password rotation."""
    temporary = (await create_account(h, creator, email, name, role))["temporaryPassword"]
    first = await login(h, email, temporary)
    assert first.must_change_password is True
    changed = await h.http.post(
        f"{API}/auth/password",
        token=first.access_token,
        json={"currentPassword": temporary, "newPassword": STRONG_PASSWORD},
    )
    assert changed.status_code == 200, changed.text
    body = changed.json()
    refresh = refresh_cookie_of(changed)
    assert refresh is not None
    return Session(body["accessToken"], refresh, False, body["user"]["id"])


async def probe(h: Harness, session: Session, subject: str | None = None, justification: str | None = None):  # type: ignore[no-untyped-def]
    params = {}
    if subject is not None:
        params["subjectUserId"] = subject
    if justification is not None:
        params["justification"] = justification
    return await h.http.get(f"{API}/workspace-probe", token=session.access_token, params=params)


async def elevated_entries(h: Harness) -> list[dict[str, object]]:
    return await h.query(
        "SELECT * FROM audit_entries WHERE action = 'WORKSPACE_ELEVATED_ACCESS' ORDER BY occurred_at"
    )


# ── account lifecycle ───────────────────────────────────────────────────────


async def test_admin_creates_hr_and_hr_creates_employees(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    employee = await create_account(h, hr, "employee@synapseos.test", "Priya Raman", "EMPLOYEE")
    assert isinstance(employee["temporaryPassword"], str)
    assert len(employee["temporaryPassword"]) > 12


async def test_refuses_admin_creating_employees_and_hr_creating_hr(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    # The two-axis model doing its job — a role ladder would allow both.
    response = await h.http.post(
        f"{API}/accounts",
        token=admin.access_token,
        json={"email": "x@synapseos.test", "displayName": "X", "role": "EMPLOYEE"},
    )
    assert response.status_code == 403

    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    response = await h.http.post(
        f"{API}/accounts",
        token=hr.access_token,
        json={"email": "hr2@synapseos.test", "displayName": "Second HR", "role": "HR"},
    )
    assert response.status_code == 403


async def test_offers_no_route_to_create_an_admin(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    response = await h.http.post(
        f"{API}/accounts",
        token=admin.access_token,
        json={"email": "admin2@synapseos.test", "displayName": "Second Admin", "role": "ADMIN"},
    )
    # Rejected by validation before any policy check.
    assert response.status_code == 400


async def test_rejects_an_employee_attempting_account_management(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    employee = await onboard(h, hr, "employee@synapseos.test", "Priya Raman", "EMPLOYEE")

    created = await h.http.post(
        f"{API}/accounts",
        token=employee.access_token,
        json={"email": "x@synapseos.test", "displayName": "X", "role": "EMPLOYEE"},
    )
    assert created.status_code == 403

    listed = await h.http.get(f"{API}/accounts", token=employee.access_token)
    # An employee manages nobody: an empty list, not a 403.
    assert listed.status_code == 200
    assert listed.json() == []


async def test_rejects_a_duplicate_email_regardless_of_case(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    await create_account(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    duplicate = await h.http.post(
        f"{API}/accounts",
        token=admin.access_token,
        json={"email": "HR@SynapseOS.test", "displayName": "Impostor", "role": "HR"},
    )
    assert duplicate.status_code == 409
    assert duplicate.json()["code"] == "identity.email_taken"


async def test_lists_only_the_accounts_the_caller_manages(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    await create_account(h, hr, "employee@synapseos.test", "Priya Raman", "EMPLOYEE")

    admin_view = await h.http.get(f"{API}/accounts", token=admin.access_token)
    assert [account["role"] for account in admin_view.json()] == ["HR"]
    hr_view = await h.http.get(f"{API}/accounts", token=hr.access_token)
    assert [account["role"] for account in hr_view.json()] == ["EMPLOYEE"]


async def test_refuses_to_let_an_account_deactivate_itself(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    response = await h.http.post(f"{API}/accounts/{admin.user_id}/deactivate", token=admin.access_token)
    assert response.status_code == 412
    assert response.json()["code"] == "identity.self_lifecycle_change"


# ── forced password rotation ────────────────────────────────────────────────


async def test_rotation_blocks_every_endpoint_except_password_change_and_logout(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    temporary = (await create_account(h, admin, "hr@synapseos.test", "Hema Rao", "HR"))["temporaryPassword"]
    pending = await login(h, "hr@synapseos.test", temporary)
    assert pending.must_change_password is True

    blocked = await h.http.get(f"{API}/accounts", token=pending.access_token)
    assert blocked.status_code == 412
    assert blocked.json()["code"] == "auth.password_change_required"

    changed = await h.http.post(
        f"{API}/auth/password",
        token=pending.access_token,
        json={"currentPassword": temporary, "newPassword": STRONG_PASSWORD},
    )
    assert changed.status_code == 200
    assert changed.json()["mustChangePassword"] is False
    # Completing the rotation is what activates a provisioned account.
    assert changed.json()["user"]["status"] == "ACTIVE"

    allowed = await h.http.get(f"{API}/accounts", token=changed.json()["accessToken"])
    assert allowed.status_code == 200


async def test_requires_the_current_password_even_when_forced(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    temporary = (await create_account(h, admin, "hr@synapseos.test", "Hema Rao", "HR"))["temporaryPassword"]
    pending = await login(h, "hr@synapseos.test", temporary)
    response = await h.http.post(
        f"{API}/auth/password",
        token=pending.access_token,
        json={"currentPassword": "not-the-temporary-one", "newPassword": STRONG_PASSWORD},
    )
    assert response.status_code == 401


async def test_rejects_a_new_password_that_fails_the_policy(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    response = await h.http.post(
        f"{API}/auth/password",
        token=admin.access_token,
        json={"currentPassword": ADMIN_PASSWORD, "newPassword": "password12345"},
    )
    assert response.status_code == 400


async def test_rejects_reusing_the_current_password(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    response = await h.http.post(
        f"{API}/auth/password",
        token=admin.access_token,
        json={"currentPassword": ADMIN_PASSWORD, "newPassword": ADMIN_PASSWORD},
    )
    assert response.status_code == 400
    assert response.json()["code"] == "identity.password_unchanged"


# ── workspace access ────────────────────────────────────────────────────────


@dataclass
class Org:
    admin: Session
    hr: Session
    employee: Session
    other: Session


@pytest.fixture
async def org(h: Harness) -> Org:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    employee = await onboard(h, hr, "employee@synapseos.test", "Priya Raman", "EMPLOYEE")
    other = await onboard(h, hr, "other@synapseos.test", "Sam Okafor", "EMPLOYEE")
    return Org(admin, hr, employee, other)


async def test_grants_self_scope_with_no_audit_entry(h: Harness, org: Org) -> None:
    response = await probe(h, org.employee)
    assert response.status_code == 200
    assert response.json() == {
        "subjectUserId": org.employee.user_id,
        "actorUserId": org.employee.user_id,
        "grantReason": "SELF",
    }
    assert await elevated_entries(h) == []


async def test_refuses_admin_reading_an_employee_workspace(h: Harness, org: Org) -> None:
    # The headline negative case: Admin holds no workspace-access capability.
    response = await probe(h, org.admin, org.employee.user_id)
    assert response.status_code == 404
    assert await elevated_entries(h) == []


async def test_grants_hr_elevated_access_with_exactly_one_audit_entry(h: Harness, org: Org) -> None:
    response = await probe(h, org.hr, org.employee.user_id, "Reviewing Q3 handover")
    assert response.status_code == 200
    assert response.json() == {
        "subjectUserId": org.employee.user_id,
        "actorUserId": org.hr.user_id,
        "grantReason": "HR_ELEVATED",
    }
    entries = await elevated_entries(h)
    assert len(entries) == 1
    entry = entries[0]
    assert entry["actor_user_id"] == org.hr.user_id
    assert entry["subject_user_id"] == org.employee.user_id
    assert entry["justification"] == "Reviewing Q3 handover"
    assert re.fullmatch(
        r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", str(entry["correlation_id"])
    )


async def test_writes_one_entry_per_elevated_read(h: Harness, org: Org) -> None:
    await probe(h, org.hr, org.employee.user_id, "first look")
    await probe(h, org.hr, org.employee.user_id, "second look")
    assert len(await elevated_entries(h)) == 2


async def test_refuses_hr_reading_another_hr_user(h: Harness, org: Org) -> None:
    second_hr = await onboard(h, org.admin, "hr2@synapseos.test", "Other HR", "HR")
    response = await probe(h, org.hr, second_hr.user_id)
    assert response.status_code == 404
    assert await elevated_entries(h) == []


async def test_refuses_an_employee_reading_a_colleague(h: Harness, org: Org) -> None:
    response = await probe(h, org.employee, org.other.user_id)
    assert response.status_code == 404
    assert await elevated_entries(h) == []


async def test_answers_identically_for_off_limits_and_absent_subjects(h: Harness, org: Org) -> None:
    off_limits = await probe(h, org.employee, org.other.user_id)
    absent = await probe(h, org.employee, "00000000-0000-4000-8000-000000000000")
    # Otherwise any employee could enumerate the org by watching status codes.
    assert off_limits.status_code == absent.status_code
    assert off_limits.json()["code"] == absent.json()["code"]
    assert off_limits.json()["detail"] == absent.json()["detail"]


async def test_refuses_to_read_a_deactivated_employee_even_for_hr(h: Harness, org: Org) -> None:
    deactivated = await h.http.post(
        f"{API}/accounts/{org.employee.user_id}/deactivate", token=org.hr.access_token
    )
    assert deactivated.status_code == 204
    response = await probe(h, org.hr, org.employee.user_id)
    assert response.status_code == 404


async def test_rejects_a_malformed_subject(h: Harness, org: Org) -> None:
    response = await probe(h, org.hr, "not-a-uuid")
    assert response.status_code == 400
    assert response.json()["code"] == "request.invalid_subject"


async def test_only_exposes_the_audit_trail_to_admin(h: Harness, org: Org) -> None:
    await probe(h, org.hr, org.employee.user_id, "for the record")

    hr_view = await h.http.get(f"{API}/audit", token=org.hr.access_token)
    # The party being recorded is not the party who reviews the record.
    assert hr_view.status_code == 403

    admin_view = await h.http.get(f"{API}/audit", token=org.admin.access_token)
    assert admin_view.status_code == 200
    head = admin_view.json()[0]
    assert head["action"] == "WORKSPACE_ELEVATED_ACCESS"
    assert head["actorDisplayName"] == "Hema Rao"
    assert head["subjectDisplayName"] == "Priya Raman"
    assert head["justification"] == "for the record"
    assert len([e for e in admin_view.json() if e["action"] == "WORKSPACE_ELEVATED_ACCESS"]) == 1


async def test_audit_filters_and_validates_its_query(h: Harness, org: Org) -> None:
    await probe(h, org.hr, org.employee.user_id, "filtered")
    filtered = await h.http.get(
        f"{API}/audit",
        token=org.admin.access_token,
        params={"subjectUserId": org.employee.user_id, "limit": "1"},
    )
    assert filtered.status_code == 200
    assert len(filtered.json()) == 1
    for params, code in (
        ({"limit": "0"}, "request.invalid_limit"),
        ({"before": "yesterday"}, "request.invalid_cursor"),
        ({"actorUserId": "x"}, "request.invalid_user_id"),
    ):
        bad = await h.http.get(f"{API}/audit", token=org.admin.access_token, params=params)
        assert bad.status_code == 400
        assert bad.json()["code"] == code


# ── sessions ────────────────────────────────────────────────────────────────


async def test_rotates_the_refresh_token_and_rejects_the_one_it_replaced(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    first = await h.http.post(f"{API}/auth/refresh", cookie=admin.refresh_token)
    assert first.status_code == 200
    rotated = refresh_cookie_of(first)
    assert rotated is not None
    assert rotated != admin.refresh_token

    # The successor has been USED, so whoever presents the original now holds
    # a copy: evidence of a leak, even inside the retry window...
    second = await h.http.post(f"{API}/auth/refresh", cookie=rotated)
    assert second.status_code == 200
    latest = refresh_cookie_of(second)
    replay = await h.http.post(f"{API}/auth/refresh", cookie=admin.refresh_token)
    assert replay.status_code == 401
    # ...and every descendant dies with it, because the attacker may hold one.
    assert (await h.http.post(f"{API}/auth/refresh", cookie=latest)).status_code == 401
    me = await h.http.get(f"{API}/auth/me", token=second.json()["accessToken"])
    assert me.status_code == 401

    reuse = await h.query("SELECT * FROM audit_entries WHERE action = 'SESSION_REUSE_DETECTED'")
    assert len(reuse) == 1


async def test_a_refresh_whose_response_was_lost_can_be_retried_within_the_window(h: Harness) -> None:
    """A reload mid-refresh, or two tabs at once: the client presents the
    retired token again having never received its successor."""
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    lost = await h.http.post(f"{API}/auth/refresh", cookie=admin.refresh_token)
    assert lost.status_code == 200
    never_received = refresh_cookie_of(lost)

    retried = await h.http.post(f"{API}/auth/refresh", cookie=admin.refresh_token)
    assert retried.status_code == 200, retried.text
    replacement = refresh_cookie_of(retried)
    assert replacement not in (None, never_received, admin.refresh_token)
    # Retrying again (a second reload) still works, and still leaves one live token.
    again = await h.http.post(f"{API}/auth/refresh", cookie=admin.refresh_token)
    assert again.status_code == 200
    live = await h.query("SELECT 1 FROM sessions WHERE rotated_at IS NULL AND revoked_at IS NULL")
    assert len(live) == 1

    # The superseded successors were revoked, not treated as reuse: nothing ends
    # the session and nothing is reported.
    assert (await h.http.post(f"{API}/auth/refresh", cookie=never_received)).status_code == 401
    assert (await h.http.post(f"{API}/auth/refresh", cookie=refresh_cookie_of(again))).status_code == 200
    assert await h.query("SELECT 1 FROM audit_entries WHERE action = 'SESSION_REUSE_DETECTED'") == []


async def test_a_replay_after_the_window_or_after_logout_is_never_retried(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    rotated = await h.http.post(f"{API}/auth/refresh", cookie=admin.refresh_token)
    assert rotated.status_code == 200
    await h.query("UPDATE sessions SET rotated_at = rotated_at - interval '11 seconds'")
    late = await h.http.post(f"{API}/auth/refresh", cookie=admin.refresh_token)
    assert late.status_code == 401
    assert (await h.http.post(f"{API}/auth/refresh", cookie=refresh_cookie_of(rotated))).status_code == 401
    assert len(await h.query("SELECT 1 FROM audit_entries WHERE action = 'SESSION_REUSE_DETECTED'")) == 1

    other = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    refreshed = await h.http.post(f"{API}/auth/refresh", cookie=other.refresh_token)
    logout = await h.http.post(f"{API}/auth/logout", token=refreshed.json()["accessToken"])
    assert logout.status_code == 204
    after_logout = await h.http.post(f"{API}/auth/refresh", cookie=other.refresh_token)
    assert after_logout.status_code == 401


async def test_a_failed_refresh_clears_the_cookie(h: Harness) -> None:
    response = await h.http.post(f"{API}/auth/refresh", cookie="not-a-real-token")
    assert response.status_code == 401
    assert response.json()["code"] == "auth.session_invalid"
    cleared = [c for c in response.headers.get_list("set-cookie") if c.startswith("synapseos_refresh=")]
    assert cleared
    assert "Max-Age=0" in cleared[0] or "1970" in cleared[0]

    missing = await h.http.post(f"{API}/auth/refresh")
    assert missing.status_code == 401


async def test_the_refresh_cookie_is_httponly_and_scoped_to_auth(h: Harness) -> None:
    response = await h.http.post(f"{API}/auth/login", json={"email": ADMIN_EMAIL, "password": ADMIN_PASSWORD})
    cookie = next(c for c in response.headers.get_list("set-cookie") if c.startswith("synapseos_refresh="))
    assert "HttpOnly" in cookie
    assert "Path=/api/v1/auth" in cookie
    assert "samesite=lax" in cookie.lower()


async def test_rejects_a_deactivated_users_existing_refresh_token(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    response = await h.http.post(f"{API}/accounts/{hr.user_id}/deactivate", token=admin.access_token)
    assert response.status_code == 204
    refreshed = await h.http.post(f"{API}/auth/refresh", cookie=hr.refresh_token)
    assert refreshed.status_code == 401


async def test_rejects_a_deactivated_users_access_token_immediately(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    assert (await h.http.get(f"{API}/auth/me", token=hr.access_token)).status_code == 200
    await h.http.post(f"{API}/accounts/{hr.user_id}/deactivate", token=admin.access_token)
    # Without the denylist this would keep working until the token expired.
    assert (await h.http.get(f"{API}/auth/me", token=hr.access_token)).status_code == 401


async def test_reactivation_lets_the_account_sign_in_again(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    await h.http.post(f"{API}/accounts/{hr.user_id}/deactivate", token=admin.access_token)
    again = await h.http.post(f"{API}/accounts/{hr.user_id}/deactivate", token=admin.access_token)
    assert again.status_code == 409
    activated = await h.http.post(f"{API}/accounts/{hr.user_id}/activate", token=admin.access_token)
    assert activated.status_code == 204
    await login(h, "hr@synapseos.test", STRONG_PASSWORD)


async def test_rejects_a_deactivated_account_at_login_with_the_right_password(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    await h.http.post(f"{API}/accounts/{hr.user_id}/deactivate", token=admin.access_token)
    response = await h.http.post(
        f"{API}/auth/login", json={"email": "hr@synapseos.test", "password": STRONG_PASSWORD}
    )
    assert response.status_code == 401
    # Same code as a wrong password: no confirmation the account exists.
    assert response.json()["code"] == "auth.invalid_credentials"


async def test_ends_the_access_token_on_logout(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    response = await h.http.post(f"{API}/auth/logout", token=admin.access_token, json={})
    assert response.status_code == 204
    assert (await h.http.get(f"{API}/auth/me", token=admin.access_token)).status_code == 401
    assert (await h.http.post(f"{API}/auth/refresh", cookie=admin.refresh_token)).status_code == 401


async def test_logout_everywhere_ends_every_device(h: Harness) -> None:
    first = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    second = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    response = await h.http.post(f"{API}/auth/logout", token=second.access_token, json={"everywhere": True})
    assert response.status_code == 204
    assert (await h.http.get(f"{API}/auth/me", token=first.access_token)).status_code == 401
    assert (await h.http.post(f"{API}/auth/refresh", cookie=first.refresh_token)).status_code == 401


async def test_signs_other_devices_out_on_password_change_but_keeps_this_one(h: Harness) -> None:
    first = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    second = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    changed = await h.http.post(
        f"{API}/auth/password",
        token=second.access_token,
        json={"currentPassword": ADMIN_PASSWORD, "newPassword": STRONG_PASSWORD},
    )
    assert changed.status_code == 200
    assert (await h.http.get(f"{API}/auth/me", token=first.access_token)).status_code == 401
    # The millisecond watermark: the token minted BY the change still works.
    assert (await h.http.get(f"{API}/auth/me", token=changed.json()["accessToken"])).status_code == 200


async def test_ends_every_session_when_a_credential_is_reset(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    hr = await onboard(h, admin, "hr@synapseos.test", "Hema Rao", "HR")
    reset = await h.http.post(f"{API}/accounts/{hr.user_id}/credential-reset", token=admin.access_token)
    assert reset.status_code == 200
    assert (await h.http.get(f"{API}/auth/me", token=hr.access_token)).status_code == 401
    relogin = await login(h, "hr@synapseos.test", reset.json()["temporaryPassword"])
    assert relogin.must_change_password is True


async def test_rejects_a_forged_or_malformed_bearer_token(h: Harness) -> None:
    responses = await asyncio.gather(
        h.http.get(f"{API}/auth/me"),
        h.http.get(f"{API}/auth/me", headers={"Authorization": "Bearer not-a-jwt"}),
        h.http.get(f"{API}/auth/me", headers={"Authorization": "Basic abc"}),
    )
    assert [response.status_code for response in responses] == [401, 401, 401]


async def test_leaves_health_probes_open(h: Harness) -> None:
    assert (await h.http.get("/health")).status_code == 200


async def test_reports_capabilities_explicitly(h: Harness) -> None:
    admin = await login(h, ADMIN_EMAIL, ADMIN_PASSWORD)
    me = await h.http.get(f"{API}/auth/me", token=admin.access_token)
    assert me.status_code == 200
    assert "hr_account:manage" in me.json()["capabilities"]
    # The absence that defines the model: Admin cannot read employee data.
    assert "employee_workspace:read" not in me.json()["capabilities"]
