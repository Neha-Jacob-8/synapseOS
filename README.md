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

**In progress: a Python port of the backend** (`apps/api-py`, FastAPI), module
by module behind the same API contract — see Part 6 of the
[implementation plan](IMPLEMENTATION_PLAN.md) and `apps/api-py/README.md`.

Operating it: [deployment](docs/runbooks/deployment.md) ·
[backup & restore](docs/runbooks/backup-and-restore.md) ·
[incidents](docs/runbooks/incidents.md) ·
[security review](docs/security-review.md) ·
[user guide](docs/user-guide.md)

| Phase | Scope | State |
|---|---|---|
| 0 | Foundation: monorepo, infra, kernel, CI | ✅ |
| 1 | Identity & access, `WorkspaceScope` | ✅ |
| 2 | API contract & frontend integration | ✅ |
| 3 | Tasks (reference module) | ✅ |
| 4 | Async infrastructure & documents | ✅ API |
| 5 | Hybrid search | ✅ API |
| 6 | Meetings: transcription, summary, action items → tasks | ✅ API |
| 7 | Domain sub-agents | ✅ API |
| 8 | Chatbot orchestrator | ✅ API |
| 9 | Dashboard & recommendations | ✅ API |
| 10 | Hardening & release | ✅ |

---

## Repository layout

```
apps/
  api/                    NestJS modular monolith
frontend/                 React web client (Vite, port 5173)
packages/
  contracts/              Job schemas shared API <-> worker
  config/                 Shared tsconfig / eslint base
docs/
  ai-studio-prompt.md     Prompt that generates frontend/ in Google AI Studio
openapi.json              API contract — committed build artifact, CI-checked
docker-compose.yml        Postgres + pgvector, Redis, RustFS (S3)
IMPLEMENTATION_PLAN.md    Architecture, phases, and design decisions
```

The frontend is generated in Google AI Studio from `openapi.json` and lives
outside the pnpm workspace (it uses npm). The OpenAPI spec, not a shared
TypeScript package, is the contract between them — see
`IMPLEMENTATION_PLAN.md` §2.5.

---

## Getting started

**Prerequisites:** Node 20.11+, pnpm 9 (`corepack enable`), Docker, and
`ffmpeg` for meeting audio (`brew install ffmpeg` / `apt-get install ffmpeg`).

AI features need a [Groq API key](https://console.groq.com/keys) in
`apps/api/.env` (`GROQ_API_KEY`): document summaries, meeting transcription
and meeting summaries. Without one, everything else works and those features
report themselves as not configured. The chat model is `GROQ_MODEL`
(default `openai/gpt-oss-120b`); Groq retires models, so check
[the current list](https://console.groq.com/docs/models) if summaries start
failing with "model is not available".

```bash
# 1. Install dependencies
pnpm install

# 2. Start infrastructure (Postgres + pgvector, Redis, RustFS (S3))
pnpm infra:up

# 3. Configure the API
cp apps/api/.env.example apps/api/.env

# 4. Apply migrations
pnpm db:migrate

# 5. Seed the first Admin
#    Account creation requires an authenticated Admin, so the first one cannot
#    come from the API. Uses BOOTSTRAP_ADMIN_* from .env; refuses to run if an
#    Admin already exists.
pnpm --filter @synapseos/api db:seed

# 6. Run the API
pnpm dev

# 7. Run the web client (separate terminal) — http://localhost:5173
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

| Command | Description |
|---|---|
| `pnpm dev` | API in watch mode |
| `pnpm build` | Build all workspaces |
| `pnpm test` | Unit tests — no infrastructure needed |
| `pnpm --filter @synapseos/api test:integration` | Integration tests — needs Postgres + Redis |
| `pnpm lint` | ESLint — **includes architecture boundary enforcement** |
| `pnpm typecheck` | Type check, no emit |
| `pnpm db:migrate` | Create and apply a migration |
| `pnpm --filter @synapseos/api db:seed` | Seed the bootstrap Admin |
| `pnpm openapi:generate` | Regenerate `openapi.json` |
| `pnpm openapi:check` | Fail if the committed spec is stale (CI gate) |
| `pnpm infra:up` / `infra:down` | Start / stop containers |
| `pnpm infra:reset` | Destroy volumes and recreate |

---

## Architecture rules that are enforced, not just documented

`pnpm lint` fails the build on violations of either constraint below. Both run
in CI. This is deliberate — architecture that lives only in a document erodes.

**1. Clean Architecture layering.** Dependencies point inward:

```
interface ──┐
            ├──> application ──> domain ──> (shared kernel only)
infrastructure ──┘
```

`domain/` may import nothing but `shared/`. This is what keeps Prisma types and
HTTP concerns out of entities.

**2. Module boundaries.** A module may not reach into another module's
internals. Cross-module access goes through the target module's root barrel —
its published contract — or through domain events.

```
modules/tasks/
├── domain/           entities, value objects, invariants — zero dependencies
├── application/      use cases, port interfaces
├── infrastructure/   repository impls, adapters
├── interface/        controllers, DTOs
└── tasks.module.ts   DI wiring + the module's public surface
```

Adding a feature module? Copy `modules/tasks/` — the reference module — and
register it in `app.module.ts`.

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
grant table is `apps/api/src/shared/kernel/authority.ts` — one file, readable in
a minute, and the only place authority is defined.

---

## Contributing

1. Read the relevant section of `IMPLEMENTATION_PLAN.md` first.
2. Record non-obvious decisions as an ADR in `docs/adr/`.
3. Run `pnpm lint && pnpm typecheck && pnpm test` before pushing.
4. If you changed an API surface, run `pnpm openapi:generate` and commit the
   spec — CI fails on a stale one, because the frontend is generated from it.
