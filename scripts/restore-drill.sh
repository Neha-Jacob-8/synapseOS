#!/usr/bin/env bash
#
# Restore drill (Phase 10): back up a database, restore it into a fresh
# scratch database on the same server, and compare exact row counts table by
# table. Exits non-zero on any difference. Drops the scratch database after.
#
#   DATABASE_URL=postgresql://synapseos:...@localhost:5432/synapseos \
#   PG_EXEC_CONTAINER=synapseos-postgres scripts/restore-drill.sh
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
source "$here/pg-tools.sh"
: "${DATABASE_URL:?DATABASE_URL is required}"

drill_db="synapseos_restore_drill_$(date +%s)"
drill_url="${DATABASE_URL%/*}/$drill_db"
drill_url="${drill_url%%\?*}"
admin_url="${DATABASE_URL%/*}/postgres"
work="$(mktemp -d)"
cleanup() {
  pg_tool psql "$admin_url" -qc "DROP DATABASE IF EXISTS $drill_db" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

started=$(date +%s)
"$here/backup.sh" "$work/backup" >/dev/null
pg_tool psql "$admin_url" -qc "CREATE DATABASE $drill_db"
DATABASE_URL="$drill_url" "$here/restore.sh" "$work/backup" >/dev/null
table_counts "$drill_url" > "$work/restored-counts.txt"

if diff -u "$work/backup/row-counts.txt" "$work/restored-counts.txt"; then
  tables=$(wc -l < "$work/restored-counts.txt" | tr -d ' ')
  rows=$(awk '{ sum += $2 } END { print sum }' "$work/restored-counts.txt")
  echo "✓ Restore drill passed: $tables tables, $rows rows identical after restore ($(( $(date +%s) - started ))s)."
else
  echo "✗ Restore drill FAILED: row counts differ (above)." >&2
  exit 1
fi
