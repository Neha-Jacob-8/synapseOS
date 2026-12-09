# Backup and restore

## What holds state

| Store | Contents | Backed up by |
|---|---|---|
| PostgreSQL | Accounts, tasks, documents' text and summaries, transcripts, action items, conversations, audit log, search index | `scripts/backup.sh` (pg_dump) |
| Object storage | Uploaded documents and meeting recordings | `scripts/backup.sh` (S3 sync) **and** bucket versioning |
| Redis | Sessions' denylist, rate-limit counters, job queues | Not backed up — see below |

Redis holds nothing that cannot be lost. A restart signs nobody out (refresh
tokens live in Postgres) and resets rate-limit counters. Queued jobs are
recoverable because every job starts from an outbox row in Postgres; anything
in flight is re-run by the stage's retry, which is idempotent.

## Which database role

Back up and restore as a **superuser or a role with `BYPASSRLS`** — not as
the API's role, and not as a plain owner. The workspace tables have
row-level security (see [deployment](deployment.md#database-roles-and-row-level-security)):
`pg_dump` refuses a table whose policies would hide rows from it, and a
restore cannot load rows into one, rather than silently copying part of the
data. A refusal here means the wrong role, never a partial backup.

## Taking a backup

```bash
DATABASE_URL=postgresql://... \
STORAGE_ENDPOINT=https://... AWS_ACCESS_KEY_ID=... AWS_SECRET_ACCESS_KEY=... \
scripts/backup.sh /backups/$(date +%F)
```

Writes `database.dump`, `storage/<bucket>/…`, `row-counts.txt`, and a
`MANIFEST` of SHA-256 checksums. Run it before every release and on a daily
schedule; keep at least 14 days.

For object storage in production, also turn on **bucket versioning** and
cross-region replication: recordings run to hundreds of megabytes, and a
nightly sync is a poor recovery point for a deleted file.

## Restoring

Restore only into an **empty** database — the script refuses one with tables:

```bash
DATABASE_URL=postgresql://.../synapseos_restored scripts/restore.sh /backups/2026-12-02
```

It verifies the checksums first. The target server needs pgvector installed
(the `pgvector/pgvector:pg16` image has it). Then point the API at the
restored database and object storage, and start it.

Derived data needs no manual step: the search index is in the dump, the
indexing worker's periodic backfill embeds anything missing an embedding, and
each dashboard is rebuilt on its owner's next visit.

## The restore drill

```bash
DATABASE_URL=postgresql://synapseos:...@localhost:5432/synapseos \
PG_EXEC_CONTAINER=synapseos-postgres scripts/restore-drill.sh
```

Backs up, restores into a scratch database on the same server, and compares
exact row counts table by table; it fails on any difference and drops the
scratch database afterwards. Run it monthly, and after any change to the
schema's extensions.

**Last run:** 2026-12-02 against the development database —
`✓ Restore drill passed: 17 tables, 37 rows identical after restore (4s).`
