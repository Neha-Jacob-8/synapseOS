# SynapseOS API

The SynapseOS API: a Python (FastAPI) modular monolith. It serves the API
contract in `openapi.json` at the repository root — generated from this code
and checked in CI — over the PostgreSQL schema in `migrations/`.

It was first built in TypeScript (NestJS) and ported module by module behind
the same contract, schema and environment variables, so the web client,
existing databases and deployment configuration carried over unchanged.

## Stack

FastAPI + Pydantic v2 · SQLAlchemy 2 (async, asyncpg) · Alembic · structlog ·
Redis-backed job queue · pytest · ruff · mypy (strict) · import-linter · uv.

## Run it

Infrastructure comes from the repository's `docker compose up -d`. The API,
Alembic and the seed read `.env` from this directory (override with
`SYNAPSEOS_ENV_FILE`); start from `.env.example`.

```bash
cp .env.example .env
uv sync
uv run alembic upgrade head          # a database the TypeScript API created: alembic stamp 0001_baseline
uv run python -m synapseos.seed      # the first Admin, from BOOTSTRAP_ADMIN_*
uv run python -m synapseos.main      # http://localhost:3000, docs at /api/docs
```

## Checks (all run in CI)

```bash
uv run ruff format --check src tests e2e migrations scripts
uv run ruff check src tests e2e migrations scripts
uv run mypy                                  # strict
uv run lint-imports                          # architecture rules
uv run pytest                                # needs the compose Postgres, Redis and storage
uv run python scripts/openapi.py --check     # openapi.json matches the code
```

The integration tests connect as `synapseos_app`, an ordinary role they
create on first run, so row-level security is in force for every test
(`tests/database.py` explains why the superuser cannot be used).

Live evaluations against real model providers are not part of the default
run, and cost API calls:

```bash
JINA_API_KEY=... uv run pytest -m eval -s tests/eval/test_search_relevance.py   # search relevance
GROQ_API_KEY=... uv run pytest -m eval -s tests/eval/test_assistant_live.py     # agents + routing (≥90%)
```

## Release

```bash
docker build -t synapseos-api .
docker run --rm --env-file owner.env synapseos-api alembic upgrade head
docker run --rm --env-file owner.env synapseos-api python -m synapseos.seed   # first deployment only
docker run -d --env-file prod.env -p 3000:3000 synapseos-api                 # as the ordinary app role
```

Migrations and the seed run as the database owner; the API as an ordinary
role, or row-level security has no effect — see
[the deployment runbook](../../docs/runbooks/deployment.md#database-roles-and-row-level-security).

`e2e/` drives a running server over HTTP only — onboarding, tasks, a presigned
upload to storage, search, the dashboard, isolation and session rotation. CI
runs it against the freshly built image:

```bash
E2E_BASE_URL=http://localhost:3000 E2E_ADMIN_EMAIL=... E2E_ADMIN_PASSWORD=... uv run pytest e2e
```

## Layout

```
src/synapseos/
  kernel/        pure building blocks: errors, ids, clock, WorkspaceScope — no frameworks
  infra/         config, logging, database, Redis jobs, outbox relay, storage, HTTP surface
  modules/<m>/
    domain/          entities and rules — kernel only
    application/     use cases and ports
    infrastructure/  adapters (database, external APIs) and wiring
    interface/       HTTP routers and request/response models
    __init__.py      the module's published contract
  app.py         the application factory: the one place the HTTP surface is shaped
  main.py        the server entry point
  seed.py        the first-Admin bootstrap
migrations/      Alembic; the baseline reproduces the original schema exactly
e2e/             end-to-end checks against a running server
scripts/         openapi.json generation
```

Errors are raised as `kernel` exceptions and rendered as
`application/problem+json` with stable `code` values.
