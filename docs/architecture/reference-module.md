# The reference module

`apps/api/src/modules/tasks` is the template every feature module copies.
Documents, meetings, search and the dashboard all follow this shape. Read the
code alongside this page; the point of writing tasks first was to have a
worked example rather than a description.

Nothing here is unique to tasks. Where a rule exists for a reason, the reason
is given — a convention nobody can justify is one people route around.

---

## 1. The four layers

```
modules/tasks/
  domain/            entities, value objects, domain events, invariants
  application/       use cases + PORTS (interfaces the module needs)
  infrastructure/    adapters that implement those ports (Prisma, HTTP clients)
  interface/         controllers, DTOs, presenters
  tasks.module.ts    DI wiring, and the module's published contract
```

Dependencies point **inward only**:

```
interface ──────┐
                ├──> application ──> domain ──> shared/kernel
infrastructure ─┘
```

`domain/` may import nothing but `shared/kernel`. That is what keeps entities
free of Prisma types, HTTP status codes, and any other module.

This is **enforced by lint**, not by good intentions — see
`apps/api/eslint.config.mjs`, and the fixture in `test/architecture/` that
proves the rules still reject violations. A deliberate cross-layer import fails
CI.

### Where each kind of code goes

| You are writing | It belongs in | Because |
|---|---|---|
| "a task cannot have a blank title" | `domain/` | it is true regardless of who asks or how it is stored |
| "which status transitions are legal" | `domain/` | it is a property of the concept, not of a request |
| "load it, change it, save it" | `application/` | sequencing is a use case, not a rule |
| "the SQL for that" | `infrastructure/` | one adapter, swappable |
| "what JSON goes over the wire" | `interface/` | the transport is not the model |

---

## 2. Ports live in `application/`, not `domain/`

`TaskRepository` is declared in `application/ports/`, because a port describes
what the **use cases** need. The domain does not need to be persisted to be
correct.

Ports are **abstract classes**, not interfaces:

```ts
export abstract class TaskRepository { … }
```

TypeScript interfaces vanish at runtime, so they cannot be DI tokens. An
abstract class is both the type and the token, which avoids a parallel set of
`Symbol` constants that can drift from the interfaces they name.

---

## 3. Scope is the first parameter of every repository method

This is the rule with real teeth (§3.1).

```ts
abstract findById(scope: WorkspaceScope, id: TaskId): Promise<Task | null>;
abstract search(scope: WorkspaceScope, query: TaskQuery): Promise<TaskPage>;
abstract save(scope: WorkspaceScope, task: Task): Promise<void>;
```

Three properties follow, and each one matters:

1. **A scope cannot be forged.** Its constructor is private and
   `WorkspaceScope.authorize()` is the only path to one. Holding a scope is
   proof the permission check ran — and, for HR elevated access, that the audit
   entry was written *before* any row was read.

2. **The owner is read off the scope, never passed alongside it.** There is no
   argument a caller can get wrong. `findById(scope, taskId)` has no way to
   express "someone else's task".

3. **The predicate is in the query, not a check afterwards.** The repository
   uses `findFirst({ where: { id, ownerId } })`, never fetch-then-compare.
   Fetch-then-check works right up until someone forgets the check.

Do **not** add a repository method that takes a `UserId` instead of a scope.
That single change would undo all of the above, and nothing would fail loudly.

This is also what makes the Phase 7–8 AI layer safe by construction: an agent
tool closes over an already-authorized scope, so a prompt-injected "fetch
Priya's tasks" has no parameter to express itself through.

### At the HTTP edge

```ts
@RequiresWorkspaceScope()          // class level: every route, no opt-in to forget
@Controller({ path: 'tasks', version: '1' })
export class TasksController {
  async list(@Scope() scope: WorkspaceScope, …) { … }
}
```

`authorize()` is called **exactly once per request**, in the guard. Controllers
and use cases receive the result. If a use case ever calls `authorize()`
itself, there are now two places the rule lives, and eventually two places it
can be wrong.

A controller whose routes are all scoped uses a class-level decorator: opting
handlers in one at a time means one forgotten decorator is one unguarded
endpoint.

Any scoped endpoint that binds a `@Query()` DTO must extend
`WorkspaceScopedQueryDto`. The validation pipe runs `forbidNonWhitelisted`, so
an endpoint that does not declare `subjectUserId` rejects every elevated-access
request with a 400 — a bug that looks like a permissions problem.

---

## 4. Entities own their invariants

```ts
transitionTo(status: TaskStatus, now: Date): Result<void, ConflictError>
```

Not a `status` setter. The entity owns the state machine, derives `completedAt`
from the transition, and records `TaskCompleted`. A task marked DONE with no
completion time — or a reopened one still carrying it — is unrepresentable
rather than merely discouraged.

Other rules the entity carries:

- **`ownerId` is `readonly` with no setter.** Reassignment will be an explicit
  named operation with its own authorization, never a field on an update DTO.
  A generic "update owner" path is how workspace data quietly changes hands.
- **Construction goes through `create()`**, which returns
  `Result<Task, ValidationError>`. The private constructor means an invalid
  entity cannot exist.
- **`fromSnapshot()` re-checks nothing.** The invariants held when the row was
  written; re-validating on read turns a bad row into an outage instead of a
  bad row.

---

## 5. Errors are values, not exceptions

Use cases return `Result<T, DomainError>`. Expected failures — not found,
forbidden, conflicting — are in the type signature, so the caller cannot forget
them. Exceptions stay for genuinely exceptional conditions.

Controllers unwrap at the edge:

```ts
if (result.isErr()) throw result.unwrapErr();
```

`ProblemDetailsFilter` maps `DomainError.kind` to a status and emits RFC 7807.
No use case ever imports an HTTP status code.

**Every error carries a stable `code`** (`tasks.invalid_transition`). Clients
branch on `code`, not on the status — that is the part of the envelope we
promise not to change.

**Cross-subject reads return `NOT_FOUND`, never `FORBIDDEN`.** A 403 confirms
the record exists, which turns any authenticated session into a way to probe
for ids.

---

## 6. Domain events go through the outbox

Entities collect events; they never publish. `save()` drains them and writes
them to `outbox_events` **in the same transaction as the row**:

```ts
await this.prisma.$transaction(async (tx) => {
  await tx.task.upsert({ … });
  await tx.outboxEvent.createMany({ data: events.map(…) });
});
```

Publishing to a queue directly from the repository would mean a rolled-back
transaction could still leave a job enqueued, and the worker would then process
a row that does not exist. Phase 4 adds the relay that drains this table.

Events carry the **injected clock's** time, not `new Date()`. An event stamped
with wall clock while the aggregate used a fixed clock is untestable, and
orders wrongly against the row it describes.

---

## 7. Testing

Two suites, two jobs.

**Unit** (`src/modules/tasks/application/*.spec.ts`) — no database, runs on
every save.

The in-memory `TaskRepository` fake **enforces the scope predicate** exactly as
the Prisma one does. A fake that ignored the scope would make every isolation
test pass while the real repository leaked; it exists to catch that, not to
make tests convenient.

Scopes in tests come from the real `WorkspaceScope.authorize()`, never
hand-constructed. A test that fabricates a scope proves nothing about the path
production takes.

**Integration** (`test/integration/*.spec.ts`) — real Postgres, real Redis,
real guards, through HTTP.

This is the only place that proves the scope becomes an actual `WHERE` clause.
Every module must include the negative cases: another user's record is
invisible to every read *and* every write path, and the row is verifiably
unchanged afterwards.

---

## 8. Module wiring

`tasks.module.ts` binds ports to adapters and nothing else:

```ts
providers: [{ provide: TaskRepository, useClass: PrismaTaskRepository }, …],
exports: [CreateTaskUseCase, ListTasksUseCase, SummariseTasksUseCase],
```

`exports` is the module's **published contract** — the only surface another
module may depend on (§2.3). Cross-module access goes through the root barrel
or through domain events; a deep import fails lint.

Export use cases, never repositories. A repository is an internal detail, and
handing one out lets another module bypass whatever the use case enforces.

---

## Checklist for a new module

- [ ] Four layers, dependencies pointing inward
- [ ] Ports in `application/`, as abstract classes
- [ ] `WorkspaceScope` first on every repository method touching workspace data
- [ ] Scope predicate inside the query, never a check after the fetch
- [ ] `@RequiresWorkspaceScope()` at class level; query DTOs extend `WorkspaceScopedQueryDto`
- [ ] Invariants in the entity; no setters for anything with a rule attached
- [ ] Use cases return `Result`; controllers unwrap at the edge
- [ ] Stable error codes; cross-subject misses return `NOT_FOUND`
- [ ] Events recorded on the entity, written through the outbox in `save()`
- [ ] Unit tests with a scope-enforcing fake; integration tests with the negative cases
- [ ] `exports` lists use cases only
