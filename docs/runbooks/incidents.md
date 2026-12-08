# Incident runbook — the five likeliest failures

Each entry: what people notice, how to confirm it, what to do. Logs are JSON
(pino) with a `requestId` on every line; problem responses carry the same id
in `instance`/`requestId`, so start from the id a user reports.

---

## 1. AI features stop working (summaries, transcription, assistant)

**Noticed as:** documents stuck at `FAILED_SUMMARY`, meetings at
`FAILED_TRANSCRIPTION`/`FAILED_SUMMARY`, the assistant answering "the …
specialist is unavailable", or `503 assistant.not_configured`.

**Confirm:** the item's `failureReason`, and the API log. The usual causes:

| `failureReason` / log | Cause | Fix |
|---|---|---|
| "The configured summarisation model is not available", `model_not_found` | Groq retired the model | Set `GROQ_MODEL` / `ASSISTANT_MODEL` to a current model from console.groq.com/docs/models; restart |
| "rejected the API key" | Key revoked or rotated | Replace `GROQ_API_KEY`; restart |
| "rate limited" | Groq quota | Wait, or raise the Groq plan; automatic retries continue meanwhile |
| "not configured on this deployment" | No key set | Set `GROQ_API_KEY` |

**Then:** retry the failed items (`POST /documents/{id}/retry`,
`POST /meetings/{id}/retry`) — the retry re-runs only the failed stage. Nothing
else is affected: tasks, search and the dashboard do not depend on the model.

---

## 2. Background work stops (uploads stay "processing", search misses new items)

**Noticed as:** documents stuck in `EXTRACTING`, meetings in `TRANSCRIBING`,
new tasks missing from search, dashboards not updating.

**Confirm:**
```sql
SELECT event_name, count(*), max(attempts), min(occurred_at)
FROM outbox_events WHERE published_at IS NULL GROUP BY 1;
```
Rows piling up means the relay cannot publish (Redis down, or
`OUTBOX_RELAY_ENABLED=false` on every instance). Rows at `attempts = 10` with a
`last_error` are poison events — read the error.

**Fix:** restore Redis, or enable the relay on at least one instance. Delivery
is at-least-once and every handler is idempotent, so a backlog drains safely
once the relay runs. Jobs that exhausted their retries are copied to the
`dead-letter` queue in Redis with their payload and last error; re-trigger the
item with its retry endpoint once the cause is fixed.

---

## 3. Uploads fail

**Noticed as:** the browser's PUT to the upload URL fails, or confirm returns
`409 …upload_missing`.

**Confirm:** `GET /health/ready` is green but uploads fail → storage. Check the
endpoint and keys (`STORAGE_*`), that both buckets exist, and — for browser
uploads — that the bucket's CORS rules allow the web app's origin with `PUT`.
A presigned URL older than its expiry (documents 15 min, recordings 1 h) is
refused by design; the client should request a new one.

**Fix:** correct the storage configuration or CORS rules. Reservations that
never got a file stay `AWAITING_UPLOAD` and are harmless.

---

## 4. Database trouble (5xx everywhere, readiness failing)

**Noticed as:** `GET /health/ready` failing, 500s with `internal.unexpected`.

**Confirm:** Postgres reachable from the API host; connection count against
`max_connections`; disk space. After a release, check whether
`alembic upgrade head` completed (`SELECT version_num FROM alembic_version`
should name the newest revision in `apps/api/migrations/versions`).

**Fix:** a failed migration — roll the API back to the previous image (the
schema change is additive) and fix forward; never edit `alembic_version`
by hand. Data loss or corruption — restore per
[backup-and-restore.md](backup-and-restore.md).

---

## 5. People are locked out or throttled

**Noticed as:** `429 rate_limited.*`, `429 assistant.daily_limit_reached`, or
everyone signed out at once.

**Confirm and fix:**
- `rate_limited.login` — 10 attempts per minute per address *and* email;
  clears within a minute. A sustained stream from one IP is an attack —
  block it upstream.
- `rate_limited.model` / `assistant.daily_limit_reached` — per-user budgets
  on model-backed routes; resets per minute and at UTC midnight. Raise
  `ASSISTANT_DAILY_TOKEN_LIMIT` if legitimate use hits it.
- Everyone signed out — `JWT_SECRET` changed. Expected after a rotation.
- Redis down — rate limiting fails *open* (logged as "Rate limiter
  unavailable"), but the token-revocation check does not: every signed-in
  request errors until Redis returns, by design — a revoked token must never
  be honoured because the list was unreachable. Restore Redis first.

An HR account that cannot sign in is reset by an Admin
(`POST /accounts/{id}/credential-reset`); an Admin by another Admin.
