# Deployment

For whoever runs SynapseOS in production. The API is one container image; it
needs PostgreSQL 16 with pgvector, Redis 7, and S3-compatible object storage.

## Build

```bash
docker build -t synapseos-api:<version> apps/api
```

The image runs as the unprivileged `synapseos` user, includes `ffmpeg` for
meeting audio, logs JSON lines to stdout, and reports health on `GET /health`
(liveness) and `GET /health/ready` (database reachable).

## Release order

Migrations are a **separate release step**, never part of container start:

1. **Back up** — `scripts/backup.sh` (see [backup-and-restore.md](backup-and-restore.md)).
2. **Migrate** — one job, with the new image:
   ```bash
   docker run --rm --env-file prod.env synapseos-api:<version> alembic upgrade head
   ```
   If this fails, stop. Nothing has been rolled yet; the old version keeps serving.

   A database created by the earlier TypeScript implementation already has the
   schema but no Alembic history. Once, before the first Python release, mark
   it instead of migrating it:
   ```bash
   docker run --rm --env-file prod.env synapseos-api:<version> alembic stamp 0001_baseline
   ```
   On a brand-new database, after migrating, create the first Admin from
   `BOOTSTRAP_ADMIN_EMAIL` / `BOOTSTRAP_ADMIN_PASSWORD` (it refuses to run if an
   Admin exists):
   ```bash
   docker run --rm --env-file prod.env synapseos-api:<version> python -m synapseos.seed
   ```
3. **Roll** the API containers to the new image, one at a time, waiting for
   `/health/ready` before moving on.

Why not migrate on start: with several replicas every container races to
migrate, and a failing migration crash-loops the whole fleet instead of
failing one job.

Migrations in this repository are additive within a release, so the previous
API version keeps working against the migrated schema during the roll.

## Configuration

Every variable is validated at boot — a bad value stops the process with a
message naming it. The full list with explanations is
[`apps/api/.env.example`](../../apps/api/.env.example). In production:

| Must set | Notes |
|---|---|
| `NODE_ENV=production` | Turns on the strict CSP, hides internal error detail, disables `/api/docs`. |
| `DATABASE_URL`, `REDIS_URL` | Redis is shared by sessions, rate limits and job queues. |
| `JWT_SECRET` | At least 32 random bytes. Rotating it signs everyone out. |
| `CORS_ALLOWED_ORIGINS` | The web app's exact origin(s). |
| `AUTH_COOKIE_SAMESITE` | `none` when the web app is on a different site from the API (requires HTTPS). |
| `STORAGE_*` | Endpoint, keys, and the two bucket names. Buckets must exist, with a **CORS rule** allowing the web app's origin to `PUT`, `GET` and `HEAD` with a `content-type` header — browsers upload straight to storage, and without it every upload fails while the API looks healthy. `docker-compose.yml`'s `storage-init` shows the rule. |
| `GROQ_API_KEY` | Without it, transcription, summaries and the assistant report themselves unavailable; everything else works. |

Leave `ASSISTANT_HARNESS_ENABLED` unset — config validation refuses it in
production. `ASSISTANT_ENABLED=false` removes the chat surface entirely.

## Workers

Background work (document ingestion, transcription, search indexing, the
dashboard projection, the outbox relay) runs inside the API process when
`OUTBOX_RELAY_ENABLED=true` (the default). To separate web and worker
capacity, run the same image twice: web replicas with it `false`, worker
replicas with it `true`.

## Rollback

Roll the containers back to the previous image. Schema changes are additive,
so the previous version runs against the newer schema; do not run down-
migrations. If a migration itself must be undone, restore from the backup
taken in step 1.
