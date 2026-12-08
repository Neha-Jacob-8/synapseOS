"""Run the API: `uv run python -m synapseos.main` (or uvicorn with --factory)."""

from __future__ import annotations

import uvicorn
from fastapi import FastAPI

from synapseos.app import create_app
from synapseos.infra.config import env_file_path, load_settings


def build() -> FastAPI:
    return create_app(load_settings(env_file=env_file_path()))


if __name__ == "__main__":
    settings = load_settings(env_file=env_file_path())
    uvicorn.run(
        "synapseos.main:build",
        factory=True,
        host="0.0.0.0",  # noqa: S104 — inside a container, the only way to be reachable
        port=settings.PORT,
        proxy_headers=True,
        # Logging is configured by the application (JSON in production);
        # uvicorn must not install its own plain-text handlers over it.
        log_config=None,
        access_log=False,
    )
