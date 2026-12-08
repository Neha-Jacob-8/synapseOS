"""The OpenAPI document — `openapi.json` at the repository root.

Security is DERIVED from each route's guard policy rather than declared a
second time: an operation is documented as needing a bearer token exactly
when the guard demands one, so the spec cannot claim a route is protected
while it is open (or the reverse).
"""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any, Final

from fastapi import APIRouter, FastAPI
from fastapi.openapi.utils import get_openapi
from fastapi.routing import APIRoute

from synapseos.infra.http.auth import policy_of

SECURITY_SCHEME: Final = "access-token"

DESCRIPTION: Final = """AI-powered enterprise workspace platform.

**This spec is the frontend contract.** The web client is built against this
document; it is not maintained in the API repository.

### Conventions
- Errors use RFC 7807 `application/problem+json` with a stable `code` field.
- Every response carries an `x-request-id` header; quote it in bug reports.
- All workspace data is scoped to a single employee. Endpoints never return
  another user's records, regardless of the caller's role."""

TAGS: Final = [{"name": "health", "description": "Liveness and readiness probes"}]


METHODS: Final = ("get", "post", "put", "patch", "delete")


def _public_by_operation(routers: Sequence[APIRouter]) -> dict[str, bool]:
    """Every operation's guard policy, keyed by operation id. Read from the
    routers as declared — every route here names its operation id."""
    found: dict[str, bool] = {}
    for router in routers:
        for route in router.routes:
            if isinstance(route, APIRoute) and route.operation_id is not None:
                found[route.operation_id] = policy_of(route.endpoint).public
    return found


def contract_schema(app: FastAPI, routers: Sequence[APIRouter]) -> dict[str, Any]:
    if app.openapi_schema is not None:
        return app.openapi_schema

    schema = get_openapi(
        title=app.title,
        version=app.version,
        description=DESCRIPTION,
        routes=app.routes,
        tags=TAGS,
    )
    schema.setdefault("components", {})["securitySchemes"] = {
        SECURITY_SCHEME: {"type": "http", "scheme": "bearer", "bearerFormat": "JWT"}
    }
    public = _public_by_operation(routers)
    for path, item in schema["paths"].items():
        for method in METHODS:
            operation = item.get(method)
            if operation is None:
                continue
            operation_id = operation.get("operationId")
            if operation_id not in public:
                # Fail closed: an operation whose policy cannot be found must
                # not be published as if it were open.
                raise RuntimeError(
                    f"{method.upper()} {path} has no named operation with a known guard policy"
                )
            if not public[operation_id]:
                operation["security"] = [{SECURITY_SCHEME: []}]

    app.openapi_schema = schema
    return schema


def install_openapi(app: FastAPI, routers: Sequence[APIRouter]) -> None:
    app.openapi = lambda: contract_schema(app, routers)  # type: ignore[method-assign]
