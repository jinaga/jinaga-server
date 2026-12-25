#!/bin/bash
# Build the queue template once: the blog seed plus the work queues of
# queue-seed.ts, VACUUM ANALYZE, then template loadtest_queue. reset.sh copies
# it when LOAD_TEMPLATE=loadtest_queue.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
PGPORT="${LOAD_PGPORT:-5432}"
DB="${LOAD_DB:-loadtest}"
export PGOPTIONS="-c client_min_messages=warning"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -h localhost -p "$PGPORT" -U postgres)
LOAD_TEMPLATE= ./reset.sh
npx ts-node --transpile-only queue-seed.ts "$@"
"${PSQL[@]}" -d "$DB" -c "VACUUM ANALYZE"
"${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS ${DB}_queue" -c "CREATE DATABASE ${DB}_queue TEMPLATE $DB"
"${PSQL[@]}" -d "$DB" -tAc "SELECT 'facts=' || count(*) FROM fact"
