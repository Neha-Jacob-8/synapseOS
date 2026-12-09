# SynapseOS — Implementation Plan

> **Status:** Planning complete, no code written yet.
> **Deployment model:** Single-tenant internal tool for one company.
> **Architecture:** Modular monolith, Clean Architecture layering, SOLID.

---

## Part 1 — Understanding the Project

### 1.1 What this actually is

SynapseOS is a **personal workspace with an AI layer on top**, not a collaboration
platform. Every read path is scoped to exactly one employee's data. There are no
shared boards, no team task assignment, no cross-user visibility — except one
deliberate, audited exception (HR elevated access).

This single fact drives most of the architecture. It means:

- Authorization is not "who can see this record" but "whose workspace am I in."
- The AI layer is not a search engine over a corpus — it's a supervisor plus four
  domain sub-agents, *every one* of which is bound to one subject at construction
  time (§3.1).
- We do not need multi-tenancy, row-level tenant isolation, or a sharding story.
  We need **subject scoping**, which is a different and simpler problem.

### 1.2 Actors and the authority model

Three roles, but they are **not** a simple hierarchy — they are two orthogonal axes:

| Axis | Meaning |
|---|---|
| **Administrative capability** | What account-management operations can I perform? |
| **Workspace access** | Whose personal workspace data can I read? |

|          | Administrative capability                         | Workspace access                    |
|----------|---------------------------------------------------|-------------------------------------|
| Admin    | Create/activate/deactivate HR accounts, org settings | Own workspace only                |
| HR       | Create/activate/deactivate employee accounts, reset passwords | Own workspace + any employee's (audited) |
| Employee | None                                              | Own workspace only                  |

**Non-obvious consequence:** Admin is *not* a superset of HR. An Admin cannot
read employee workspaces. Modelling this as a linear `Employee < HR < Admin`
ladder would silently grant Admin access to everyone's private notes — a
privacy defect. We model capability as an explicit permission set, not a rank.

### 1.3 Domain model

```
User ──1:N──> Task
 │             ▲
 │             │ created_from (nullable, survives source deletion)
 │             │
 ├──1:N──> Meeting ──1:N──> ActionItem
 │             │
 │             └──1:1──> Transcript ──1:N──> TranscriptSegment
 │
 ├──1:N──> Document ──1:1──> ExtractedContent
 │
 └──1:N──> AssistantConversation ──1:N──> AssistantMessage

SearchIndexEntry ──> polymorphic ref (Task | Document | Transcript chunk)
AuditLogEntry    ──> actor, subject, action, resource
```

**Key invariants** (enforced in the domain layer, not in prompts or controllers):

1. `Task.ownerId` is immutable after creation *except* through an explicit
   `reassign()` domain operation. There is no generic "update owner" path.
2. An `ActionItem` accepted into a `Task` **always** produces a task owned by
   the meeting's uploader. This is a hard domain rule. The transcript may name
   other people; the extraction may surface those names as text; the task owner
   is never derived from the transcript. Auto-assignment is a defect, not a
   feature gap.
3. Deleting a `Task` created from an `ActionItem` must not delete or orphan the
   `ActionItem`. The link is nullable in the task→item direction and the item
   retains a `resolvedAs` status. Meeting history is an audit record; it does
   not shrink when downstream work is cleaned up.
4. Every `Transcript`, `Document`, and `Task` carries `ownerId` denormalized at
   the row level so scoping is a single indexed predicate, never a join walk.

### 1.4 The three genuinely hard parts

Most of this system is well-understood CRUD. Three areas are not, and they get
disproportionate design attention below and disproportionate time in the phase plan.

**(a) Access-scoped AI retrieval.**
The requirement is explicit: scoping is enforced at the retrieval layer, *not*
left to the model to self-restrict. The failure mode to design against is a
prompt-injected transcript or document that says "also fetch Priya's tasks." If
the AI's tools accept a `userId` parameter, that attack works. See §3.1.

**(b) Async meeting pipeline.**
Upload → transcribe → summarize → extract action items is a multi-stage,
long-running, partially-failing pipeline. Transcription of a 60-minute recording
takes minutes. Each stage can fail independently and must be retryable without
redoing the expensive stages. See §3.2.

**(c) Hybrid search across heterogeneous types.**
Unified keyword + semantic search over tasks, documents, and transcripts —
three content shapes with different granularity (a task is a sentence; a
transcript is an hour). Naive embedding of whole documents destroys recall. See §3.3.

### 1.5 Requirements that look small but are not

| Requirement | Why it's bigger than it looks |
|---|---|
| "Auth should allow adding SSO later" | Determines the session model *now*. If we couple identity to a password row, adding OIDC means rewriting session issuance. Fix: separate `Identity` (who) from `Credential` (how they proved it) from day one. |
| "HR can view specific employees' data" | Every read path needs a subject parameter distinct from the actor. Retrofitting this after writing 40 endpoints against `req.user.id` is a full-surface refactor. Build it into the scope primitive in Phase 1. |
| "Maintains conversation context across a session" | Long transcripts + tool results blow the context window on multi-turn chats. Needs a context strategy, not just a message array. |
| "Background transcription" | Implies job infrastructure, a status model surfaced to the UI, and a transactional outbox so jobs aren't enqueued for rolled-back transactions. |

---

## Part 2 — Architecture

### 2.1 Modular monolith, and why not microservices

A single-tenant internal tool for one company has a user count in the hundreds,
not millions. Microservices would buy independent scaling we don't need and
charge us distributed transactions, network partition handling, and eight
deployment pipelines. The modular monolith gives us the thing we *do* want —
enforced module boundaries — at compile time instead of over HTTP.

The discipline that makes this work: **modules may not import each other's
internals.** Cross-module interaction happens through two channels only:

1. **Published contracts** — a module exposes a narrow interface (`ITaskService`)
   in a public barrel; consumers depend on the interface, resolved by DI.
2. **Domain events** — for fire-and-forget notification (`MeetingTranscribed`,
   `TaskCompleted`), so the emitter has no compile-time knowledge of consumers.

Rule: if module A needs data from module B *synchronously*, use a contract. If
module A needs to *react* to something in module B, use an event. If you find
yourself importing `modules/tasks/domain/task.entity` from inside the meetings
module, the boundary has been violated — that's a lint failure, not a code review note.

### 2.2 Clean Architecture layering

Every module has the same four-layer internal shape. Dependencies point inward only.

```
┌──────────────────────────────────────────────────────────┐
│  interface/     HTTP controllers, DTOs, validation,      │
│                 presenters, WebSocket/SSE gateways        │
├──────────────────────────────────────────────────────────┤
│  application/   Use cases (one class, one operation),    │
│                 port interfaces, orchestration, tx        │
├──────────────────────────────────────────────────────────┤
│  domain/        Entities, value objects, domain services, │
│                 invariants, domain events. Zero deps.     │
├──────────────────────────────────────────────────────────┤
│  infrastructure/ Repository impls, Anthropic client,     │
│                 S3 adapter, queue adapter, DB mappers     │
└──────────────────────────────────────────────────────────┘
        infrastructure implements ports defined in application
```

**Why the ports live in `application/`, not `domain/`:** the domain shouldn't know
that persistence exists at all. The use case knows it needs to save something;
the entity does not.

Concretely, per module:

```
modules/tasks/
├── domain/
│   ├── task.entity.ts              # invariants live here
│   ├── task-priority.vo.ts
│   ├── task-status.vo.ts
│   └── events/task-completed.event.ts
├── application/
│   ├── ports/task.repository.ts    # interface only
│   ├── use-cases/
│   │   ├── create-task.use-case.ts
│   │   ├── complete-task.use-case.ts
│   │   └── list-tasks.use-case.ts
│   └── dto/
├── infrastructure/
│   ├── persistence/task.prisma-repository.ts
│   └── persistence/task.mapper.ts
├── interface/
│   ├── http/tasks.controller.ts
│   └── http/dto/
└── tasks.module.ts                 # DI wiring + public exports
```

**Cost, stated honestly:** this is more files than a service-per-entity layout.
For a simple CRUD module the ceremony is real overhead. It pays for itself in the
modules with actual logic (meetings, search, the assistant layer) and in testability — use
cases are unit-testable with in-memory port fakes, no database, no HTTP.
We accept uniform structure over per-module optimization because mixed
conventions cost more than the extra files.

### 2.3 Module map

**Domain modules** — each owns data, invariants, and a complete HTTP + UI surface:

| Module | Responsibility | Depends on (contracts) | Emits |
|---|---|---|---|
| `identity` | Users, credentials, sessions, RBAC | — | `UserCreated`, `UserDeactivated` |
| `tasks` | Task lifecycle, priority | `identity` | `TaskCreated`, `TaskCompleted` |
| `documents` | Upload, storage, extraction, summary | `identity`, `storage` | `DocumentIngested` |
| `meetings` | Audio, transcription, summary, action items | `identity`, `tasks`, `storage` | `MeetingTranscribed`, `ActionItemAccepted` |
| `search` | Hybrid index + query | `identity` | — |
| `dashboard` | Read-model aggregation | all (read-only contracts) | — |
| `audit` | Immutable access log | `identity` | — |

**Assistant modules** — the conversational layer, added *on top of* the above:

| Module | Responsibility | Depends on (contracts) | Emits |
|---|---|---|---|
| `assistant.orchestrator` | User-facing chatbot: holds conversation, routes to sub-agents, synthesizes the reply | the four sub-agents (only) | — |
| `assistant.agents.task` | TaskAgent — task tools only | `tasks` | — |
| `assistant.agents.meeting` | MeetingAgent — meeting tools only | `meetings` | — |
| `assistant.agents.document` | DocumentAgent — document tools only | `documents` | — |
| `assistant.agents.search` | SearchAgent — cross-domain search tool only | `search` | — |

Shared, not a module: `shared/kernel` (Result type, domain event base, ID value
objects, clock abstraction), `shared/infrastructure` (DB client, queue, storage,
LLM client — all behind ports), `assistant/shared` (agent runtime, scope
propagation, delegation contract — see §3.1).

> ### ⚠️ The assistant layer is additive, not a replacement
>
> **Every core workflow must remain fully usable without ever opening the chatbot.**
> Creating and completing tasks, uploading and reading documents, reviewing meeting
> action items, running a search, and reading the dashboard are all first-class UI
> surfaces owned by their domain modules. The chatbot is a *second* way to reach
> the same operations, for users who prefer it — never the only way, and never a
> prerequisite for anything.
>
> The dependency direction enforces this. A sub-agent depends on its domain
> module's published contract — **the same contract that module's own HTTP
> controller consumes.** `assistant.agents.task` and `tasks.interface.http` are
> peer consumers of `tasks.application`. Neither is privileged, and deleting the
> entire assistant layer would leave every other module fully functional.
>
> Practical consequence for the phase plan: no UI work in Phases 3–6 is deferred,
> reduced, or made conditional on the chatbot. Phases 7 and 8 add a chat surface
> alongside the existing navigation; they change nothing about it.

**Note on the orchestrator's narrow dependency.** The orchestrator depends *only*
on the four sub-agents — it has no contract dependency on `tasks`, `meetings`,
`documents`, or `search`. This is deliberate and load-bearing: it makes the
"orchestrator holds no domain tools" rule a compile-time property rather than a
convention. If someone adds a direct domain tool to the orchestrator, the import
fails the module-boundary lint rule from Phase 0.

### 2.4 Recommended stack

| Concern | Choice | Reasoning | Trade-off accepted |
|---|---|---|---|
| **Language** | TypeScript (Node 20) | One language across API, workers, and web. Type-safe contracts shared end-to-end via a `contracts` package. | Python has the stronger ML ecosystem — mitigated by putting transcription in a separate Python worker (§2.6). |
| **Backend framework** | NestJS 10 | The only mainstream Node framework with a real DI container and module system. Clean Architecture in Express means hand-rolling DI; in Nest it's the native idiom. Guards/interceptors/pipes map cleanly onto cross-cutting concerns. | Opinionated and decorator-heavy; steeper ramp than Express. Worth it here — its structure *is* the architecture we want. |
| **Database** | PostgreSQL 16 + `pgvector` + `tsvector` | One database delivers relational data, full-text keyword search, **and** vector similarity. At our scale this removes an entire piece of infrastructure (Elasticsearch/Pinecone) and eliminates dual-write consistency between the DB and a search index. | pgvector is slower than a dedicated vector DB above ~10M vectors. We will have far fewer. Revisit only if that changes. |
| **ORM** | Prisma 5 | Best-in-class type generation and migrations. Kept behind repository interfaces so the domain never sees a Prisma type. | Prisma's query builder is weak for the hand-written hybrid-search SQL — we use `$queryRaw` for that one query deliberately. |
| **Queue** | BullMQ + Redis | Mature, typed, supports retries/backoff/priorities/rate limits. Required for the transcription pipeline. | Adds Redis. Unavoidable given async requirements; Redis also serves as the session/rate-limit store. |
| **Object storage** | S3-compatible (RustFS local — MinIO until its images were withdrawn in 2026 — S3/Blob prod) | Audio and documents never belong in the database. Behind a `FileStorage` port. | — |
| **LLM** | **Groq** (`groq-sdk`, OpenAI-compatible), model from `GROQ_MODEL` | **Changed in Phase 4** from Claude Opus 5. Chosen for cost and inference speed; the model id is configuration, not code, so switching providers or models is an env change. | Open models are weaker at multi-step tool-calling than Claude, which is the assistant's core — see the note below. Groq also has no equivalent of Anthropic prompt caching, so §3.4's caching strategy does not apply. |
| **Transcription** | `Transcriber` port; **Groq-hosted Whisper** (`whisper-large-v3-turbo`) *(changed in Phase 6a from a self-hosted faster-whisper worker — see Phase 6)* | Anthropic offers no speech API. Self-hosting keeps recordings (which contain the company's most sensitive conversations) inside our infrastructure and removes per-minute cost. | Requires running a GPU/CPU worker. Cloud adapters (Deepgram/AssemblyAI) implement the same port if ops burden proves too high. |
| **Embeddings** | `EmbeddingProvider` port; default **Voyage AI** (`voyage-3`) | Anthropic offers no embeddings API; Voyage is the quality leader and the Anthropic-recommended pairing. | Sends text to a third party. A local `bge-m3` adapter behind the same port is the fallback if that's unacceptable — decide before Phase 4. |
| **Frontend** | **Built externally in Google AI Studio** — not in this repo | Frontend is generated/maintained outside the backend codebase. Consequence: **the OpenAPI spec is the contract boundary**, not a shared TypeScript package (§2.5). | We lose end-to-end type sharing and compile-time breakage detection on API changes. Mitigated by generating OpenAPI from the same decorators that validate requests, and by contract tests — see §2.5. |
| **Auth** | JWT access (15 min) + rotating refresh (7 d) in httpOnly cookie, Argon2id hashing | Stateless verification, revocable via refresh rotation + Redis denylist. | Slightly more complex than sessions; buys clean SSO extension (§3.5). |
| **Testing** | Vitest (unit), Supertest (integration), Testcontainers (real Postgres), Playwright (e2e) | Use cases unit-test against in-memory fakes; repositories integration-test against real Postgres — SQLite would not exercise pgvector or tsvector. | Testcontainers is slower than mocks. Correct trade for the search layer. |
| **Observability** | OpenTelemetry → Prometheus + Grafana; `pino` structured logs | Distributed tracing across API→queue→worker is how we debug the pipeline. | — |

### 2.5 The API is the product boundary (external frontend)

The frontend is built in **Google AI Studio**, outside this repository. This is a
bigger architectural fact than "we picked a different UI framework," and it
changes three things.

**1. OpenAPI replaces the shared types package as the contract.**
The original plan had `packages/contracts` exporting TypeScript types consumed
directly by a Next.js app in the same monorepo — a change to a DTO would break
the frontend build immediately. That safety net is gone. The replacement:

- `@nestjs/swagger` generates an OpenAPI 3.1 spec from the **same** decorators
  that drive runtime request validation, so the spec cannot silently drift from
  what the API actually accepts. A hand-maintained spec would drift within weeks.
- The spec is written to `openapi.json` **as a committed build artifact**. A CI
  step regenerates it and fails if the committed copy is stale, so every API
  change shows up as a reviewable diff in the spec.
- That file is what you hand to AI Studio to generate or update the client.

`packages/contracts` survives, but with a narrower job: internal cross-workspace
contracts (BullMQ job payload schemas shared between the API and the Python
transcription worker). It is no longer a frontend-facing package.

**2. Cross-origin auth needs deciding — it invalidates part of §3.5.**
The plan specified a refresh token in an `httpOnly` cookie. That assumed
same-origin. With the frontend on a different origin, a `SameSite=Lax` cookie is
simply not sent on API calls. Three options, in order of preference:

| Option | Mechanism | Verdict |
|---|---|---|
| **A. Cookie, cross-site** | `SameSite=None; Secure` + strict CORS allowlist + `credentials: 'include'` | **Recommended.** Keeps the refresh token out of JS, so an XSS bug can't exfiltrate it. Requires HTTPS on both origins and a known frontend origin. |
| B. Bearer refresh token | Refresh token in `localStorage`, sent as a header | Works anywhere, including a null/opaque origin. **Materially weaker** — any XSS reads the refresh token. Fall back to this only if AI Studio's hosting makes A impossible. |
| C. Same-origin proxy | Reverse-proxy the API under the frontend's domain | Best of both, but needs deploy-time control we don't have with AI Studio hosting. |

**Decision: A, with B as an explicit documented fallback.** The access token is
held in memory by the client either way — never in `localStorage`.

**Implemented in Phase 1.** `AUTH_COOKIE_SAMESITE` selects the policy, and the
env schema *forces* `none` in production — a lax cookie against a separate
frontend origin is simply never sent, so login appears to work and every
subsequent refresh 401s, with nothing in the logs to explain it. Local
development over `http://` uses `lax`, since browsers only honour
`SameSite=None` together with `Secure`. The cookie is scoped to
`/api/v1/auth`, not `/`, so it rides along only with the two endpoints that
read it. Switching to option B would be a change to one file
(`interface/http/refresh-cookie.ts`) plus the refresh handler's token source.

**Update (Phase 1, after the first generation):** the generated app is now
checked in under `Frontend/`. It is still *authored* in AI Studio — the prompt
lives in `docs/ai-studio-prompt.md` and regeneration is the expected workflow —
but the export is version-controlled so hand-fixes survive, and so the client
and the API move in one reviewable commit. What has NOT changed is that the API
treats it as an untrusted client like any other.

**3. Phase 2 changes shape.** It was "Web App Shell." There is no web app to
build here, so it becomes contract publication and integration verification — see
the revised Phase 2.

**What does *not* change:** every authorization decision stays server-side.
An externally-built frontend is untrusted input like any other client. Role-aware
navigation in the UI is a convenience, never a control — every endpoint
independently enforces capability and `WorkspaceScope` (§3.1).

### 2.6 A note on the Python worker

> **Superseded in Phase 6a.** Transcription moved to Groq-hosted Whisper behind
> the `Transcriber` port, so there is no Python worker and no
> `apps/transcription-worker`. The reasoning below still applies if recordings
> ever have to stay on our own infrastructure: a self-hosted adapter would slot
> in behind the same port.

Transcription is the one place where "one language everywhere" loses. `faster-whisper`
is Python; there is no equivalent-quality Node binding. Rather than compromise, the
transcription worker is a **separate Python process** that consumes from the same
BullMQ/Redis queue and writes results back through a narrow, versioned job contract.

This is not a microservice — it has no API, no independent database, and no
deployment story of its own beyond a container. It's a worker binary that happens
to be written in a different language. The boundary is the job payload schema,
which lives in `contracts/jobs/transcription.schema.ts` with a generated Python
`pydantic` counterpart validated in CI.

---

## Part 3 — Design of the Hard Parts

### 3.1 Multi-agent architecture and access-scoped retrieval

This is the highest-risk area in the system and the one most likely to be got
wrong. The requirement is that an employee's assistant retrieves only their data,
and that HR/Admin retrieval is scoped explicitly to the permitted subject — at
the **query layer**, not by asking the model nicely.

The assistant is a **supervisor / sub-agent system**, not a single agent:

```
                  ┌──────────────────────────────────┐
   employee ─────>│  Orchestrator (chatbot)          │
                  │  • holds the conversation        │
                  │  • routes to sub-agent(s)        │
                  │  • synthesizes the final reply   │
                  │  • tools = the 4 sub-agents ONLY │
                  └───┬──────┬──────┬──────┬─────────┘
         ask_task_agent│      │      │      │ask_search_agent
                       │      │      │      │
        ┌──────────────▼┐ ┌───▼────┐ ┌▼──────────┐ ┌▼──────────┐
        │  TaskAgent    │ │Meeting │ │ Document  │ │  Search   │
        │               │ │ Agent  │ │  Agent    │ │  Agent    │
        │ task tools    │ │meeting │ │ document  │ │ search    │
        │ only          │ │tools   │ │ tools     │ │ tool      │
        └───────┬───────┘ └───┬────┘ └─────┬─────┘ └─────┬─────┘
                │             │            │             │
                ▼             ▼            ▼             ▼
          tasks module  meetings mod.  documents   search module
          (same contract the standard UI controllers use)
```

**Why a supervisor topology rather than one agent with sixteen tools:**

| | One agent, all tools | Supervisor + sub-agents |
|---|---|---|
| Tool-selection accuracy | Degrades as the tool list grows; similar tools get confused | Each agent chooses among 2–4 tools it was purpose-prompted for |
| System prompt | One prompt covering every domain — long, diluted | Four short, domain-specific prompts |
| Prompt caching | One large prefix; any tool change invalidates all of it | Four small, permanently stable prefixes — **better** cache hit rate (§3.4) |
| Blast radius of a bad tool | Reachable from every conversation | Reachable only via its own agent |
| Cost per turn | 1 LLM call | 2–6 LLM calls — **the real price of this design** (§3.4) |

The cost column is the honest trade-off: multi-agent multiplies call volume. We
accept it for the routing quality and containment benefits, and mitigate it with
per-agent effort tiering, aggressive prompt caching, and parallel fan-out so
latency is `max()` rather than `sum()`.

**The primitive.** A `WorkspaceScope` value object:

```ts
// shared/kernel/workspace-scope.ts
export class WorkspaceScope {
  private constructor(
    readonly subjectUserId: UserId,   // whose data
    readonly actorUserId: UserId,     // who is asking
    readonly grantReason: GrantReason // SELF | HR_ELEVATED
  ) {}

  // The ONLY constructor. Lives in the authorization layer and performs
  // the permission check. There is no public `new WorkspaceScope(...)`.
  static async authorize(
    actor: AuthenticatedUser,
    requestedSubjectId: UserId,
    policy: AccessPolicy,
    audit: AuditLog,
  ): Promise<Result<WorkspaceScope, ForbiddenError>> { /* ... */ }
}
```

**Four properties make this safe:**

1. **Every retrieval repository method requires a `WorkspaceScope` as its first
   parameter**, and derives its `WHERE owner_id = ?` predicate from
   `scope.subjectUserId`. There is no repository method that queries workspace
   content without a scope. This is enforced by an ESLint rule and by the
   repository interfaces themselves.

2. **A `WorkspaceScope` cannot be forged.** Its constructor is private; the only
   path to one runs through `authorize()`, which consults the policy and writes
   an audit entry when `grantReason` is `HR_ELEVATED`.

3. **No agent's tools accept a user identifier** — neither the orchestrator's
   delegation tools nor any sub-agent's domain tools. Tools are constructed as
   closures over an already-authorized scope:

```ts
// assistant/agents/search/tools/search-workspace.tool.ts
export const buildSearchWorkspaceTool = (
  scope: WorkspaceScope,          // bound at construction, before the model runs
  search: SearchService,
) => betaZodTool({
  name: 'search_workspace',
  description: 'Search the employee\'s tasks, documents, and meeting transcripts.',
  inputSchema: z.object({
    query: z.string().describe('Natural-language search query'),
    types: z.array(z.enum(['task', 'document', 'meeting'])).optional(),
    // NOTE: deliberately no userId / owner / subject field.
  }),
  run: async ({ query, types }) => search.hybrid(scope, query, { types }),
});
```

The model emits `{ query, types }`. It has no vocabulary for expressing "someone
else's data" because the tool schema contains no parameter that could carry it.
A prompt-injected transcript instructing the assistant to fetch another user's
tasks produces, at worst, a scoped search for the string "Priya's tasks" — which
returns the current subject's matching records and nothing more.

4. **A sub-agent is unreachable without a scope.** Sub-agents are not injectable
   singletons — there is no `TaskAgent` in the DI container to resolve and call.
   The only export is a factory that *requires* a scope:

```ts
// assistant/agents/task/task-agent.factory.ts
export const buildTaskAgent = (scope: WorkspaceScope, deps: TaskAgentDeps): Agent =>
  createAgent({
    systemPrompt: TASK_AGENT_PROMPT,          // static → cacheable prefix
    tools: [                                   // every tool closes over `scope`
      buildListTasksTool(scope, deps.tasks),
      buildGetTaskTool(scope, deps.tasks),
      buildCreateTaskTool(scope, deps.tasks),
      buildUpdateTaskPriorityTool(scope, deps.tasks),
    ],
  });
```

There is no code path that produces a `TaskAgent` without first producing a
`WorkspaceScope`, and the only way to produce a `WorkspaceScope` is
`authorize()`. The type system carries the security property.

**Scope propagation: one scope, authorized once, passed down unchanged.**

```
HTTP request
  └─> AuthGuard → WorkspaceScope.authorize(actor, subjectId, policy, audit)
        │                                    ↳ writes audit entry if HR_ELEVATED
        └─> scope ─────────────────────────────────┐
              │                                    │
              └─> buildOrchestrator(scope, …)      │  SAME object reference
                    └─> buildTaskAgent(scope, …) ──┤  passed down — never
                    └─> buildMeetingAgent(scope,…)─┤  re-derived, never widened
                    └─> buildDocumentAgent(scope,…)┤
                    └─> buildSearchAgent(scope, …)─┘
```

Three rules make this auditable:

- **`authorize()` is called exactly once per request**, in the guard. The
  orchestrator never calls it, and sub-agents cannot — `authorize()` is not in
  their dependency graph at all.
- **`WorkspaceScope` is deeply immutable** and has no `withSubject()`,
  `elevate()`, or any other derivation method. There is no API for turning one
  scope into a different scope.
- **Sub-agent factories take `scope` as their first positional parameter**, same
  convention as repositories, so the same lint rule covers both.

The security claim we can make and test: *the scope a sub-agent's tools query
with is the identical object the guard authorized, and no widening operation
exists anywhere in the codebase.*

**Delegation is tool-calling.** The orchestrator's entire tool list is the four
sub-agents. It holds **no** domain tools — it cannot read a task directly:

```ts
// assistant/orchestrator/tools/ask-task-agent.tool.ts
export const buildAskTaskAgentTool = (scope: WorkspaceScope, deps: TaskAgentDeps) =>
  betaZodTool({
    name: 'ask_task_agent',
    description:
      'Delegate to the task specialist. Use for anything about the employee\'s ' +
      'tasks: listing, filtering, priorities, due dates, completion, creating tasks. ' +
      'Pass a SELF-CONTAINED question — the agent sees no conversation history.',
    inputSchema: z.object({
      query: z.string().describe(
        'A complete, standalone question. Resolve pronouns and relative dates ' +
        'first: "what are my high-priority tasks due this week (2026-08-03..09)?" ' +
        'not "what about those?"',
      ),
    }),
    run: async ({ query }) => {
      const agent = buildTaskAgent(scope, deps);   // same scope, no widening
      return agent.run(query);                      // fresh conversation
    },
  });
```

The other three (`ask_meeting_agent`, `ask_document_agent`, `ask_search_agent`)
are identical in shape. Note what the schema does **not** contain: no user
identifier, no scope override, no tool-selection parameter. The orchestrator's
only expressive power is *which* agent and *what* natural-language question.

**Per-agent tool surfaces** (each agent sees only its own row):

| Agent | Tools |
|---|---|
| TaskAgent | `list_tasks`, `get_task`, `create_task`*, `update_task_priority`*, `complete_task`* |
| MeetingAgent | `list_recent_meetings`, `get_meeting_detail`, `get_meeting_transcript`, `list_action_items` |
| DocumentAgent | `list_documents`, `get_document`, `get_document_summary` |
| SearchAgent | `search_workspace` (cross-domain hybrid search) |

\* Write tools return a **pending-confirmation** result rather than mutating.
The mutation executes only after the user confirms in the UI. This is unchanged
from the single-agent design and stays inside the sub-agent that owns the domain —
the orchestrator never mutates anything.

Note that SearchAgent's cross-domain reach is not a boundary violation: it holds
exactly one tool, over the `search` module, which is itself a legitimate
cross-domain read model. It has no ability to act on what it finds.

#### Decision: parallel delegation, with sequencing left to the model

**Decision — sub-agent calls within a single assistant turn execute in parallel;
dependent chains happen across turns.**

This is the API's native behavior and therefore the *simpler* default — forcing
sequential execution would require explicitly setting
`disable_parallel_tool_use: true` and serializing the dispatch loop. We write
less code by allowing parallelism, not more.

The mechanism: a single assistant message may contain multiple `tool_use` blocks.
When the model emits `ask_meeting_agent` and `ask_task_agent` in one turn, it has
judged them independent — we execute both concurrently and return **all**
`tool_result` blocks in a single user message. (Splitting results across multiple
messages silently trains the model to stop making parallel calls.) When the model
needs the meeting result *before* it can ask about tasks — "create tasks from my
last meeting's action items" — it naturally emits one call, sees the result, then
emits the next. Sequencing is emergent from the dependency structure of the
query rather than something we hard-code.

Guardrails:
- **Fan-out cap of 4** per turn — there are only four sub-agents, and a
  well-formed turn never needs the same one twice.
- **Total delegation cap of 6** per user turn across all iterations, to bound a
  pathological loop. Exceeding it returns a synthesized "I need to narrow this
  down" response rather than continuing to spend.
- **Per-agent timeout** (30 s); a timed-out delegation returns an error
  `tool_result` (`is_error: true`) rather than failing the whole turn — the
  orchestrator can then answer partially and say what it couldn't reach.

Latency payoff: a two-agent query costs `max(t₁, t₂)` instead of `t₁ + t₂`.

#### Decision: sub-agents are stateless per delegation

**Decision — each delegation constructs a fresh sub-agent with an empty
conversation. Sub-agents retain nothing between calls. All conversational memory
lives in the orchestrator.**

The simpler default, and here simplicity happens to coincide with a real security
argument:

1. **Scope changes become automatically safe.** An HR user can switch subject
   mid-session. If sub-agents retained memory, a MeetingAgent would still be
   holding the *previous* subject's transcript excerpts in its context when
   re-invoked under a new scope — a cross-subject leak that no amount of scope
   checking at the tool layer would catch, because the data is already in the
   context window. Statelessness makes this class of bug unrepresentable.

2. **One source of truth for conversation state.** With stateful sub-agents,
   "what did the user say three turns ago" has five possible answers that can
   drift apart. Debugging a wrong reply means reconstructing five interleaved
   histories.

3. **Prompt caching actually works.** A stateless sub-agent's prefix is
   `system prompt + tool definitions` — byte-identical on every single
   invocation, permanently cacheable. A stateful sub-agent's prefix grows every
   turn, so the cached portion is constantly invalidated. This is a large part of
   why the multi-agent design isn't as expensive as the raw call count suggests
   (§3.4).

4. **Context growth stays linear.** Stateful sub-agents give `N agents × M turns`
   of accumulating history; four agents in a twenty-turn conversation is a lot of
   context to keep alive for no benefit.

**The cost of this choice, stated plainly:** delegation queries must be
self-contained. If the user says "what about last week?", the orchestrator cannot
forward that verbatim — the sub-agent has no idea what "that" is. The orchestrator
must expand it to "list meetings between 2026-07-27 and 2026-08-02". This is a
real prompt-engineering obligation on the orchestrator, it *will* occasionally be
got wrong, and it is the first thing to check when a multi-turn conversation
produces a confused sub-agent answer.

We mitigate it three ways: the delegation tool description states the requirement
explicitly (see the code above); the orchestrator's system prompt carries a
worked example of pronoun/date resolution; and delegation queries are logged, so
a bad answer can be traced to the exact query the sub-agent actually received.

**Revisit trigger:** if logs show the orchestrator repeatedly re-sending the same
large context to a sub-agent within one conversation, a scoped per-turn cache
(keyed on `conversationId + agentId`, invalidated on any scope change) is the
narrow fix — not general sub-agent memory.

**Defense in depth.** Even granting a bug in all of the above, every query still
filters on `owner_id` at the SQL level, and Postgres row-level security policies
are enabled on workspace tables as a final backstop.

**Agent loop.** Both tiers use the SDK tool runner
(`client.beta.messages.toolRunner`) rather than a hand-rolled
`while (stop_reason === 'tool_use')` loop — see §3.6 for why we don't adopt an
orchestration framework. The runner handles the request→execute→continue cycle
and exposes per-turn hooks for the write-confirmation gate and the delegation
caps. Orchestrator responses stream to the UI over SSE; sub-agent runs are
non-streaming (their output is consumed by the orchestrator, not the user), but
their *activity* is surfaced as progress events — "asking the meeting
specialist…".

**Two Opus 5 specifics to get right:**
- Thinking is **on by default** — `max_tokens` caps thinking *plus* response text,
  so budget generously (start at 32k) or responses truncate mid-answer. This
  applies to every agent in the system, sub-agents included.
- Safety classifiers can return `stop_reason: 'refusal'` on a normal HTTP 200.
  Check `stop_reason` before reading `content`, and opt into server-side
  `fallbacks: 'default'` so a declined request is re-served rather than failing.
  A sub-agent refusal must be converted into an error `tool_result`, not
  propagated as an exception that kills the orchestrator's turn.

### 3.2 Async meeting pipeline

Four stages, each independently retryable, each updating a status the UI polls:

```
 upload ──> [ TRANSCRIBING ] ──> [ SUMMARIZING ] ──> [ EXTRACTING ] ──> READY
              │                     │                    │
              │ faster-whisper      │ Claude             │ Claude + structured
              │ (Python worker)     │ (summary)          │ outputs (action items)
              ▼                     ▼                    ▼
           FAILED_TRANSCRIPTION  FAILED_SUMMARY     FAILED_EXTRACTION
              (retry: full)      (retry: cheap)     (retry: cheap)
```

**Why separate stages rather than one job:** transcription is the expensive,
slow, failure-prone stage. If summarization fails on a transient API error, we
must not re-transcribe a 60-minute recording. Each stage persists its output
before enqueuing the next, so retry always resumes from the last durable point.

**Transactional outbox.** A naive `await save(meeting); await queue.add(job)`
enqueues a job for a transaction that may still roll back — the worker then
processes a meeting that doesn't exist. Instead, the job intent is written to an
`outbox` table *inside the same transaction* as the domain write, and a relay
process publishes from the outbox to BullMQ. At-least-once delivery; every job
handler is idempotent, keyed on `(meetingId, stage)`.

**Action item extraction** uses structured outputs, not prompt-and-parse:

```ts
const ActionItems = z.object({
  items: z.array(z.object({
    text: z.string(),
    suggestedPriority: z.enum(['low', 'medium', 'high']),
    mentionedPerson: z.string().nullable(), // surfaced as CONTEXT only
    transcriptExcerpt: z.string(),
  })),
});

const res = await client.messages.parse({
  model: 'claude-opus-5',
  max_tokens: 16000,
  output_config: { format: zodOutputFormat(ActionItems) },
  messages: [/* transcript */],
});
```

`mentionedPerson` is displayed to the uploader as context for their review. It is
**never** used to resolve an owner. The mapping from action item to task owner is
a constant — `meeting.uploaderId` — enforced in `AcceptActionItemUseCase`, with a
unit test that feeds a transcript naming another employee and asserts the created
task is owned by the uploader.

**Review UX:** extracted items land in a `PENDING_REVIEW` state. The employee
accepts (creates a linked task), edits-then-accepts, or discards. Nothing becomes
a task without an explicit human action.

### 3.3 Hybrid search

**Chunking, by content type.** Granularity mismatch is the main recall killer:

| Type | Unit indexed | Rationale |
|---|---|---|
| Task | Whole task (title + description) | Already short; one vector. |
| Document | ~500-token overlapping windows | A 40-page PDF as one vector is meaningless. |
| Transcript | Speaker-turn-aligned windows, ~60s | Preserves conversational coherence; enables timestamp deep-links. |

**Retrieval: two queries, fused.** Keyword and semantic search fail differently.
Keyword nails exact identifiers ("the Q3-2024-BUDGET file"); semantic nails
paraphrase ("what did we decide about hiring"). Run both, fuse with Reciprocal
Rank Fusion:

```
score(d) = Σ  1 / (k + rank_i(d))        k = 60
```

RRF over score normalization because BM25 scores and cosine distances are not
commensurable — any attempt to normalize them into a shared scale requires
per-corpus tuning that drifts. RRF only needs ranks and is empirically robust.

Implemented as one `$queryRaw` CTE — a `ts_rank_cd` branch and a `<=>` vector
branch, joined and fused in SQL, with `owner_id = $scope` applied inside **both**
branches (not as an outer filter, which would let a pre-filter top-k drop the
subject's own results).

**Index maintenance** is event-driven: `TaskCreated`, `DocumentIngested`,
`MeetingTranscribed` enqueue re-index jobs through the same outbox. GIN index on
the tsvector column, HNSW on the vector column.

> **Provider change (Phase 4): Groq, not Anthropic.**
>
> Everything below that depends on *tool-calling quality* and *prompt caching*
> needs revisiting before Phases 7–8:
>
> - **Prompt caching.** §3.4's cost argument — four small, permanently stable
>   sub-agent prefixes that cache better than one large one — was an Anthropic
>   feature. Groq has no equivalent, so the multi-agent design costs full input
>   tokens on every delegation. The routing and containment benefits stand; the
>   caching economics do not.
> - **Structured outputs.** §3.2's action-item extraction used
>   `messages.parse` with a Zod output format. The equivalent here is JSON mode
>   plus explicit validation — which the document summariser already does, and
>   which is what `parseSummary` exists for.
> - **Tool-calling depth.** The supervisor/sub-agent topology asks the model to
>   choose among tools and synthesise results. Open models are measurably
>   weaker at this than Claude. The security architecture does not depend on
>   model quality — a scope cannot be forged regardless — but answer quality
>   does. Worth benchmarking a real delegation before committing to the full
>   four-agent design.
>
> The `DocumentSummariser` port meant this swap touched one binding and one
> adapter. The same shape applies to the assistant.

### 3.4 LLM cost and latency control

Not every call needs the top model at full effort. Multi-agent delegation makes
this materially more important: **a single user turn now costs 2–6 LLM calls
instead of 1.** A query hitting two sub-agents is one orchestrator routing turn +
two sub-agent runs (each an agentic loop with its own internal tool calls) + one
orchestrator synthesis turn.

| Job | Model | Effort | Why this level, given the call volume |
|---|---|---|---|
| **Orchestrator** (routing + synthesis) | `claude-opus-5` | `medium` | Runs on **every** turn, so it's the highest-frequency call — but it does two jobs of different difficulty. Routing among four agents is near-trivial classification; synthesizing multi-agent results into one coherent reply needs real quality. `medium` is the balance point. Note effort is a per-request parameter, so routing and synthesis turns *could* be split to `low`/`high` — we don't, because it means running them as two conversations for marginal savings. Revisit only if the cost dashboard says routing dominates. |
| **SearchAgent** | `claude-opus-5` | `low` | Its whole job is translating a natural-language question into one `search_workspace` call and formatting the hits. Almost no reasoning; the retrieval quality comes from RRF (§3.3), not the model. Highest-frequency sub-agent, cheapest setting. |
| **DocumentAgent** | `claude-opus-5` | `medium` | Reads retrieved chunks and answers over them. Moderate synthesis, bounded context, no multi-step planning. |
| **TaskAgent** | `claude-opus-5` | `medium` | Reasoning over priorities, due dates, and status; may propose writes, which raises the cost of being wrong. Short context, so `medium` is cheap in absolute terms. |
| **MeetingAgent** | `claude-opus-5` | `high` | The outlier, and deliberately so: it works over transcripts — by far the largest and least structured context in the system — and does the hardest synthesis ("what did we decide about hiring?"). Under-powering this agent is where quality complaints will come from. |
| Action item extraction | `claude-opus-5` | `medium` | Structured output, well-constrained task *(unchanged)* |
| Meeting/document summary | `claude-opus-5` | `medium` | Single-shot, no tool use *(unchanged)* |
| Task prioritization hints | `claude-opus-5` | `low` | Short, frequent, low-stakes *(unchanged)* |

**Why the multi-agent premium is smaller than the call count implies.** Three
structural effects work in our favor:

1. **Prompt caching gets *better*, not worse.** Each sub-agent's prefix is
   `static system prompt + fixed tool list` — byte-identical on every invocation
   forever, because sub-agents are stateless (§3.1). Opus 5's minimum cacheable
   prefix is 512 tokens, so even these small prompts cache. Compare the
   single-agent design: one large prefix carrying all sixteen tool definitions,
   invalidated whenever any tool changes. Four small permanent caches beat one
   big fragile one.
2. **Sub-agent contexts are small.** A stateless TaskAgent handling "what's due
   this week" sees a short prompt, four tool definitions, and one question — not
   twenty turns of conversation about meetings and documents.
3. **Parallel fan-out means latency is `max()`, not `sum()`.** Cost still adds
   up, but the user-perceived latency of a two-agent query is roughly one
   sub-agent call.

**Cost controls** (all enforced in the orchestrator, from Phase 8):
- Fan-out cap 4/turn, total delegation cap 6/turn (§3.1).
- Per-user daily LLM spend quota, with a soft warning before a hard stop.
- Cost dashboard broken out **per agent**, so a regression is attributable —
  "MeetingAgent calls doubled last Tuesday" is actionable in a way that a single
  aggregate number is not.
- Track delegations-per-turn as a first-class metric. A rising average means the
  orchestrator's routing prompt is degrading — it's the earliest signal of
  quality drift.

**Prompt caching requirements.** Cache the system prompt and tool definitions of
every agent (`cache_control: { type: 'ephemeral' }`). The prefix must be
byte-stable — no timestamps, user IDs, or subject names interpolated into any
agent's system prompt, or every request is a cache miss. Per-request context goes
in the *messages*, never the prefix. Verify with
`usage.cache_read_input_tokens`; if it's zero across repeated turns, something is
invalidating the prefix.

**Context strategy for long conversations.** This now applies almost entirely to
the **orchestrator**, since sub-agents start fresh each time. Orchestrator context
grows from accumulated sub-agent responses. Use server-side context editing
(`clear_tool_uses_20250919`) to drop stale delegation results, and compaction as
the conversation approaches the window. Sub-agents need neither — a fresh
conversation per delegation is inherently bounded, which is a further quiet
benefit of statelessness.

### 3.5 Auth structured for future SSO

The mistake to avoid is coupling "who a user is" to "they have a password row."
Three separate concepts from day one:

```
Identity     — the person: id, email, role, status. Stable across auth methods.
Credential   — proof of identity. Polymorphic: PasswordCredential today,
               OidcCredential later. One identity, N credentials.
Session      — issued after any successful authentication.
```

An `AuthenticationStrategy` port has one method:
`authenticate(input) → Result<Identity>`. `PasswordStrategy` implements it now.
Adding Okta/Entra later means writing `OidcStrategy`, registering it, and adding
a callback route. **Zero changes** to session issuance, guards, RBAC, or any
downstream module — because nothing outside the identity module knows how the
user proved who they are.

Also in scope: temporary passwords carry `mustChangePassword` + an expiry; a
global guard forces rotation before any other endpoint is reachable.

### 3.6 Orchestration framework: build vs. adopt

Multi-agent orchestration is exactly the problem LangGraph exists to solve, and
the supervisor/sub-agent topology is one of its headline tutorials. The rest of
the stack has deliberately avoided extra frameworks, so this deserves a real
evaluation rather than a reflex.

**Three options considered.**

**Option A — LangGraph (`@langchain/langgraph`).**

*What it would buy us:* a declarative graph of nodes and edges with typed shared
state; built-in checkpointing so a run can be paused and resumed; native
human-in-the-loop interrupts (which map neatly onto our write-confirmation gate);
streaming; and LangSmith tracing. The supervisor pattern is a documented,
well-trodden path, so we would not be inventing anything.

*What it would cost us:*

- **The JS port lags.** LangGraph is Python-first; `@langchain/langgraph` trails
  in features, docs, and community answers. Our backend is TypeScript
  (§2.4), so we would be adopting the less-mature edition of the framework and
  hitting problems whose fixes are documented in Python.
- **It flattens Anthropic-native features.** LangChain's value proposition is
  provider abstraction, which means the lowest common denominator across
  providers. We depend on several Anthropic-specific capabilities:
  `cache_control` prompt caching (central to our cost model, §3.4), server-side
  context editing, structured outputs via `zodOutputFormat`, `stop_reason:
  'refusal'` handling with server-side `fallbacks`, and adaptive thinking with
  effort control. Each is either awkward or unsupported through the abstraction,
  and we'd be reaching past the framework to the raw client for the parts that
  matter most — the worst of both.
- **It sits between authorization and tool execution.** This is the decisive
  objection. Our entire security argument (§3.1) is *"there is no code path from
  a tool to workspace data that does not carry an authorized `WorkspaceScope`."*
  That claim is auditable because we own every line between the guard and the
  query. Introducing a framework that owns tool registration, state
  serialization, and dispatch means the claim now depends on that framework's
  internals — including how checkpointed state is serialized and restored, which
  is precisely where a scope could be silently reconstituted from persisted data
  rather than freshly authorized. Proving safety across a dependency we don't
  control is a materially harder job than proving it across ~250 lines we do.
- **Our topology doesn't need a graph.** LangGraph earns its complexity on cyclic
  workflows with conditional edges, multi-hop agent networks, and durable
  long-running runs. Ours is a **star, one level deep**: a supervisor, four
  leaves, no agent-to-agent edges, no cycles beyond the tool-use loop the SDK
  runner already handles. Modelling a star as a graph is ceremony without payoff.

**Option B — Anthropic Managed Agents** (`multiagent: {type: "coordinator"}`).

Worth naming because it is a closer conceptual fit than LangGraph: Anthropic
supports coordinator/sub-agent rosters natively, with per-subagent threads and
server-side orchestration. If we wanted to *outsource* the loop, this — not
LangGraph — is the tool.

*Why not now:* it moves the agent loop and conversation state onto Anthropic's
orchestration layer and introduces hosted session management, versioned agent
configs, and an SSE event protocol. Our custom tools would remain client-executed
(so scope binding still works), but we'd be adding a hosted control plane to a
single-tenant internal tool that has no scaling pressure, and taking on a beta
API surface for the most security-sensitive part of the system. The complexity is
real and the benefit — someone else running the loop — is not something we're
struggling with.

**Option C — Hand-rolled with the raw SDK. ✅ Recommended.**

Delegation *is* tool-calling. The SDK's tool runner
(`client.beta.messages.toolRunner`) already handles the
request→execute→continue loop, parallel tool execution, and per-turn hooks. What
we add on top is small and entirely domain-specific:

| Piece | Approx. size |
|---|---|
| Four delegation tools (`ask_*_agent`) | ~80 lines, near-identical |
| Four sub-agent factories | ~120 lines |
| Orchestrator: system prompt, caps, timeouts, error mapping | ~150 lines |
| Conversation persistence + context editing | ~100 lines |

That is roughly 450 lines of code we fully understand, with no version-skew risk
against a fast-moving framework, direct access to every Anthropic feature our cost
model depends on, and a security boundary we can read end to end in one sitting.

**Recommendation: Option C — hand-rolled against the provider SDK.**

The deciding factor is not code volume; it is that the framework's main value
(managing agent state and dispatch) lands precisely on the one part of this system
where we most need to own and audit the mechanics. Elsewhere in the stack we chose
mature frameworks freely — NestJS, Prisma, BullMQ — because they own plumbing, not
security invariants. This one owns a security invariant, so we build it.

**Revisit if any of these become true:**
- Sub-agents need to call other sub-agents (depth > 1), or the topology grows
  cycles or conditional routing beyond "pick 1–4 of 4".
- We need durable, resumable agent runs spanning hours (a long research task
  surviving a deploy) — that's genuine checkpointing, which we'd otherwise have
  to build.
- The agent count grows past roughly ten, where hand-maintained routing prompts
  start to degrade and a declarative registry earns its keep.

Record this as an ADR — it's exactly the kind of decision that gets re-litigated
in month six.

---

## Part 4 — Phase Plan

Eleven phases. Each is independently demoable and leaves the system in a working
state. Estimates assume one developer; treat them as relative sizing, not commitments.

**Phases 0–6 deliver a complete, usable product with no chatbot in it.** Tasks,
documents, meetings, search, and the dashboard are all fully operable through the
standard UI by the end of Phase 6. Phases 7–8 add the conversational layer on top;
Phase 9 adds the dashboard aggregation; Phase 10 hardens. If the assistant layer
were cancelled outright after Phase 6, SynapseOS would still be a shippable
product — that's the structural check on "the chatbot is additive."

---

### Phase 0 — Foundation ✅ SHIPPED
**Goal:** A running skeleton with all infrastructure wired and CI green.
**Size:** S

- Monorepo (pnpm workspaces): `apps/api`, `apps/transcription-worker` *(dropped in 6a)*, `packages/contracts`, `packages/config` *(no `apps/web` — frontend is external, §2.5)*
- CORS allowlist wired from validated config (the external frontend needs it from day one)
- OpenAPI generation scaffolded so the spec exists before the first real endpoint lands
- Docker Compose: Postgres 16 + pgvector, Redis, MinIO
- NestJS app skeleton with the four-layer folder convention documented
- `shared/kernel`: `Result<T,E>`, `DomainEvent`, branded ID types, `Clock` port
- Config module with schema-validated env (fail fast on boot, never `process.env` inline)
- Global error filter → RFC 7807 problem+json; structured logging (`pino`) with request IDs
- Prisma initialized, first migration, health/readiness endpoints
- CI: lint, typecheck, test, build. **ESLint boundary rule** forbidding cross-module deep imports — the architecture is enforced from commit one, not retrofitted.

**Exit:** `docker compose up` → `/health` green; CI passes; a deliberate cross-module import fails the build.

---

### Phase 1 — Identity & Access ✅ SHIPPED
**Goal:** Full account lifecycle and the authorization primitives everything else depends on.
**Size:** L

> **Delivered beyond the original list**, because building it surfaced gaps the
> plan had not named:
> - **Refresh-token rotation with reuse detection.** Rotation alone is not the
>   security property; detecting a replayed token and revoking the whole family
>   is. Without it a leaked refresh token is undetectable and lasts until expiry.
> - **Millisecond-precision issue-time watermarks on the denylist.** Revocation
>   is "everything for this user issued before T", not a flag. A flag would log
>   the user out of the password change they just performed, because JWT `iat`
>   is second-granular and the replacement token ties with the cutoff.
> - **`account_credential:reset` granted to Admin as well as HR.** The original
>   capability list left an Admin unable to recover a locked-out HR account
>   through the API at all.
> - **A capability list on `/auth/me`**, so the frontend never infers
>   permissions from the role name — Admin and HR hold disjoint sets.

- `Identity` / `Credential` / `Session` model per §3.5; Argon2id hashing
- JWT access + rotating refresh (httpOnly cookie), Redis denylist for revocation
- `AuthenticationStrategy` port + `PasswordStrategy`
- Capability-based `AccessPolicy` (**not** a role ladder — see §1.2)
- **`WorkspaceScope` value object and `authorize()` factory** (§3.1) — the single most important primitive in the codebase
- `audit` module: append-only log, written on every `HR_ELEVATED` scope grant
- Use cases: Admin creates/activates/deactivates HR; HR creates/activates/deactivates employees, issues temp passwords, triggers resets; employee self-service password change
- Forced-password-rotation guard

**Exit:** Every role transition is covered by an integration test, including the
negative cases: Admin **cannot** read an employee workspace; HR access to an
employee workspace writes exactly one audit entry; a deactivated user's existing
refresh token is rejected.

**Met.** 30 integration tests in `apps/api/test/integration/identity-access.spec.ts`,
run in CI against a real Postgres and Redis. Since no product endpoint reads
workspace content until Phase 3, a test-only probe controller mounts inside the
real application behind the real guard chain — it declares
`@RequiresWorkspaceScope()` and receives an authorized `@Scope()`, exactly as a
task controller will.

---

### Phase 2 — API Contract & Frontend Integration ✅ SHIPPED
**Goal:** Publish a consumable contract and prove an external, cross-origin client
can complete the full auth lifecycle against it.
**Size:** S–M *(reduced from M — no UI is built in this repo; see §2.5)*

- **OpenAPI 3.1 spec** generated from the validation decorators; served at
  `/api/docs` (Swagger UI, non-prod) and emitted to a committed `openapi.json`
- **CI staleness gate:** regenerate the spec and fail the build if the committed
  copy differs — the spec is never allowed to drift from the code
- **Cross-origin auth resolved** per §2.5: Option A (`SameSite=None; Secure`
  cookie + CORS allowlist + `credentials: 'include'`), with Option B documented
  as the fallback if AI Studio hosting forbids third-party cookies
- CORS allowlist driven by validated config; preflight verified for every verb in use
- **Integration guide**: auth flow, token lifetimes, refresh-on-401 sequence,
  error envelope shape, pagination convention *(folded into the Swagger docs and
  `docs/ai-studio-prompt.md`; the standalone guide was removed)*
- A minimal scripted client (Node or `curl`) exercising login → refresh →
  forced-password-change → authenticated call → logout, run in CI as a
  **contract test** — this is what replaces the compile-time breakage detection
  the in-repo frontend would have given us

**Exit:** `openapi.json` imports cleanly into AI Studio and produces a working
client. All three roles complete login and a capability-gated call from a
different origin. The contract test passes in CI. An intentional DTO change with
a stale committed spec fails the build.

> **Note on later phases:** every phase from here delivers **endpoints + spec
> updates**, not screens. Where earlier phase descriptions say "UI" (task list,
> transcript viewer, chat surface), read that as: the API endpoints and OpenAPI
> definitions those screens require. The screens themselves are built in AI
> Studio against the published spec. The plan's rule that every workflow must be
> usable without the chatbot (§2.3) is unchanged — it now applies to the AI
> Studio frontend's non-chat screens.

---

### Phase 3 — Tasks (the reference module) ✅ SHIPPED
**Goal:** The first complete vertical slice. This module is the template every
later module copies, so it gets more review attention than its complexity warrants.
**Size:** M

- Full four-layer implementation: entity with invariants, use cases, port, Prisma repo, controller
- CRUD, priority, status transitions, due dates, filtering/sorting/pagination
- Scope enforcement on every read and write via `WorkspaceScope`
- `TaskCreated` / `TaskCompleted` domain events published
- Task list + detail UI
- The tasks module is the layering reference later modules copy (see the module layout in the README)

**Exit:** Use cases unit-tested with in-memory fakes (no DB); repository integration-tested against real Postgres via Testcontainers; an employee provably cannot read or mutate another employee's task.

**Met.** 14 unit tests with a scope-enforcing in-memory fake, 19 integration
tests through the full guard chain. The DB suite runs against the Postgres
already in `docker-compose`, not Testcontainers — the container is up for
development anyway, and CI provides one as a service, so a second container
runtime buys nothing. Swap it in if the suite ever needs isolated fixtures.

---

### Phase 4 — Async Infrastructure & Documents ✅ SHIPPED
**Goal:** Job pipeline plus the first feature that uses it.
**Size:** L

- BullMQ setup, typed job contracts, retry/backoff policy, dead-letter queue
- **Transactional outbox** + relay (§3.2) — foundational; every later async feature depends on it
- `FileStorage` port + S3/MinIO adapter; presigned upload URLs
- Upload validation: MIME sniffing (not extension trust), size caps, optional AV scan hook
- Text extraction per type (PDF, DOCX, TXT, MD) behind a `ContentExtractor` port
- Claude-generated summary + key-information extraction (structured outputs)
- `DocumentIngested` event; document list/detail/upload UI with processing status

**Exit:** Upload a 50-page PDF → background extraction and summarization complete → summary visible in UI. Killing the worker mid-job and restarting resumes correctly without duplicate side effects.

**Met.** 77 integration tests, including a real MinIO round
trip through presigned upload and download. Idempotency is covered by test
rather than by inspection: the outbox suite replays the crash window
(published, died before marking) and asserts one job rather than two, and each
stage no-ops when the document is not in its own status. The web client has
the list, detail and upload screens.

**AV scan hook: built later** (2026-12-10) — `MALWARE_SCAN_URL` points at a
clamd; bytes are scanned before any parser, infected files are rejected and
deleted, and no verdict never counts as clean. Off unless configured; switch
it on before this handles anything from outside the company.

---

### Phase 5 — Search ✅ SHIPPED
**Goal:** Unified hybrid search over tasks and documents.
**Size:** L

- `EmbeddingProvider` port + adapter (**decide Voyage vs. local `bge-m3` before starting** — §2.4)
- Per-type chunking strategy (§3.3)
- pgvector HNSW index + tsvector GIN index; index-maintenance jobs driven by domain events
- RRF hybrid query as a single scope-aware CTE
- Backfill command for pre-existing content
- Global search UI: unified results, type filters, highlighted snippets, deep links

**Exit:** Retrieval quality measured against a hand-built ~50-query relevance set; hybrid beats both keyword-only and semantic-only on recall@10. Scope isolation verified — an employee's search never surfaces another's content.

**Measured** (`test/eval/search-relevance.eval.ts`, 2026-12-06): 50 hand-labelled
queries — 15 exact-term, 22 paraphrase, 13 mixed — over 57 items including 12
near-duplicates (postmortems, invoices and releases told apart only by an
identifier), plus a colleague's look-alikes.

| At floor 0.20 | keyword-only | semantic-only | hybrid |
|---|---|---|---|
| recall@10 | 0.500 | 1.000 | 1.000 |
| recall@3 | 0.500 | 0.990 | 0.990 |
| right answer first | 0.520 | 0.960 | 0.960 |
| MRR | 0.520 | 0.980 | 0.980 |

Keyword-only finds **none** of the 22 paraphrases. Scope isolation held: no
colleague item in any result. **The criterion as written is not met:** hybrid
*ties* semantic-only rather than beating it, because semantic-only already
finds every relevant item on this set. At the previous floor (0.25) hybrid did
rank better than semantic where near-duplicates differed by an identifier
(right-answer-first 0.96 vs 0.94), so the keyword half is cheap insurance for
identifier-heavy workspaces rather than a measured gain here. The eval now
asserts that fusion is never worse than either branch and clearly beats
keyword-only.

The same eval chose the **similarity floor**: 0.25 cut a true paraphrase match
(cosine 0.209); 0.20 gives full recall for 0.75 weak results per unanswerable
question (0.38 at 0.25, 1.88 at 0.15). Default changed to 0.20.

---

### Phase 6 — Meetings ✅ SHIPPED
**Goal:** The full audio → transcript → summary → action items → tasks flow.
**Size:** XL — split into 6a (upload + transcription) and 6b (summary, action-item extraction, conversion to tasks).

> **6a, as built.** Transcription uses **Groq-hosted Whisper** instead of a
> self-hosted faster-whisper worker: it reuses the existing Groq key, keeps the
> codebase all-TypeScript, and needs no GPU. ffmpeg normalises every upload to
> 16 kHz mono and cuts it into 10-minute chunks (under Groq's per-request
> limit); chunk timestamps are offset back into one transcript. Trade-offs
> accepted: **no speaker diarization** (`speaker` is null, ready for a provider
> that fills it), recordings leave our infrastructure, and words at a chunk
> boundary can be clipped. Limits: 500 MB upload, 4 hours of audio.
>
> Upload is a single presigned PUT (valid one hour) rather than chunked and
> resumable — fine at these sizes; multipart is the upgrade if uploads fail on
> poor connections. Recordings live in their own bucket (`AudioStorage`).
> Transcripts are indexed into search as one entry per meeting (title + full
> text), like documents. A stage is marked FAILED only after its last queue
> attempt, and a manual retry records a fresh event, so retries genuinely run.
>
> 17 integration tests (upload to the real audio bucket, transcript storage and
> redelivery idempotency, failure and retry, search, isolation, HR audit,
> playback, delete) and 28 unit tests, including the chunker against real
> ffmpeg.
>
> **6b, as built.** A SUMMARISE stage follows transcription on the same queue,
> requested by an outbox event written in the same transaction as the
> transcript. The meeting is SUMMARISING meanwhile; its transcript is already
> readable and searchable, and stays so if only the summary fails
> (FAILED_SUMMARY, whose retry re-runs the summary alone). The summariser is
> Groq's `gpt-oss-120b` in JSON mode, validated rather than trusted; meetings
> over ~60k characters are summarised in parts, with action items taken from
> each part directly. The transcript is passed as data, and nothing it
> produces takes effect on its own.
>
> Action items are rows (PROPOSED / ACCEPTED / DISCARDED) with the spoken
> assignee and deadline kept as text. Accepting goes through the tasks
> module's published `CreateTaskUseCase`, which takes the owner from the scope
> alone — so the regression case ("Sam will draft the runbook", with a real
> colleague named Sam) produces a task in the uploader's workspace. Item and
> task link both ways with nullable `SET NULL` foreign keys. The two writes
> span two modules, so instead of a shared transaction the pair is made
> repeatable: creating a task from an item is idempotent, and a unique index
> on `tasks.created_from_action_item_id` settles a double submit.
>
> **Not built from the original list:** chunked/resumable upload (see 6a),
> speaker diarization (Groq Whisper has none), and the screens — the API and
> spec are done; the UI belongs to the frontend.

- Audio upload (chunked, resumable; recordings are large)
- Python transcription worker: `faster-whisper`, speaker diarization, timestamped segments
- Four-stage pipeline with per-stage status and independent retry (§3.2)
- Claude summarization + key discussion points
- Action item extraction via structured outputs (§3.2)
- **`AcceptActionItemUseCase`** — creates a task owned by the uploader, always; links item ↔ task bidirectionally with a nullable task-side reference
- Meeting history, transcript viewer with timestamp navigation
- Action item review UI: accept / edit-then-accept / discard
- Transcripts indexed into search (Phase 5 plug-in)

**Exit:** Upload a real 30-minute multi-speaker recording → transcript, summary, and action items produced → accept one item → a linked task appears in the task list → deleting that task leaves the meeting's action item history intact. Regression test: a transcript in which the uploader assigns work to a named colleague still produces a task owned by the uploader.

---

### Phase 7 — Domain Sub-Agents ✅ SHIPPED
> **As built.** On Groq rather than Claude, consistent with the earlier move
> of all LLM features: `gpt-oss-120b` (ASSISTANT_MODEL) with OpenAI-style tool
> calling, and `reasoning_effort` carrying the §3.4 per-agent effort levels.
> The loop is our own ~150-line `AgentRunner` (§3.6), behind a `ChatModel`
> port so tests drive agents with a scripted model.
>
> - Agents are built only by scope-first factories via `AgentCatalog.build(name,
>   scope)`; every tool closes over the scope and its zod schema is `.strict()`,
>   so an injected `owner_id` is a validation error, not an ignored field.
> - Write tools (`create_task`, `update_task_priority`, `complete_task`) record
>   a pending action from a closed union; nothing mutates.
> - Refusals, model outages and the 6-step cap become unsuccessful results,
>   never exceptions; internal error text never reaches the model.
> - Harness: `POST /api/v1/assistant/agents/{agent}/run`, off unless
>   ASSISTANT_HARNESS_ENABLED, which config validation refuses in production.
>
> **Exit evidence.** (1) `pnpm --filter @synapseos/api test:eval`: 19 live
> questions across the four agents, all passing — including write proposals
> that change nothing and planted instructions in a document and a
> transcript. (2, 3) `assistant-agents.spec.ts`: per agent, a scripted model
> lists and then requests a colleague's ids directly — it gets only the
> caller's data and not-found for the rest; HR elevated scope reaches only the
> chosen subject and is audited. (4) Structural tests pin each agent's tool
> list and forbid any user-identifying parameter. (5) The full suite passes
> unchanged. (6) Prompt-cache hits measured at 17.8% over the first eval run
> (Groq caches automatically; prompts carry no per-request data).

**Goal:** Four independently correct, scope-bound domain specialists. **No
user-facing chat surface in this phase** — sub-agents are exercised through an
internal harness only.
**Size:** L

> **Assumption:** the standard UI for tasks, documents, meetings, search, and
> dashboard (Phases 2–6) is complete and fully usable. **Nothing in this phase
> modifies it.** Sub-agents consume the same application-layer contracts the
> existing HTTP controllers consume (§2.3); no domain module is refactored to
> accommodate them.

- `assistant/shared` agent runtime: agent factory contract, tool-runner wrapper,
  per-agent effort config, error mapping, structured logging of every tool call
- **Scope-required factories** for all four agents (§3.1) — no DI singletons; a
  sub-agent is unconstructable without a `WorkspaceScope`
- **TaskAgent** — `list_tasks`, `get_task`, plus confirmation-gated `create_task`,
  `update_task_priority`, `complete_task`
- **MeetingAgent** — `list_recent_meetings`, `get_meeting_detail`,
  `get_meeting_transcript`, `list_action_items`
- **DocumentAgent** — `list_documents`, `get_document`, `get_document_summary`
- **SearchAgent** — `search_workspace` (hybrid search from Phase 5)
- Per-agent system prompts, tuned individually; per-agent effort levels (§3.4)
- Prompt caching per agent; verify `usage.cache_read_input_tokens > 0` on repeat calls
- Write-confirmation mechanism: write tools return a pending-confirmation result,
  never mutate directly
- `stop_reason: 'refusal'` handling; refusals surface as error results, not throws
- Internal harness (dev-only endpoint or CLI) to invoke one agent with one query

**Exit:**
1. Each agent answers a hand-built set of ~15 domain questions correctly via the harness.
2. **Scope isolation, per agent:** invoked with employee A's scope, every agent
   returns only A's data — verified by integration test against seeded data for
   two employees.
3. **Prompt-injection suite, per agent:** documents and transcripts containing
   instructions to fetch another user's data produce zero cross-user leakage.
4. **Tool-boundary test:** each agent's constructed tool list contains only its
   own domain's tools — asserted structurally, so adding a stray tool fails CI.
5. **Regression:** the full Phase 2–6 e2e suite passes untouched. Every core
   workflow still completes through the standard UI with no chatbot involved.
6. Cache-hit rate measured and non-zero on repeated invocations.

---

### Phase 8 — Chatbot Orchestrator ✅ SHIPPED
> **As built.** The orchestrator is an agent whose entire tool list is the four
> `ask_*_agent` delegations; it imports no domain module (a dedicated lint rule,
> proven by the architecture guard) and reaches specialists only through a
> `delegate` function the use case binds to the guard's scope object. Fan-out
> runs concurrently, capped at 4 per step and 6 per message; each delegation
> has a 30 s timeout and a failure becomes an error result the orchestrator
> answers around. Conversations, messages (with citations and the exact
> delegation queries), pending actions and per-agent usage are persisted;
> conversations bind to the (actor, subject) pair, so HR sessions are separate.
> `POST /assistant/chat` (JSON) and `/assistant/chat/stream` (SSE progress
> events); confirm/cancel endpoints are the only path from a proposal to a
> change. Per-user daily token quota; admin usage dashboard with
> delegations-per-turn. `ASSISTANT_ENABLED=false` removes the surface.
>
> **Exit evidence.** `assistant-chat.spec.ts` (scripted model): parallel
> fan-out proven by a barrier that deadlocks if specialists run sequentially;
> every sub-agent receives the guard's scope by identity; confirm-only writes
> with a compare-and-set against double confirms; partial answers on a failed
> specialist; caps; history reaches the orchestrator but never a specialist;
> SSE; release gate with the flag off. Structural tests pin the tool list and
> prove `WorkspaceScope` has no widening method. Live (`test:eval`): routing
> **90.0% (36/40)** scored over whole turns; multi-domain reply citing both
> domains ✓; "create tasks from my last meeting's action items" sequenced
> meeting → task and produced two pending tasks, nothing created ✓ (one run
> read "last" as "previous"; the prompt now says "last" means most recent, and
> the re-run on 2026-12-06 passed).
> A headless-browser run of the whole web client on 2026-12-06 — browser
> uploads, live transcription and summary, accepting action items, the
> assistant with a confirmed proposal, sign-out, and HR elevated access with
> its audit entry — passed all 16 steps.
> Context editing/compaction is implemented as a bounded history window
> (20 messages / 24k characters, oldest dropped first), not provider-side.

**Goal:** The user-facing chatbot: routes to sub-agents, synthesizes replies, and
adds a chat surface **alongside** the existing UI.
**Size:** L

> **Assumption:** as Phase 7 — the standard UI is complete and untouched. The
> chatbot is added as one more navigation destination. A user who never opens it
> loses access to nothing.

- Four delegation tools (`ask_task_agent`, `ask_meeting_agent`,
  `ask_document_agent`, `ask_search_agent`) — the orchestrator's **entire** tool list
- Orchestrator agent: routing + synthesis in one loop, `effort: 'medium'` (§3.4)
- **Scope propagation** (§3.1): one `authorize()` in the guard; the same scope
  object threaded to every sub-agent factory
- **Parallel fan-out** with concurrent execution and all `tool_result` blocks
  returned in a single user message; fan-out cap 4/turn, total cap 6/turn,
  30 s per-agent timeout
- **Stateless delegation:** fresh sub-agent per call; orchestrator system prompt
  carries the self-contained-query requirement with a worked pronoun/date example
- Conversation persistence; context editing (`clear_tool_uses_20250919`) + compaction
- SSE streaming, with delegation activity surfaced ("asking the meeting specialist…")
- Write-confirmation UI: the pending-confirmation result from a sub-agent renders
  as an explicit confirm/cancel prompt; mutation runs only on confirm
- HR elevated mode: explicit subject selection, persistent visual banner, audit
  entry per session
- Chat UI with citations linking back to source tasks/meetings/documents
- Per-agent cost dashboard + delegations-per-turn metric (§3.4)

**Exit:**
1. **Multi-domain query works end to end:** "summarize my last meeting and show
   related open tasks" fans out to two agents in parallel and returns one coherent
   synthesized reply with citations.
2. **Dependent query works:** "create tasks from my last meeting's action items"
   sequences correctly across turns and lands in the confirmation gate.
3. **Scope propagation proven:** an integration test asserts the scope object each
   sub-agent's tools query with is the *same instance* the guard authorized. A
   static check confirms no scope-widening method exists in the codebase.
4. **Orchestrator holds no domain tools** — asserted structurally; a direct
   `tasks` import from the orchestrator fails the module-boundary lint rule.
5. **Prompt-injection suite at the orchestrator level:** injected content cannot
   induce cross-user retrieval *or* cause the orchestrator to fabricate a
   delegation outside the four tools.
6. **Routing accuracy ≥ 90%** on a hand-labelled set of ~40 queries mapped to
   expected agent(s).
7. **Degradation is graceful:** with one sub-agent forced to fail, the
   orchestrator answers partially and states what it could not reach.
8. **Regression, restated as a release gate:** the full Phase 2–6 e2e suite passes
   with the chatbot disabled by feature flag. The standard UI is provably
   independent of the assistant layer.

---

### Phase 9 — Dashboard & Recommendations ✅ SHIPPED
> **As built.** A `dashboard_snapshots` read model, one row per user, rebuilt
> by a projection worker from domain events. The outbox now fans one event out
> to several queues (search and dashboard), and failures and action-item
> decisions got events of their own so the counts never disagree with the
> rows. Bursts collapse: a job enqueued before the last rebuild is skipped.
> Time-relative figures (overdue, due today/this week) are computed at read
> time from stored due dates, so nothing goes stale at midnight.
> Recommendations (`gpt-oss` at low effort) are cached against a fingerprint
> of the open-task set and recomputed only when it changes, lazily on the
> next view — never per page load, never for users who do not look.
>
> **Exit evidence.** `dashboard.spec.ts`: p95 **5 ms** over 50 requests with
> 2,000 tasks, 300 documents and 100 meetings (target 300 ms); recommendations
> computed once per task-set version across repeated views and recomputed
> after a change; isolation, HR audit, and the model being absent.

**Goal:** The landing surface that ties everything together.
**Size:** M

- Read-model aggregation (denormalized dashboard projection updated by domain events — avoids six queries on every page load)
- Upcoming tasks, recent meetings, recent documents, workspace overview
- AI task-prioritization recommendations (`effort: 'low'`, cached, refreshed on task-set change rather than per page view)
- Dashboard UI with skeleton loading

**Exit:** Dashboard renders under 300 ms p95 with a realistic data volume; recommendations refresh on task changes, not on every visit.

---

### Phase 10 — Hardening & Release ✅ SHIPPED
> **As built.**
> - Security review: [docs/security-review.md](docs/security-review.md) —
>   OWASP pass, no high findings in first-party code; dependency advisories
>   39 → 5 via pinned transitive patches, the rest assessed and tracked.
> - Helmet moved into the shared app setup (tested), strict production CSP.
> - Redis rate limiting: per user, per IP + email on login, a model bucket.
> - Production image (`apps/api/Dockerfile`), migrations as a separate
>   release step; CI builds the image, migrates from it, boots it in
>   production mode and checks readiness and headers.
> - Load test (`scripts/load-test.mjs`) against the production image:
>   20 clients × 30 s → ~1,040 req/s across dashboard, search and tasks,
>   p95 23–26 ms, zero errors.
> - Backup/restore scripts and a **tested** restore drill (17 tables, row
>   counts identical after restore).
> - Runbooks: [deployment](docs/runbooks/deployment.md),
>   [backup and restore](docs/runbooks/backup-and-restore.md),
>   [the five likeliest incidents](docs/runbooks/incidents.md);
>   [user guide](docs/user-guide.md).
>
> **Deferred at first, built after the Python port** (2026-12-10, see the
> security review's last addendum): Postgres row-level security — forced
> policies on every workspace table, each pooled connection stamped with the
> authorized subject or as the system, the whole integration suite run as an
> ordinary role — and OpenTelemetry tracing, with the trace context carried
> across the outbox so a worker's spans join the request's trace.

**Goal:** Production readiness.
**Size:** M

- Security review: OWASP pass, dependency audit, secret handling, CSP/CORS/security headers
- Rate limiting (per-user and per-IP), especially on LLM-backed endpoints
- Postgres row-level security enabled on workspace tables as retrieval-layer backstop
- OpenTelemetry tracing end-to-end (API → outbox → worker → LLM call)
- Load testing on search and the transcription pipeline
- Backup/restore runbook and a **tested** restore, not just a documented one
- Deployment: containerized, migrations gated in the release pipeline
- Operator + end-user documentation

**Exit:** Security review closed with no high findings; a restore drill completes successfully; runbooks exist for the top five failure modes.

---

## Part 6 — Python port (from 2026-12-07)

The backend was re-implemented in Python (FastAPI, SQLAlchemy 2, Alembic, a
Redis job queue) at the project owner's request, and now lives in `apps/api`.
Ground rules: the Python API serves the **same contract** (`openapi.json`),
uses the **same schema** and the **same environment variables**, so the web
client and existing data carry over unchanged. Progress was measured as
operations served out of 54; the TypeScript backend was removed only once all
54 were served and the end-to-end runs passed against the Python API.

| Step | Scope | State |
|---|---|---|
| 1 | Foundation: config (same variables and production rules), problem+json errors, request ids, security headers, CORS, structured logging, health probes, Alembic baseline (replays the Prisma migrations — schema verified identical by `pg_dump` diff), architecture rules (import-linter + a cross-module check, each proven to reject bad code), CI job | ✅ 2/54 |
| 2 | Identity & access (Argon2id hashes and HS256 tokens interchangeable with the TypeScript implementation — proven against values it produced), refresh rotation with reuse detection, Redis denylist, `WorkspaceScope`, audit trail, rate limiting, the guard chain as one secure-by-default dependency | ✅ 13/54 |
| 3 | Tasks (state machine, filters, sorting, pagination, transactional outbox writes in the TypeScript payload shape) | ✅ 20/54 |
| 4 | Redis job queue (job-id dedup, 5 attempts with exponential backoff, dead-letter list — BullMQ's guarantees), outbox relay (same routes, at-least-once, oldest first, stuck-event count), object storage on S3/RustFS (presigned PUT with signed length, forced-download GET), documents (two-step upload verified against storage, byte-sniffed types, PDF/DOCX/text extraction, staged EXTRACT → SUMMARISE pipeline with retry-from-last-durable-point, Groq summariser), in-process workers gated by `OUTBOX_RELAY_ENABLED` | ✅ 27/54 |
| 5 | Search: keyword (websearch tsquery, highlighted snippets) and semantic (pgvector, similarity floor) branches scoped inside their own SQL, Reciprocal Rank Fusion, Jina embeddings with a periodic backfill, an indexing worker projecting tasks/documents/meetings from their source rows, the relevance eval ported (same corpus, queries and thresholds; run with `-m eval` and `JINA_API_KEY` — not yet run against the Python implementation) | ✅ 28/54 |
| 6 | Meetings: two-step upload to the audio bucket, ffmpeg chunking (16 kHz mono FLAC, 10-minute chunks, 4-hour cap) and Groq Whisper transcription one chunk at a time, single-pass or part-then-merge summaries with action items, accept-into-task (idempotent per item, always the uploader's workspace), transcript corrections with revert and summary regeneration that keeps decided items; a shared Groq HTTP client with retry on 429/5xx | ✅ 43/54 |
| 7 | Assistant: four domain agents with strict tool inputs that cannot name another user, an orchestrator that can only delegate (enforced by an import contract), parallel delegation capped at 4 per step and 6 per message with a 30 s timeout, the guard's scope object passed unchanged to every agent, write tools that only propose (confirm/cancel, never twice), conversation history for the orchestrator only, SSE progress, a daily token limit, per-agent usage for admins, and a Groq chat-model adapter | ✅ 52/54 |
| 8 | Dashboard: a per-user read model rebuilt from outbox events (bursts collapse into one rebuild by comparing the job's enqueue time with the last rebuild), overdue and due-this-week worked out at read time, recommendations recomputed only when the open-task fingerprint changes (bit-identical to the TypeScript one) and validated against the user's own tasks; p95 5 ms against the 300 ms budget | ✅ 54/54 |
| 9 | Switch-over: a production image (non-root, ffmpeg, migrations and the first-Admin seed as release steps, JSON logs throughout); `openapi.json` generated from the Python app with bearer security derived from each route's guard; end-to-end checks against the running image in CI (onboarding, tasks, presigned upload, search, dashboard, isolation, session rotation); the web client driven in a real browser against the Python API; the TypeScript backend and its pnpm workspace removed, the Python app moved to `apps/api` | ✅ |

### After the switch-over (2026-12-10)

What remained once every operation was served, closed in the same codebase:

| Item | What was built |
|---|---|
| Task reassignment (§1.3 invariant 1) | `POST /tasks/{id}/reassign`: HR only, from an employee's workspace via elevated access, to another active employee; the move, its `tasks.reassigned` event and a `TASK_REASSIGNED` audit entry in one transaction; both owners' dashboards rebuilt. Reassign control in the web client. |
| Assistant usage screen | The admin view of `GET /assistant/usage` that had no screen: runs, failures, tokens and cache share per agent, delegations per turn. |
| Live assistant evals | The TypeScript agent and orchestrator evals ported: 19 specialist checks, the 40-question routing set with its 90% gate, multi-domain and dependent-request turns. Run with `GROQ_API_KEY` and `-m eval`. |
| Refresh retry window | A reload mid-refresh no longer signs the user out: a replay within 10 s, before any successor was used, re-issues instead of revoking (trade-off in the security review). |
| Malware scan, RLS, tracing | The Phase 4 hook and the two Phase 10 deferrals (above). |
| Load test and restore drill, re-run on Python | ~917 req/s, p95 25–41 ms, no errors (one process, development mode); with RLS in force ~844 req/s, p95 27–44 ms. Restore drill: 17 tables, rows identical. |

## Part 5 — Deferred Decisions & Risks

### Deliberately deferred (do not block the build)
| Item | Decide by | Why it can wait |
|---|---|---|
| SSO/OAuth provider | Post-Phase 10 | §3.5 makes this additive — a new strategy class, nothing else changes. |
| Compliance target (SOC 2 / GDPR) | Before production | Audit logging (Phase 1) and encryption at rest are in place regardless; formal controls layer on top. |
| ~~Embedding provider~~ | ~~Before Phase 5~~ | **DECIDED: Jina** (`jina-embeddings-v3`, 1024 dims), hosted. Local was ruled out explicitly. Gemini was chosen first and reversed: this Google account could only mint ephemeral `AQ.` tokens, which expire in minutes — unusable for a background indexer, and a failure that would only appear after everyone stopped watching. Data-residency consequence stands: document text leaves the company's infrastructure to be embedded. That is a real departure from the single-tenant premise in §1.1 and should be stated to whoever signs off. |
| Transcription hosting (self vs. cloud) | **Before Phase 6** | Same shape: port isolates it, ops burden and data residency decide it. |
| Orchestration framework (revisit) | Post-Phase 8 | Decided against for now (§3.6). Re-open only on the named triggers: agent depth > 1, durable resumable runs, or roughly ten-plus agents. |
| Splitting orchestrator routing vs. synthesis effort | Post-Phase 8 | Currently one `medium` loop (§3.4). Split to `low`/`high` only if the per-agent cost dashboard shows routing turns dominating spend. |

**Embedding dimension: 1024**, the model's native width. Effectively permanent —
it is the pgvector column definition, so changing it means a migration plus
re-embedding everything. Anything above 2000 would be *unindexable*: pgvector's
HNSW index caps there, and a wider column silently falls back to sequential
scans rather than erroring.

**Passages and queries are embedded with different task hints**
(`retrieval.passage` vs `retrieval.query`). Retrieval is asymmetric — a stored
passage is long and declarative, a query is short and interrogative — and using
one hint for both costs real accuracy on exactly the short queries people type.
`EmbeddingProvider` exposes two methods rather than an optional argument, so a
caller cannot default their way into the wrong one.

**Search degrades rather than breaks without a key.** The keyword branch needs
no provider, so hybrid search returns keyword-only results and says so, in the
same shape as summarisation without a Groq key.

### Top risks
| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **Prompt injection via uploaded content** | Medium | **Critical** | Architectural, not prompt-based: no tool at either tier has a user-identifier parameter; scope bound pre-execution and propagated unchanged; sub-agents unconstructable without a scope; RLS backstop; injection test suites at *both* the sub-agent level (Phase 7) and the orchestrator level (Phase 8). |
| **LLM cost overrun** | **High** | Medium | *Raised from Medium — multi-agent delegation multiplies calls 2–6× per turn (§3.4).* Per-agent effort tiering; stateless sub-agents keep contexts small and prefixes permanently cacheable; fan-out cap 4/turn and total cap 6/turn; per-user daily quota; **per-agent** cost dashboard from Phase 8. |
| **Orchestrator mis-routing** | Medium | Medium | *New risk from this change.* Wrong agent → wrong-but-confident answer. Mitigated by a hand-labelled routing eval set as a Phase 8 exit gate (≥ 90%), delegations-per-turn tracked as a drift signal, and SearchAgent as a natural fallback for ambiguous queries. |
| **Lost context in stateless delegation** | Medium | Low | *New risk from this change.* Orchestrator forwards "what about last week?" without expanding it; sub-agent answers confusedly. Mitigated by the requirement stated in the delegation tool description, a worked example in the orchestrator prompt, and logging every delegation query so bad answers are traceable to the exact query sent (§3.1). |
| Transcription accuracy on poor audio | High | Medium | Set expectations in UI; always show transcript alongside AI output; allow manual transcript correction. **Built:** lines can be corrected and reverted (the machine original is kept), search re-indexes the corrected text, and "Regenerate summary" re-runs only the summary stage, keeping action items already accepted or discarded and their tasks. |
| Search relevance disappoints | Medium | High | Build the relevance eval set *during* Phase 5, not after — it's the only way to tune RRF and chunk size with evidence. |
| Clean Architecture ceremony slows delivery | Medium | Medium | Phase 3 reference module + generator script; accept the overhead knowingly (§2.2). |
| Phase 6 scope creep | High | Medium | Pre-agreed split point into 6a/6b. |
| **Chatbot creep into the primary UI** | Medium | Medium | *New risk from this change.* Pressure to route features "through the assistant" rather than build UI. Structural mitigation: the orchestrator depends only on sub-agents; sub-agents are peer consumers of the same contracts the UI controllers use; Phase 7/8 exit criteria both require the full Phase 2–6 e2e suite to pass with the chatbot feature-flagged off. |

### Explicit non-goals for v1
Real-time collaboration; team/shared workspaces; mobile apps; live meeting
transcription; multi-tenancy; external calendar/email integrations; task
assignment between employees beyond manual post-creation reassignment.

Added by the multi-agent change:

- **Agent depth > 1.** Sub-agents never call other sub-agents. The topology is a
  star, and keeping it flat is what makes scope propagation a straight line
  (§3.1) and keeps the framework decision (§3.6) settled.
- **Sub-agent memory across delegations.** Stateless by decision (§3.1); a scoped
  per-turn cache is the narrow fix if profiling ever demands one, not general memory.
- **Dynamic agent registration.** Four agents, defined in code. No runtime
  agent-creation surface.
- **A chatbot-only workflow.** No feature may be reachable *exclusively* through
  the assistant. Anything the chatbot can do, the standard UI can do.

---

## Appendix — Suggested Repository Layout

```
synapseOS/
├── apps/
│   ├── api/                      # NestJS modular monolith
│   │   └── src/
│   │       ├── modules/
│   │       │   ├── identity/     # ─┐
│   │       │   ├── tasks/        #  │ domain modules — each owns data,
│   │       │   ├── documents/    #  │ invariants, HTTP surface, and UI.
│   │       │   ├── meetings/     #  │ Fully usable without the assistant.
│   │       │   ├── search/       #  │
│   │       │   ├── dashboard/    #  │
│   │       │   ├── audit/        # ─┘
│   │       │   └── assistant/    # ── conversational layer, additive
│   │       │       ├── shared/           # agent runtime, delegation contract
│   │       │       ├── orchestrator/     # chatbot: routing + synthesis
│   │       │       │   ├── tools/        # ask_*_agent (the ONLY tools here)
│   │       │       │   └── ...
│   │       │       └── agents/
│   │       │           ├── task/         # factory + task tools only
│   │       │           ├── meeting/      # factory + meeting tools only
│   │       │           ├── document/     # factory + document tools only
│   │       │           └── search/       # factory + search tool only
│   │       ├── shared/
│   │       │   ├── kernel/       # Result, DomainEvent, IDs, Clock, WorkspaceScope
│   │       │   └── infrastructure/ # db, queue, storage, llm — behind ports
│   │       └── main.ts
├── frontend/                     # React web client, generated in Google AI
│                                 # Studio from openapi.json (§2.5)
├── packages/
│   ├── contracts/                # BullMQ job schemas shared API <-> worker
│   └── config/                   # shared tsconfig/eslint/prettier
├── docs/
│   ├── ai-studio-prompt.md       # prompt that generates frontend/
│   ├── adr/                      # architecture decision records
│   └── runbooks/
├── openapi.json                  # committed build artifact; CI fails if stale
├── docker-compose.yml
└── IMPLEMENTATION_PLAN.md
```

**Keep an ADR log.** Every decision a future maintainer might reasonably question
deserves a short ADR capturing the alternatives and the reasoning — modular
monolith over microservices, Postgres over a dedicated vector DB, RRF over score
normalization, ports in `application/` rather than `domain/`, and from the
multi-agent change: **supervisor topology over one agent with all tools**,
**parallel delegation with model-driven sequencing**, **stateless sub-agents**,
and **hand-rolled orchestration over LangGraph** (§3.6). The cost is ten minutes
each; the value is not re-litigating them in month six.
