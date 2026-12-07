"""Run the API: `uv run python -m synapseos.main` (or uvicorn with --factory)."""

from __future__ import annotations

import os

import uvicorn
from fastapi import FastAPI

from synapseos.app import create_app
from synapseos.infra.config import load_settings


def build() -> FastAPI:
    # During the switch-over the Python API reads the same .env as the
    # TypeScript one, so both run against one configuration.
    env_file = os.environ.get("SYNAPSEOS_ENV_FILE", "../api/.env")
    return create_app(load_settings(env_file=env_file if os.path.exists(env_file) else None))


if __name__ == "__main__":
    settings = load_settings(env_file=os.environ.get("SYNAPSEOS_ENV_FILE", "../api/.env"))
    uvicorn.run("synapseos.main:build", factory=True, host="0.0.0.0", port=settings.PORT, proxy_headers=True)  # noqa: S104
