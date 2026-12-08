"""`openapi.json` tells the TRUTH about the server.

The web client is built against that file, so a spec that drifts becomes a
runtime bug in someone else's codebase. Every route it advertises must
resolve, and every operation it marks as secured must refuse an anonymous
caller.
"""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import pytest

from synapseos.app import create_app
from tests.harness import Harness

CONTRACT = Path(__file__).resolve().parents[4] / "openapi.json"
METHODS = ("get", "post", "put", "patch", "delete")
PLACEHOLDER = "00000000-0000-4000-8000-000000000000"


def operations() -> list[tuple[str, str, dict[str, Any]]]:
    spec = json.loads(CONTRACT.read_text())
    return [
        (method.upper(), path, operation)
        for path, item in spec["paths"].items()
        for method, operation in item.items()
        if method in METHODS
    ]


def concrete(path: str) -> str:
    # A well-formed value for every path parameter: the route must resolve,
    # whether or not the resource exists.
    return re.sub(r"\{[^}]+\}", PLACEHOLDER, path)


def test_the_committed_spec_is_exactly_what_the_application_generates(harness: Harness) -> None:
    """`scripts/openapi.py --check` in CI says the same; this keeps a local
    `pytest` run honest too. A fresh app: the harness adds a test-only route."""
    app = create_app(harness.container.settings, container=harness.container)
    generated = json.loads(json.dumps(app.openapi()))
    assert json.loads(CONTRACT.read_text()) == generated, (
        "openapi.json is stale — run `uv run python scripts/openapi.py`"
    )


async def test_serves_every_route_it_advertises(harness: Harness) -> None:
    missing: list[str] = []
    for method, path, _ in operations():
        response = await harness.http.request(method, concrete(path))
        body = response.json() if response.headers.get("content-type", "").endswith("json") else {}
        # A route that does not exist is the framework's 404; a missing
        # RESOURCE behind a real route is a domain 404 with its own code.
        if response.status_code == 404 and body.get("code") == "http.not_found":
            missing.append(f"{method} {path}")
    assert missing == [], "Routes in openapi.json that the server does not serve"


async def test_rejects_anonymous_calls_to_every_operation_the_spec_marks_as_secured(harness: Harness) -> None:
    leaks: list[str] = []
    secured = [(method, path) for method, path, operation in operations() if operation.get("security")]
    assert len(secured) == 50
    for method, path in secured:
        response = await harness.http.request(method, concrete(path))
        if response.status_code != 401:
            leaks.append(f"{method} {path} → {response.status_code}")
    assert leaks == [], "Operations documented as secured that did not return 401"


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("GET", "/health"),
        ("GET", "/health/ready"),
        ("POST", "/api/v1/auth/login"),
        ("POST", "/api/v1/auth/refresh"),
    ],
)
async def test_the_operations_documented_as_public_need_no_token(
    harness: Harness, method: str, path: str
) -> None:
    (operation,) = [op for m, p, op in operations() if (m, p) == (method, path)]
    assert "security" not in operation
    response = await harness.http.request(method, path, json={} if method == "POST" else None)
    assert response.status_code != 401 or response.json()["code"] != "auth.missing_token"
