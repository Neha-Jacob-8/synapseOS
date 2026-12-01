#!/usr/bin/env bash
#
# Restore a backup made by backup.sh into an EMPTY database.
#
#   DATABASE_URL=postgresql://.../synapseos_restored scripts/restore.sh /backups/2026-12-02
#
# Refuses a database that already has tables, so it cannot be pointed at a
# live system by mistake. Verifies checksums before touching anything.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/pg-tools.sh"

in="${1:?usage: restore.sh <backup-directory>}"
: "${DATABASE_URL:?DATABASE_URL is required}"

echo "→ Verifying checksums"
( cd "$in" && shasum -a 256 -c MANIFEST --quiet )

existing="$(pg_tool psql "$DATABASE_URL" -At -c "SELECT count(*) FROM pg_tables WHERE schemaname = 'public'")"
if [ "$existing" != "0" ]; then
  echo "✗ Target database already has $existing tables. Restore only into an empty database." >&2
  exit 1
fi

echo "→ Database"
# Extensions (vector, pg_trgm) are recreated from the dump; the server must
# have pgvector installed, as the pgvector/pgvector image does.
pg_tool pg_restore --dbname="$DATABASE_URL" --no-owner --no-privileges --exit-on-error < "$in/database.dump"

if [ -d "$in/storage" ] && command -v aws >/dev/null 2>&1 && [ -n "${STORAGE_ENDPOINT:-}" ]; then
  for dir in "$in"/storage/*; do
    bucket="$(basename "$dir")"
    echo "→ Bucket $bucket"
    aws --endpoint-url "$STORAGE_ENDPOINT" s3 sync "$dir" "s3://$bucket" --only-show-errors
  done
fi
echo "✓ Restored from $in"
