# SynapseOS API — Python

The Python (FastAPI) implementation of the SynapseOS API, being ported module
by module from the TypeScript implementation in `apps/api`. It serves the
**same API contract** (`openapi.json` at the repository root), uses the **same
PostgreSQL schema**, and reads the **same environment variables**, so the web
client and existing data work unchanged. When every operation is served and
the end-to-end checks pass, the TypeScript backend is removed.

Progress: `uv run python scripts/parity.py`.

## Stack

FastAPI + Pydantic v2 · SQLAlchemy 2 (async, asyncpg) · Alembic · structlog ·
pytest · ruff · mypy (strict) · import-linter · uv.

## Run it

Infrastructure comes from the repository's `docker compose up -d`. In
development the API reads `../api/.env` (override with `SYNAPSEOS_ENV_FILE`).

```bash
uv sync
uv run alembic upgrade head          # a fresh database; an existing one: alembic stamp 0001_baseline
uv run python -m synapseos.main      # http://localhost:3000, docs at /api/docs
```

## Checks (all run in CI)

```bash
uv run ruff format --check src tests migrations scripts
uv run ruff check src tests migrations scripts
uv run mypy                          # strict
uv run lint-imports                  # architecture rules
uv run pytest                        # needs the compose Postgres + Redis
```

## Layout

```
src/synapseos/
  kernel/        pure building blocks: errors, ids, clock — no frameworks
  infra/         config, logging, HTTP surface (problems, headers), database
  modules/<m>/
    domain/          entities and rules — kernel only
    application/     use cases and ports
    infrastructure/  adapters (database, external APIs)
    interface/       HTTP routers and request/response models
    __init__.py      the module's published contract
  app.py         the application factory: the one place the HTTP surface is shaped
migrations/      Alembic; the baseline replays the Prisma-era schema exactly
```

Errors are raised as `kernel` exceptions and rendered as
`application/problem+json` with the same stable `code` values as before.
