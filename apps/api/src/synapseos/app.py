"""The application factory.

`create_app` is the one place the HTTP surface is shaped. The server, the
tests and the OpenAPI generator all call it, so none of them can drift — the
same rule `configureApp` enforced in the TypeScript implementation.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import APIRouter, Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware

from synapseos.infra.config import Settings
from synapseos.infra.container import Container
from synapseos.infra.http.auth import enforce_route_policy
from synapseos.infra.http.middleware import HttpSurfaceMiddleware
from synapseos.infra.http.openapi import install_openapi
from synapseos.infra.http.problems import install_problem_handlers
from synapseos.infra.logging import configure_logging
from synapseos.infra.tracing import install_tracing
from synapseos.modules.assistant.interface.router import router as assistant_router
from synapseos.modules.audit.interface.router import router as audit_router
from synapseos.modules.dashboard.interface.router import router as dashboard_router
from synapseos.modules.documents.interface.router import router as documents_router
from synapseos.modules.health.interface.router import router as health_router
from synapseos.modules.identity.interface.router import accounts_router, auth_router
from synapseos.modules.meetings.interface.router import router as meetings_router
from synapseos.modules.search.interface.router import router as search_router
from synapseos.modules.tasks.interface.router import router as tasks_router

API_PREFIX = "/api/v1"


def create_app(settings: Settings, *, container: Container | None = None) -> FastAPI:
    configure_logging(settings.LOG_LEVEL, production=settings.is_production)
    built = container or Container.build(settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        if settings.OUTBOX_RELAY_ENABLED:
            await built.start_background()
        yield
        await built.close()

    app = FastAPI(
        title="SynapseOS API",
        version="0.1.0",
        lifespan=lifespan,
        # Interactive docs are a development convenience, as before.
        docs_url=None if settings.is_production else "/api/docs",
        redoc_url=None,
        openapi_url=None if settings.is_production else "/api/docs-json",
        # The guard chain runs before every handler; routes opt out, never in.
        dependencies=[Depends(enforce_route_policy)],
    )
    app.state.container = built
    install_tracing(settings, app, built.engine)

    install_problem_handlers(app, expose_internal_errors=not settings.is_production)

    # Order: CORS innermost-out so preflights are answered before anything else.
    if settings.CORS_ALLOWED_ORIGINS:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=list(settings.CORS_ALLOWED_ORIGINS),
            allow_credentials=True,
            allow_methods=["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
            allow_headers=["Content-Type", "Authorization", "X-Request-Id"],
            expose_headers=["X-Request-Id"],
            max_age=86_400,
        )
    app.add_middleware(HttpSurfaceMiddleware, strict_csp=settings.is_production)

    app.include_router(health_router)
    api = APIRouter(prefix=API_PREFIX)
    module_routers = (
        audit_router,
        auth_router,
        accounts_router,
        tasks_router,
        documents_router,
        meetings_router,
        search_router,
        assistant_router,
        dashboard_router,
    )
    for router in module_routers:
        api.include_router(router)
    app.include_router(api)
    install_openapi(app, (health_router, *module_routers))
    return app
