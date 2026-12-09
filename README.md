# SynapseOS

AI-powered enterprise workspace platform — a digital personal assistant for
employees. Consolidates tasks, meetings, and documents into one workspace, with
an AI layer that answers questions grounded in the employee's own data.

Single-tenant internal tool. Built as a **modular monolith** following Clean
Architecture and SOLID.

> **Design docs:** [`IMPLEMENTATION_PLAN.md`](./IMPLEMENTATION_PLAN.md) is the
> source of truth for architecture, phasing, and the reasoning behind each
> decision. Read it before making structural changes.

---

## Status

**All ten phases are complete in the API.** Accounts and access control,
tasks, document upload with background extraction and summarisation, meeting
recordings transcribed and summarised with action items you can accept into
tasks, hybrid (keyword + semantic) search, a dashboard read model with task
recommendations, and a multi-agent assistant whose changes always wait for
your confirmation — all behind the `WorkspaceScope` authorization primitive,
hardened, load-tested and packaged as a production image — with a web client
in `frontend/` for every feature, including HR's audited elevated access.

Since then: HR can reassign a task between employees (audited); admins have
an assistant-usage screen; Postgres **row-level security** isolates every
workspace table beneath the application's own checks; uploads can be scanned
for malware (ClamAV); and OpenTelemetry tracing follows a request through the
outbox into its workers. The last two are optional, switched on by
configuration.

The API is **Python** (FastAPI). It was first built in TypeScript (NestJS)
and ported module by module behind the same contract, schema and
configuration; the TypeScript implementation has been removed. See Part 6 of
the [implementation plan](IMPLEMENTATION_PLAN.md) and
[`apps/api/README.md`](apps/api/README.md).

Operating it: [deployment](docs/runbooks/deployment.md) ·
[backup & restore](docs/runbooks/backup-and-restore.md) ·
[incidents](docs/runbooks/incidents.md) ·
[security review](docs/security-review.md) ·
[user guide](docs/user-guide.md)

| Phase | Scope | State |
|---|---|---|
| 0 | Foundation: infra, kernel, CI | ✅ |
| 1 | Identity & access, `WorkspaceScope` | ✅ |
| 2 | API contract & frontend integration | ✅ |
| 3 | Tasks (reference module) | ✅ |
| 4 | Async infrastructure & documents | ✅ |
| 5 | Hybrid search | ✅ |
| 6 | Meetings: transcription, summary, action items → tasks | ✅ |
| 7 | Domain sub-agents | ✅ |
| 8 | Chatbot orchestrator | ✅ |
| 9 | Dashboard & recommendations | ✅ |
| 10 | Hardening & release | ✅ |

---

## Repository layout

```
apps/
  api/                    Python modular monolith (FastAPI) — see its README
frontend/                 React web client (Vite, port 5173, npm)
docs/
  ai-studio-prompt.md     Prompt that generates frontend/ in Google AI Studio
scripts/                  Backup/restore, load test, CI storage setup
openapi.json              API contract — generated from the API, CI-checked
docker-compose.yml        Postgres + pgvector, Redis, RustFS (S3)
IMPLEMENTATION_PLAN.md    Architecture, phases, and design decisions
```

The frontend is generated in Google AI Studio from `openapi.json`. The OpenAPI
spec, not shared code, is the contract between them — see
`IMPLEMENTATION_PLAN.md` §2.5.

---

## Getting started

**Prerequisites:** Python 3.12 with [uv](https://docs.astral.sh/uv/), Node
20.11+ (web client only), Docker, and `ffmpeg` for meeting audio
(`brew install ffmpeg` / `apt-get install ffmpeg`).

AI features need a [Groq API key](https://console.groq.com/keys) in
`apps/api/.env` (`GROQ_API_KEY`): document summaries, meeting transcription
and meeting summaries. Without one, everything else works and those features
report themselves as not configured. The chat model is `GROQ_MODEL`
(default `openai/gpt-oss-120b`); Groq retires models, so check
[the current list](https://console.groq.com/docs/models) if summaries start
failing with "model is not available".

```bash
# 1. Start infrastructure (Postgres + pgvector, Redis, RustFS (S3))
docker compose up -d

# 2. Configure and install the API
cd apps/api
cp .env.example .env
uv sync

# 3. Apply migrations
#    A database created by the earlier TypeScript implementation already has
#    the schema: mark it instead with `uv run alembic stamp 0001_baseline`.
uv run alembic upgrade head

# 4. Seed the first Admin
#    Account creation requires an authenticated Admin, so the first one cannot
#    come from the API. Uses BOOTSTRAP_ADMIN_* from .env; refuses to run if an
#    Admin already exists.
uv run python -m synapseos.seed

# 5. Run the API — http://localhost:3000
uv run python -m synapseos.main

# 6. Run the web client (separate terminal) — http://localhost:5173
cd frontend && cp .env.example .env && npm install && npm run dev
```

| Endpoint | Purpose |
|---|---|
| `http://localhost:3000/health` | Liveness — process is up, checks no dependencies |
| `http://localhost:3000/health/ready` | Readiness — verifies Postgres; 503 when unavailable |
| `http://localhost:3000/api/docs` | Swagger UI (non-production only) |

> **Postgres is on host port `5433`**, not the default 5432, because a native
> Postgres commonly occupies 5432 on dev machines. The container-internal port is
> unchanged.

**Service credentials (local only):** `synapseos` / `synapseos_dev_password`.
RustFS (S3-compatible storage) console at `http://localhost:9001`. If you have an old
`minio-data` volume from before the switch, `docker compose up --remove-orphans`
clears the stale MinIO containers; the volume can be removed by hand.

---

## Commands

From `apps/api`:

| Command | Description |
|---|---|
| `uv run python -m synapseos.main` | Run the API |
| `uv run pytest` | Unit, integration and contract tests — needs the compose Postgres, Redis and storage |
| `uv run pytest -m eval -s tests/eval` | Live evaluations (search relevance, assistant routing) — needs `JINA_API_KEY` / `GROQ_API_KEY` |
| `uv run ruff format --check src tests e2e migrations scripts && uv run ruff check src tests e2e migrations scripts` | Format and lint |
| `uv run mypy` | Strict type check |
| `uv run lint-imports` | **Architecture boundary enforcement** |
| `uv run alembic revision -m "..."` / `alembic upgrade head` | Create / apply a migration |
| `uv run python -m synapseos.seed` | Seed the bootstrap Admin |
| `uv run python scripts/openapi.py` | Regenerate `openapi.json` |
| `uv run python scripts/openapi.py --check` | Fail if the committed spec is stale (CI gate) |
| `docker build -t synapseos-api .` | Production image |

From the repository root: `docker compose up -d` / `down` start and stop the
containers; `docker compose down -v` destroys the volumes.

---

## Architecture rules that are enforced, not just documented

`uv run lint-imports` fails the build on violations of either constraint
below, and a test proves each rule rejects code that breaks it. Both run in CI. This is deliberate — architecture that lives only in a document erodes.

**1. Clean Architecture layering.** Dependencies point inward:

```
interface ──┐
            ├──> application ──> domain ──> (shared kernel only)
infrastructure ──┘
```

`domain/` may import nothing but the `kernel`. This is what keeps database and
HTTP concerns out of entities.

**2. Module boundaries.** A module may not reach into another module's
internals. Cross-module access goes through the target module's root package —
its published contract — or through domain events.

```
modules/tasks/
├── domain/           entities, value objects, invariants — kernel only
├── application/      use cases, port interfaces
├── infrastructure/   repository impls, adapters, wiring
├── interface/        HTTP router, request/response models
└── __init__.py       the module's public surface
```

Adding a feature module? Copy `modules/tasks/` — the reference module — wire
it in `infra/container.py`, mount its router in `app.py`, and add it to the
import-linter containers in `pyproject.toml`.

---

## Security model in one paragraph

Every read of workspace data is scoped to exactly one employee. Authorization is
not "who can see this record" but "whose workspace am I in" — expressed as a
`WorkspaceScope` value object that can only be produced by the authorization
layer, and that every retrieval repository requires. The AI layer inherits this
unchanged: a supervisor chatbot delegates to four domain sub-agents, and no
agent's tools accept a user identifier, so a prompt-injected document cannot
express "fetch someone else's data." See `IMPLEMENTATION_PLAN.md` §3.1.

Roles are **not** a ladder. Admin holds every account-management capability and
**no** access to employee workspace data; HR holds the workspace access Admin
lacks, and every use of it writes an audit entry before the data is read. The
grant table is `apps/api/src/synapseos/kernel/authority.py` — one file, readable in
a minute, and the only place authority is defined.

---

## Contributing

1. Read the relevant section of `IMPLEMENTATION_PLAN.md` first.
2. Record non-obvious decisions as an ADR in `docs/adr/`.
3. Run the format, lint, `mypy`, `lint-imports` and `pytest` commands above
   before pushing.
4. If you changed an API surface, run `uv run python scripts/openapi.py` and
   commit the spec — CI fails on a stale one, because the frontend is built
   against it.
