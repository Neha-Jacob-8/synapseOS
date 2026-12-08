"""Liveness and readiness, outside the `/api/v1` prefix — as before, so load
balancers and orchestrators keep probing the same paths."""

from __future__ import annotations

import time
from typing import Any

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse

from synapseos.infra.http.auth import route_policy
from synapseos.modules.health.application.probes import HealthProbe

_STARTED = time.monotonic()

router = APIRouter(prefix="/health", tags=["health"])


@router.get(
    "",
    operation_id="Health_liveness",
    summary="Liveness probe",
    description="Returns 200 whenever the process is running. Checks no dependencies.",
)
@route_policy(public=True)
async def liveness() -> dict[str, Any]:
    return {"status": "ok", "uptimeSeconds": int(time.monotonic() - _STARTED)}


@router.get(
    "/ready",
    operation_id="Health_readiness",
    summary="Readiness probe",
    description="Verifies downstream dependencies. Returns 503 when any is unavailable.",
    responses={503: {"description": "At least one dependency is unavailable."}},
)
@route_policy(public=True)
async def readiness(request: Request) -> JSONResponse:
    probes: list[HealthProbe] = request.app.state.container.health_probes
    info: dict[str, Any] = {}
    error: dict[str, Any] = {}
    for probe in probes:
        result = await probe.probe()
        entry = {"status": "up" if result.healthy else "down", **result.details}
        (info if result.healthy else error)[probe.name] = entry
    # The same body shape @nestjs/terminus produced.
    healthy = not error
    return JSONResponse(
        {"status": "ok" if healthy else "error", "info": info, "error": error, "details": {**info, **error}},
        status_code=200 if healthy else 503,
    )
