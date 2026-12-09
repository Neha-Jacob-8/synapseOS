"""The guard chain, secure by default.

One app-wide dependency runs before every handler, in the order the
TypeScript guards ran: authenticate → rate limit → forced password rotation →
capability → workspace scope. A route opts OUT of authentication with
`@route_policy(public=True)`; forgetting to annotate a new route leaves it
authenticated, never open.

Handlers then receive what the chain established through `CurrentActor`,
`CurrentClaims` and `CurrentScope` — they never re-derive it.
"""

from __future__ import annotations

from collections.abc import Callable
from dataclasses import dataclass, replace
from typing import TYPE_CHECKING, Annotated, Any, TypeVar

from fastapi import Depends, Query, Request

from synapseos.infra.rate_limit import RateLimitBucket
from synapseos.infra.row_security import bind_subject
from synapseos.kernel import (
    AccessTokenClaims,
    AuthenticatedActor,
    Capability,
    ForbiddenError,
    PreconditionFailedError,
    UnauthorizedError,
    UserId,
    ValidationError,
    WorkspaceScope,
    is_uuid,
)

if TYPE_CHECKING:
    from synapseos.infra.container import Container


@dataclass(frozen=True, slots=True)
class RoutePolicy:
    public: bool = False
    rate_limit: RateLimitBucket = "default"
    allow_during_password_rotation: bool = False
    capability: Capability | None = None
    workspace_scope: bool = False


_DEFAULT = RoutePolicy()
_ATTRIBUTE = "__synapseos_route_policy__"

F = TypeVar("F", bound=Callable[..., Any])


def route_policy(**changes: Any) -> Callable[[F], F]:
    """Annotate a handler. Composable: later annotations add to earlier ones."""

    def decorate(endpoint: F) -> F:
        current: RoutePolicy = getattr(endpoint, _ATTRIBUTE, _DEFAULT)
        setattr(endpoint, _ATTRIBUTE, replace(current, **changes))
        return endpoint

    return decorate


def policy_of(endpoint: Callable[..., Any]) -> RoutePolicy:
    policy: RoutePolicy = getattr(endpoint, _ATTRIBUTE, _DEFAULT)
    return policy


def container_of(request: Request) -> Container:
    container: Container = request.app.state.container
    return container


def _bearer_token(request: Request) -> str | None:
    scheme, _, value = request.headers.get("authorization", "").partition(" ")
    if scheme.lower() != "bearer" or not value or " " in value:
        return None
    return value


def _client_ip(request: Request) -> str:
    return request.client.host if request.client else "unknown"


async def _rate_limit_subject(
    request: Request, bucket: RateLimitBucket, actor: AuthenticatedActor | None
) -> str:
    ip = _client_ip(request)
    if bucket == "login":
        email = ""
        try:
            body = await request.json()
            if isinstance(body, dict) and isinstance(body.get("email"), str):
                email = body["email"].strip().lower()
        except Exception:  # noqa: S110 — an unreadable body simply has no email
            pass
        return f"{ip}|{email}"
    return actor.user_id if actor else f"ip:{ip}"


async def enforce_route_policy(request: Request) -> None:
    endpoint = request.scope.get("endpoint")
    policy = policy_of(endpoint) if endpoint is not None else _DEFAULT
    container = container_of(request)

    # 1. Authentication.
    claims: AccessTokenClaims | None = None
    actor: AuthenticatedActor | None = None
    if not policy.public:
        token = _bearer_token(request)
        if token is None:
            raise UnauthorizedError("Authentication required", "auth.missing_token")
        claims = await container.identity.verifier.verify(token)
        if claims is None:
            raise UnauthorizedError("Authentication required", "auth.invalid_token")
        actor = AuthenticatedActor(claims.user_id, claims.role)
    request.state.claims = claims
    request.state.actor = actor

    # 2. Rate limit — after authentication, so the budget is per user.
    await container.rate_limiter.check(
        policy.rate_limit, await _rate_limit_subject(request, policy.rate_limit, actor)
    )

    # 3. Forced password rotation.
    if (
        not policy.public
        and not policy.allow_during_password_rotation
        and claims is not None
        and claims.must_change_password
    ):
        raise PreconditionFailedError(
            "Password must be changed before continuing", "auth.password_change_required"
        )

    # 4. Capability.
    if policy.capability is not None:
        if actor is None:
            raise ForbiddenError("Insufficient permissions", "access.forbidden")
        if not container.access_policy.can(actor, policy.capability):
            raise ForbiddenError(
                "Insufficient permissions", "access.forbidden", {"requiredCapability": policy.capability}
            )

    # 5. Workspace scope — the one place authorization of workspace reads happens.
    if policy.workspace_scope:
        if actor is None:
            raise ForbiddenError("Insufficient permissions", "access.forbidden")
        requested = request.query_params.get("subjectUserId")
        if requested is not None and not is_uuid(requested):
            raise ValidationError("subjectUserId must be a UUID", "request.invalid_subject")
        justification = (request.query_params.get("justification") or "").strip()[:1000] or None
        scope = await WorkspaceScope.authorize(
            actor=actor,
            subject_user_id=UserId(requested) if requested is not None else actor.user_id,
            policy=container.access_policy,
            directory=container.identity.subject_directory,
            audit=container.audit.trail,
            justification=justification,
        )
        request.state.workspace_scope = scope
        # The database's half of the same decision: row-level security admits
        # this subject's rows, and only theirs, for the rest of the request.
        bind_subject(scope.subject_user_id)


def _current_actor(request: Request) -> AuthenticatedActor:
    actor: AuthenticatedActor | None = getattr(request.state, "actor", None)
    if actor is None:
        raise RuntimeError("CurrentActor used on a public route — remove one or the other.")
    return actor


def _current_claims(request: Request) -> AccessTokenClaims:
    claims: AccessTokenClaims | None = getattr(request.state, "claims", None)
    if claims is None:
        raise RuntimeError("CurrentClaims used on a public route — remove one or the other.")
    return claims


def _current_scope(
    request: Request,
    subject_user_id: Annotated[
        str | None,
        Query(
            alias="subjectUserId",
            description=(
                "Whose workspace to read. Defaults to the caller. Only HR may name another user, "
                "only for an active employee, and every such read is audited."
            ),
            json_schema_extra={"format": "uuid"},
        ),
    ] = None,
    justification: Annotated[
        str | None,
        Query(
            max_length=1000,
            description="Reason for elevated access, stored on the audit entry. Ignored for your own workspace.",
        ),
    ] = None,
) -> WorkspaceScope:
    # The parameters exist for validation and the published contract; the
    # guard has already read them.
    scope: WorkspaceScope | None = getattr(request.state, "workspace_scope", None)
    if scope is None:
        raise RuntimeError(
            "CurrentScope used without route_policy(workspace_scope=True): no authorization check ran."
        )
    return scope


CurrentActor = Annotated[AuthenticatedActor, Depends(_current_actor)]
CurrentClaims = Annotated[AccessTokenClaims, Depends(_current_claims)]
CurrentScope = Annotated[WorkspaceScope, Depends(_current_scope)]
