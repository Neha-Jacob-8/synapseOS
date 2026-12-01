#!/usr/bin/env bash
#
# Back up SynapseOS: the database (pg_dump custom format) and, when the AWS CLI
# and storage settings are present, both object-storage buckets.
#
#   DATABASE_URL=postgresql://... scripts/backup.sh /backups/2026-12-02
#
# Optional: PG_EXEC_CONTAINER (run pg tools in a container), STORAGE_ENDPOINT,
# AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY, STORAGE_BUCKET_DOCUMENTS,
# STORAGE_BUCKET_AUDIO. Writes MANIFEST with checksums and row counts, which
# restore-drill.sh checks a restore against.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/pg-tools.sh"

out="${1:?usage: backup.sh <output-directory>}"
: "${DATABASE_URL:?DATABASE_URL is required}"
mkdir -p "$out"

echo "→ Database"
pg_tool pg_dump "$DATABASE_URL" --format=custom --no-owner --no-privileges > "$out/database.dump"
table_counts "$DATABASE_URL" > "$out/row-counts.txt"

if command -v aws >/dev/null 2>&1 && [ -n "${STORAGE_ENDPOINT:-}" ]; then
  for bucket in "${STORAGE_BUCKET_DOCUMENTS:-synapseos-documents}" "${STORAGE_BUCKET_AUDIO:-synapseos-audio}"; do
    echo "→ Bucket $bucket"
    aws --endpoint-url "$STORAGE_ENDPOINT" s3 sync "s3://$bucket" "$out/storage/$bucket" --only-show-errors
  done
else
  echo "! Object storage skipped (needs the AWS CLI and STORAGE_ENDPOINT). In production, rely on"
  echo "  bucket versioning + replication instead — see docs/runbooks/backup-and-restore.md."
fi

( cd "$out" && find . -type f ! -name MANIFEST -print0 | sort -z | xargs -0 shasum -a 256 ) > "$out/MANIFEST"
echo "✓ Backup written to $out ($(du -sh "$out" | cut -f1))"
