"""Identity's pure parts, and compatibility with what the TypeScript
implementation already stored and issued."""

from __future__ import annotations

from datetime import UTC, datetime, timedelta

import pytest

from synapseos.kernel import (
    AccessPolicy,
    AuditRecord,
    AuditTrail,
    AuthenticatedActor,
    ElevatedAccessRecord,
    ForbiddenError,
    NotFoundError,
    PreconditionFailedError,
    Role,
    SubjectDirectory,
    UserId,
    ValidationError,
    WorkspaceScope,
    is_uuid,
    iso,
)
from synapseos.modules.identity.domain import Email, Identity, PasswordPolicy, Session
from synapseos.modules.identity.infrastructure.argon2_hasher import (
    PRODUCTION_PARAMS,
    TEST_PARAMS,
    Argon2PasswordHasher,
    CryptoSecretGenerator,
)
from synapseos.modules.identity.infrastructure.jwt_tokens import JwtAccessTokenVerifier
from synapseos.modules.identity.infrastructure.redis_denylist import RedisAccessTokenDenylist

# Produced by the TypeScript implementation (@node-rs/argon2, production
# parameters) for the password "typescript-made-this-hash".
TS_HASH = "$argon2id$v=19$m=19456,t=2,p=1$++uUwYKCVU1Doi1Q78R//Q$kQYqwGm6sigmUgm/cDh/zGgGPcb+eP10+m/ifJDDFOU"

# Minted by the TypeScript JwtService (expires in 2036) with the test secret.
TS_TOKEN = (
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIyYjIyZTFiYi1hYjM3LTRjN2QtODQ5Yy0xY2IzOWJkMjgxZTUiLCJyb2xl"
    "IjoiSFIiLCJqdGkiOiIxMTExMTExMS0xMTExLTQxMTEtODExMS0xMTExMTExMTExMTEiLCJzZmkiOiIyMjIyMjIyMi0yMjIyLTQyMjIt"
    "ODIyMi0yMjIyMjIyMjIyMjIiLCJtY3AiOmZhbHNlLCJpbXMiOjE3OTY2NzM1NTk5MTcsImlhdCI6MTc5NjY3MzU1OSwiZXhwIjoyMTEy"
    "MDMzNTU5LCJhdWQiOiJzeW5hcHNlb3MtYXBpIiwiaXNzIjoic3luYXBzZW9zIn0.h5M4GgWn58cTz1XFXvA7BSxhtcwNQAETvwhrfOu7Vvg"
)
TEST_SECRET = "test-only-signing-key-0123456789abcdefghijklmnop"

EMPLOYEE = UserId("00000000-0000-4000-8000-000000000001")
OTHER = UserId("00000000-0000-4000-8000-000000000002")
HR = UserId("00000000-0000-4000-8000-000000000003")
ADMIN = UserId("00000000-0000-4000-8000-000000000004")


class Directory(SubjectDirectory):
    def __init__(self, roles: dict[UserId, Role]) -> None:
        self.roles = roles

    async def active_role_of(self, user_id: UserId) -> Role | None:
        return self.roles.get(user_id)


class Trail(AuditTrail):
    def __init__(self, *, fail: bool = False) -> None:
        self.fail = fail
        self.elevated: list[ElevatedAccessRecord] = []

    async def record_elevated_access(self, record: ElevatedAccessRecord) -> None:
        if self.fail:
            raise ConnectionError("audit store down")
        self.elevated.append(record)

    async def record(self, entry: AuditRecord) -> None:
        pass


DIRECTORY = Directory({EMPLOYEE: "EMPLOYEE", OTHER: "EMPLOYEE", HR: "HR", ADMIN: "ADMIN"})


async def authorize(actor: AuthenticatedActor, subject: UserId, trail: Trail | None = None) -> WorkspaceScope:
    return await WorkspaceScope.authorize(
        actor=actor,
        subject_user_id=subject,
        policy=AccessPolicy(),
        directory=DIRECTORY,
        audit=trail or Trail(),
    )


# ── WorkspaceScope ──────────────────────────────────────────────────────────


async def test_self_access_needs_no_audit() -> None:
    trail = Trail(fail=True)
    scope = await authorize(AuthenticatedActor(EMPLOYEE, "EMPLOYEE"), EMPLOYEE, trail)
    assert scope.grant_reason == "SELF"
    assert scope.is_self


async def test_hr_elevated_access_is_audited_before_it_is_granted() -> None:
    trail = Trail()
    scope = await authorize(AuthenticatedActor(HR, "HR"), EMPLOYEE, trail)
    assert scope.grant_reason == "HR_ELEVATED"
    assert trail.elevated == [ElevatedAccessRecord(HR, EMPLOYEE, None)]


async def test_an_unrecordable_elevated_access_is_denied() -> None:
    with pytest.raises(ForbiddenError) as raised:
        await authorize(AuthenticatedActor(HR, "HR"), EMPLOYEE, Trail(fail=True))
    assert raised.value.code == "access.audit_unavailable"


@pytest.mark.parametrize(
    ("actor", "subject"),
    [
        (AuthenticatedActor(ADMIN, "ADMIN"), EMPLOYEE),  # Admin never reads workspaces
        (AuthenticatedActor(EMPLOYEE, "EMPLOYEE"), OTHER),  # nor do colleagues
        (AuthenticatedActor(HR, "HR"), ADMIN),  # HR reads employees only
        (AuthenticatedActor(HR, "HR"), UserId("00000000-0000-4000-8000-0000000000ff")),  # absent
    ],
)
async def test_every_other_combination_is_not_found(actor: AuthenticatedActor, subject: UserId) -> None:
    trail = Trail()
    with pytest.raises(NotFoundError) as raised:
        await authorize(actor, subject, trail)
    assert raised.value.code == "workspace.not_found"
    assert trail.elevated == []


async def test_a_scope_cannot_be_forged_or_widened() -> None:
    with pytest.raises(TypeError):
        WorkspaceScope(object(), EMPLOYEE, EMPLOYEE, "SELF")
    scope = await authorize(AuthenticatedActor(EMPLOYEE, "EMPLOYEE"), EMPLOYEE)
    with pytest.raises(AttributeError):
        scope.subject_user_id = OTHER


def test_admin_and_hr_hold_disjoint_capabilities() -> None:
    policy = AccessPolicy()
    assert "employee_workspace:read" not in policy.capabilities_of("ADMIN")
    assert "audit_log:read" not in policy.capabilities_of("HR")
    assert policy.manageable_roles(AuthenticatedActor(ADMIN, "ADMIN")) == ["HR"]
    assert policy.manageable_roles(AuthenticatedActor(HR, "HR")) == ["EMPLOYEE"]
    assert policy.manageable_roles(AuthenticatedActor(EMPLOYEE, "EMPLOYEE")) == []


# ── Domain ──────────────────────────────────────────────────────────────────


def test_email_is_normalised_and_validated() -> None:
    assert Email.create("  Priya@Example.COM ").value == "priya@example.com"
    for bad in ("", "no-at-sign", "a@b", "a b@c.d"):
        with pytest.raises(ValidationError):
            Email.create(bad)


@pytest.mark.parametrize(
    ("password", "code"),
    [
        ("short", "identity.password_too_short"),
        ("x" * 129, "identity.password_too_long"),
        ("MyPassword-is-long", "identity.password_too_common"),
        ("abababababab", "identity.password_too_uniform"),
    ],
)
def test_password_policy(password: str, code: str) -> None:
    with pytest.raises(ValidationError) as raised:
        PasswordPolicy.validate(password)
    assert raised.value.code == code


def test_password_policy_accepts_a_passphrase() -> None:
    PasswordPolicy.validate("correct-horse-battery-staple")


def test_an_account_cannot_change_its_own_activation_state() -> None:
    with pytest.raises(PreconditionFailedError):
        Identity.assert_not_self(ADMIN, ADMIN)


def test_session_reports_reuse_ahead_of_revocation() -> None:
    now = datetime(2026, 1, 1, tzinfo=UTC)
    session = Session.begin(
        id="s1",
        identity_id=EMPLOYEE,
        refresh_token_hash="h",
        family_id="f",
        now=now,
        expires_at=now + timedelta(days=1),
    )
    assert session.unusable_reason(now) is None
    successor = session.rotate(id="s2", refresh_token_hash="h2", now=now, expires_at=now + timedelta(days=1))
    assert successor.family_id == "f"
    session.revoke(now)
    assert session.unusable_reason(now) == "REUSED"
    assert successor.unusable_reason(now + timedelta(days=2)) == "EXPIRED"


def test_a_rotated_session_may_be_retried_only_briefly_and_only_while_unrevoked() -> None:
    now = datetime(2026, 1, 1, tzinfo=UTC)
    session = Session.begin(
        id="s1",
        identity_id=EMPLOYEE,
        refresh_token_hash="h",
        family_id="f",
        now=now,
        expires_at=now + timedelta(days=1),
    )
    assert not session.may_retry(now)  # never rotated: nothing to retry
    session.rotate(id="s2", refresh_token_hash="h2", now=now, expires_at=now + timedelta(days=1))
    assert session.may_retry(now + timedelta(seconds=10))
    assert not session.may_retry(now + timedelta(seconds=11))
    replacement = session.retry_successor(
        id="s3", refresh_token_hash="h3", now=now, expires_at=now + timedelta(days=1)
    )
    assert (replacement.family_id, replacement.unusable_reason(now)) == ("f", None)
    session.revoke(now)
    assert not session.may_retry(now)


# ── Compatibility with the TypeScript implementation ───────────────────────


async def test_verifies_a_hash_the_typescript_implementation_stored() -> None:
    hasher = Argon2PasswordHasher(PRODUCTION_PARAMS)
    assert await hasher.verify(TS_HASH, "typescript-made-this-hash")
    assert not await hasher.verify(TS_HASH, "wrong")
    assert not await hasher.verify("not-a-hash", "anything")
    assert not hasher.needs_rehash(TS_HASH)


async def test_cheaper_hashes_are_upgraded_on_next_login() -> None:
    weak = await Argon2PasswordHasher(TEST_PARAMS).hash("a-password-value")
    assert Argon2PasswordHasher(PRODUCTION_PARAMS).needs_rehash(weak)
    assert not Argon2PasswordHasher(TEST_PARAMS).needs_rehash(TS_HASH)


class NoDenylist(RedisAccessTokenDenylist):
    def __init__(self) -> None:
        pass

    async def is_revoked(self, **_: object) -> bool:
        return False


async def test_accepts_an_access_token_the_typescript_implementation_issued() -> None:
    claims = await JwtAccessTokenVerifier(TEST_SECRET, NoDenylist()).verify(TS_TOKEN)
    assert claims is not None
    assert claims.user_id == "2b22e1bb-ab37-4c7d-849c-1cb39bd281e5"
    assert claims.role == "HR"
    assert claims.session_family_id == "22222222-2222-4222-8222-222222222222"
    assert claims.issued_at == datetime.fromtimestamp(1796673559.917, UTC)
    assert (
        await JwtAccessTokenVerifier("a-different-secret-0123456789abcdef", NoDenylist()).verify(TS_TOKEN)
        is None
    )


def test_generated_secrets_have_the_expected_shape() -> None:
    secrets = CryptoSecretGenerator()
    assert len(secrets.token()) == 43
    temporary = secrets.temporary_password()
    assert len(temporary) == 19
    assert temporary.count("-") == 3
    assert not set(temporary) & set("0O1lI")


def test_uuid_check_and_iso_match_javascript() -> None:
    assert is_uuid("00000000-0000-4000-8000-000000000000")
    assert not is_uuid("{00000000-0000-4000-8000-000000000000}")
    assert not is_uuid("00000000000040008000000000000000")
    assert iso(datetime(2026, 1, 2, 3, 4, 5, 6000, tzinfo=UTC)) == "2026-01-02T03:04:05.006Z"
