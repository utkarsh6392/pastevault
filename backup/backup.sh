#!/bin/sh
set -eu

BACKUP_DIR="/backups"
INTERVAL="${BACKUP_INTERVAL_SECONDS:-300}"
RETENTION="${BACKUP_RETENTION_COUNT:-10}"

echo "[pastevault-backup] Starting scheduled PostgreSQL audit backup service (interval=${INTERVAL}s, retention=${RETENTION} files)"

run_backup() {
  TIMESTAMP="$(date -u +%Y%m%d_%H%M%S)"
  TARGET_FILE="${BACKUP_DIR}/pastevault_audit_${TIMESTAMP}.sql"
  TEMP_FILE="${TARGET_FILE}.tmp"

  if pg_dump --no-owner --no-privileges --format=plain --file="${TEMP_FILE}"; then
    mv "${TEMP_FILE}" "${TARGET_FILE}"
    echo "[pastevault-backup] Backup completed: ${TARGET_FILE}"

    # Prune oldest backups beyond retention limit
    COUNT="$(ls -1 "${BACKUP_DIR}"/pastevault_audit_*.sql 2>/dev/null | wc -l | tr -d ' ')"
    if [ "${COUNT}" -gt "${RETENTION}" ]; then
      REMOVE_COUNT="$((COUNT - RETENTION))"
      ls -1t "${BACKUP_DIR}"/pastevault_audit_*.sql | tail -n "${REMOVE_COUNT}" | while IFS= read -r old_file; do
        rm -f "${old_file}"
        echo "[pastevault-backup] Pruned old backup: ${old_file}"
      done
    fi
  else
    rm -f "${TEMP_FILE}"
    echo "[pastevault-backup] ERROR: pg_dump failed at ${TIMESTAMP}" >&2
  fi
}

trap 'echo "[pastevault-backup] Shutting down cleanly."; exit 0' TERM INT

while true; do
  run_backup
  sleep "${INTERVAL}" &
  wait $!
done