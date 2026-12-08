# Security review — Phase 10

Reviewed 2026-12-02 against the code at the end of Phase 10. Scope: the API,
its job workers, the assistant, and the deployment artifact. The web client in
`frontend/` was not reviewed.

**Result: no open high findings in first-party code.** Five dependency
advisories remain that need major-version upgrades; each was assessed as not
reachable as used (below) and is tracked as follow-up work.

## OWASP Top 10 (2021)

| Risk | Where it applies | State |
|---|---|---|
| **A01 Broken access control** | Every workspace read and write | Authorization is a value, not a check: `WorkspaceScope` is constructible only through `authorize()`, every repository method takes it first, and its owner predicate is part of the SQL. Out-of-scope and non-existent are the same 404. ADMIN has no workspace access at all; HR elevated access is audited per request. Covered by isolation tests in every module, including the assistant (a model scripted to request another user's ids gets not-found). |
| **A02 Cryptographic failures** | Passwords, tokens, cookies | Argon2id (19 MiB, t=2). Refresh tokens rotate with reuse detection; the cookie is httpOnly, `Secure` and `SameSite=None` in production (config validation refuses anything else). HSTS one year. Secrets come only from validated env. |
| **A03 Injection** | SQL, prompts | All SQL through Prisma or parameterised raw queries. **Prompt injection** is handled architecturally (§3.1): no tool at any tier has a user-identifier parameter, tool argument schemas are strict (an injected `owner_id` is rejected, not ignored), and writes are proposals that need a person to confirm. Tested with planted instructions in documents and transcripts, both scripted and live. |
| **A04 Insecure design** | Write paths from AI | Agents cannot mutate; proposals are a closed set of kinds, executed under the confirming request's own scope. Action items always become tasks in the uploader's workspace, whatever name the transcript mentions. |
| **A05 Security misconfiguration** | Headers, CORS, env | Helmet with a `default-src 'none'` CSP in production, `nosniff`, `no-referrer`, `X-Frame-Options`; `Cache-Control: no-store` on every response. CORS is an explicit allowlist; production refuses `http://` origins. Swagger UI and the agent harness are unavailable in production (the harness refused by config validation). Uploaded files are served with `Content-Disposition: attachment` from the storage origin. |
| **A06 Vulnerable components** | Dependencies | See below. |
| **A07 Authentication failures** | Login, sessions | Login is rate-limited per IP + email (10/min). Sessions revoke on password change and deactivation (Redis denylist with millisecond watermarks); a revocation check that cannot reach Redis fails closed. Forced rotation for temporary passwords. |
| **A08 Integrity failures** | Jobs, uploads | Uploads are sniffed by content, not extension. Job payloads carry identifiers only, never content, and workers reload by `(id, owner)`. Model output is validated, never trusted. |
| **A09 Logging & monitoring** | Audit, logs | Append-only audit of elevated access. Structured logs with request ids. Passwords, tokens, cookies and the Authorization header are redacted. Every agent tool call and delegation query is logged by design (§3.1 traceability) — those can contain workspace text, so **log retention and access must follow the same policy as the data itself**. |
| **A10 SSRF** | Outbound calls | The API calls only configured endpoints (Groq, Jina, storage). No user-supplied URL is ever fetched. |

## Rate limiting

Fixed one-minute windows in Redis, shared across replicas
(`shared/rate-limit`): 600/min per user by default, 10/min per IP + email on
login, 60/min on token refresh, 20/min per user on model-backed routes, plus
the assistant's daily token quota. Fails open if Redis is unreachable — the
limiter protects capacity; authentication does not depend on it.

## Dependencies

`pnpm audit --prod`: **39 advisories → 5**. Fixed by pinning patched versions
of transitive dependencies within their current major (`pnpm.overrides` in
the root `package.json`): proxy-addr (critical), body-parser, qs, multer,
js-yaml, lodash, @xmldom/xmldom, effect.

Remaining — all require a major upgrade of a direct dependency:

| Advisory | Reached through | Assessment |
|---|---|---|
| zod < 4.6.6 — memory exhaustion validating oversized constrained collections (high) | Our env validation and agent tool arguments | Env is operator input. Tool arguments are model output, bounded by the model's completion limit; request bodies are validated by class-validator, not zod. Not reachable by a client. Upgrade to zod 4 as a planned change. |
| deepmerge-ts < 8 — stack exhaustion on recursive objects (high) | Prisma config, @nestjs/terminus | Merges static configuration only. Not reachable. Clears with Prisma 7 / Terminus 11. |
| @nestjs/core ≤ 11.1.17 (moderate) | The framework | Concerns output neutralisation in a code path this API does not use (no server-rendered templates). Clears with the Nest 11 upgrade. |
| file-type < 21.3.2 — ASF parser loop, ZIP bomb (moderate) | @nestjs/common's upload validators | Not used: uploads go straight to storage via presigned URLs, and type sniffing is our own fixed-signature check. |

## Deliberately not done

- **Postgres row-level security** (planned as a backstop under the
  application's owner predicates). It needs every query to run inside a
  transaction that sets the current subject, which the connection-pooled
  Prisma client does not do today. The owner predicate is enforced in the
  repositories and covered by isolation tests in every module; RLS remains
  the recommended next layer of defence.
- **OpenTelemetry tracing.** Request ids and structured logs correlate a
  request across the outbox and workers today; distributed tracing is worth
  adding with the first multi-service deployment.
- **Antivirus scanning of uploads** (the optional hook from Phase 4). Needed
  before accepting files from outside the company.

---

## Addendum — the Python implementation (2026-12-09)

The API was re-implemented in Python behind the same contract, and the
TypeScript code reviewed above has been removed. What changed for this
review:

- **A01, A02, A07** — unchanged in design and re-tested: `WorkspaceScope`
  (only `authorize()` constructs one), the owner predicate in every query,
  Argon2id hashes and HS256 tokens interchangeable with the earlier
  implementation, refresh rotation with reuse detection, and the Redis
  denylist failing closed. The isolation suites were ported case for case.
- **A03** — SQL goes through SQLAlchemy Core with bound parameters; the few
  raw statements are `text()` with named parameters. Assistant tool inputs are
  strict Pydantic models (`extra="forbid"`), so an injected `owner_id` is
  still rejected rather than ignored.
- **A05** — the same headers (strict CSP in production, `nosniff`,
  `no-referrer`, `X-Frame-Options`, HSTS, `Cache-Control: no-store`) are set
  by the API's own middleware and checked against the release image in CI.
  `openapi.json` is now generated from the code, and each operation's
  `security` is derived from its guard policy; a contract test calls every
  secured operation anonymously and requires a 401.
- **A06** — **the dependency section above describes the removed npm
  dependencies and no longer applies.** The Python dependencies (`uv.lock`)
  have not yet been audited. Run, from `apps/api`:
  `uv export --frozen --no-dev --no-emit-project -o /tmp/requirements.txt && uvx pip-audit -r /tmp/requirements.txt`.
- **Deliberately not done** — still accurate. Row-level security would need
  each request's queries to run in a transaction that sets the current
  subject, which the pooled SQLAlchemy engine does not do today.
