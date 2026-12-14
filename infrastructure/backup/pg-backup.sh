#!/usr/bin/env bash
# Logical backup of the application database. Run it from cron or any scheduler.
#
#   DATABASE_URL=postgresql://... BACKUP_DIR=/var/backups/clipping infrastructure/backup/pg-backup.sh
#
# Writes <BACKUP_DIR>/clipping-<UTC time>.dump (pg_dump custom format) and a .sha256 next to it,
# checks the dump can be read back, then deletes backups older than BACKUP_RETENTION_DAYS
# (default 14). Exits non-zero, leaving earlier backups alone, if anything fails.
#
# pg_dump must be the same major version as the server or newer. Use DIRECT_DATABASE_URL if the
# usual address is a transaction pooler: pg_dump does not work through one.
set -euo pipefail

url="${DIRECT_DATABASE_URL:-${DATABASE_URL:-}}"
dir="${BACKUP_DIR:-}"
days="${BACKUP_RETENTION_DAYS:-14}"
[[ -n "$url" ]] || { echo "Set DATABASE_URL (or DIRECT_DATABASE_URL)." >&2; exit 2; }
[[ -n "$dir" ]] || { echo "Set BACKUP_DIR." >&2; exit 2; }
[[ "$days" =~ ^[0-9]+$ && "$days" -ge 1 ]] || { echo "BACKUP_RETENTION_DAYS must be 1 or more." >&2; exit 2; }
command -v pg_dump >/dev/null || { echo "pg_dump is not installed." >&2; exit 2; }
command -v pg_restore >/dev/null || { echo "pg_restore is not installed." >&2; exit 2; }

umask 077
mkdir -p "$dir"
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
final="$dir/clipping-$stamp.dump"
partial="$final.partial"
trap 'rm -f "$partial"' EXIT

pg_dump --format=custom --no-owner --no-acl --dbname="$url" --file="$partial"
# A dump that cannot be listed cannot be restored.
pg_restore --list "$partial" >/dev/null
mv "$partial" "$final"
(cd "$dir" && sha256sum "$(basename "$final")" > "$(basename "$final").sha256")

find "$dir" -maxdepth 1 -type f \( -name 'clipping-*.dump' -o -name 'clipping-*.dump.sha256' \) \
  -mtime +"$days" -delete

echo "Backup written: $final ($(du -h "$final" | cut -f1))"
