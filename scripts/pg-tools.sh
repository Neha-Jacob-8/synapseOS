#!/usr/bin/env bash
# Shared by the backup scripts: run a PostgreSQL client tool either from PATH
# or, when PG_EXEC_CONTAINER is set, inside that container (e.g. the compose
# `synapseos-postgres`), which avoids version skew between client and server.
pg_tool() {
  if [ -n "${PG_EXEC_CONTAINER:-}" ]; then
    docker exec -i "$PG_EXEC_CONTAINER" "$@"
  else
    "$@"
  fi
}

# Exact row count of every table in the URL's database, one "table count" per line.
table_counts() {
  local url="$1"
  pg_tool psql "$url" -At -F ' ' -c "
    SELECT format('SELECT %L, count(*) FROM %I.%I', tablename, schemaname, tablename)
    FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename" |
  while read -r query; do
    # </dev/null: `docker exec -i` would otherwise swallow the rest of the
    # table list from this loop's stdin, and only the first table is counted.
    pg_tool psql "$url" -At -F ' ' -c "$query" < /dev/null
  done
}
