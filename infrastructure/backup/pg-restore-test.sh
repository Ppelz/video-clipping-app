#!/usr/bin/env bash
# Proves a backup can be restored: loads it into a throwaway database and checks that the
# application's tables are there and readable. Run it regularly (monthly at least) against the
# newest backup. An untested backup is a hope, not a backup.
#
#   ADMIN_DATABASE_URL=postgresql://admin@host/postgres infrastructure/backup/pg-restore-test.sh backup.dump
#
# ADMIN_DATABASE_URL must be able to CREATE and DROP a database. Never point it at production
# data you cannot lose: the script only creates and drops a database named clipping_restore_test_*.
set -euo pipefail

dump="${1:-}"
admin="${ADMIN_DATABASE_URL:-}"
[[ -f "$dump" ]] || { echo "Usage: pg-restore-test.sh <backup.dump>" >&2; exit 2; }
[[ -n "$admin" ]] || { echo "Set ADMIN_DATABASE_URL." >&2; exit 2; }
if [[ -f "$dump.sha256" ]]; then
  (cd "$(dirname "$dump")" && sha256sum --check --quiet "$(basename "$dump").sha256")
  echo "Checksum OK."
fi

name="clipping_restore_test_$(date -u +%s)_$$"
# Same connection, different database name: swap the path of the URL.
target="${admin%%\?*}"
query=""
[[ "$admin" == *\?* ]] && query="?${admin#*\?}"
target="${target%/*}/$name$query"

cleanup() { psql "$admin" -qc "DROP DATABASE IF EXISTS \"$name\"" >/dev/null 2>&1 || true; }
trap cleanup EXIT
psql "$admin" -qc "CREATE DATABASE \"$name\""
pg_restore --no-owner --no-acl --exit-on-error --dbname="$target" "$dump"

tables="$(psql "$target" -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'")"
migrations="$(psql "$target" -Atc "SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL")"
users="$(psql "$target" -Atc "SELECT count(*) FROM users")"
[[ "$tables" -ge 5 ]] || { echo "Restore produced only $tables tables." >&2; exit 1; }
[[ "$migrations" -ge 1 ]] || { echo "No applied migrations in the restored data." >&2; exit 1; }
echo "Restore OK: $tables tables, $migrations migrations applied, $users users."
