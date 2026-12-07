"""The application factory.

`create_app` is the one place the HTTP surface is shaped. The server, the
tests and the OpenAPI generator all call it, so none of them can drift — the
same rule `configureApp` enforced in the TypeScript implementation.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

from synapseos.infra.config import Settings
from synapseos.infra.container import Container
from synapseos.infra.http.middleware import HttpSurfaceMiddleware
from synapseos.infra.http.problems import install_problem_handlers
from synapseos.infra.logging import configure_logging
from synapseos.modules.health.interface.router import router as health_router

API_PREFIX = "/api/v1"


def create_app(settings: Settings, *, container: Container | None = None) -> FastAPI:
    configure_logging(settings.LOG_LEVEL, production=settings.is_production)
    built = container or Container.build(settings)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        yield
        await built.close()

    app = FastAPI(
        title="SynapseOS API",
        version="1.0.0",
        lifespan=lifespan,
        # Interactive docs are a development convenience, as before.
        docs_url=None if settings.is_production else "/api/docs",
        redoc_url=None,
        openapi_url=None if settings.is_production else "/api/docs-json",
    )
    app.state.container = built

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
    return app
