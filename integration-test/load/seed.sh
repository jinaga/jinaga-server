#!/bin/bash
# Build the seed once: fresh database, ~100k facts through PostgresStore.save,
# VACUUM ANALYZE, then a pg_dump (custom format) and a template database
# (loadtest_seed) that reset.sh copies for each run.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
LOAD_SCRATCH="${LOAD_SCRATCH:-/tmp/claude-0/s/920025926980/scratchpad}"
SEED_DIR="${LOAD_SEED_DIR:-$LOAD_SCRATCH/loadseed}"
PGPORT="${LOAD_PGPORT:-5432}"
DB="${LOAD_DB:-loadtest}"
export PGOPTIONS="-c client_min_messages=warning"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -h localhost -p "$PGPORT" -U postgres)

./pg-start.sh >/dev/null
"${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS ${DB}_seed WITH (FORCE)" -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)"
./pg-start.sh

mkdir -p "$SEED_DIR"
start=$(date +%s.%N)
npx ts-node --transpile-only seed.ts "$@"
"${PSQL[@]}" -d "$DB" -c "VACUUM ANALYZE"
end=$(date +%s.%N)
echo "seed (save + vacuum analyze): $(echo "$end - $start" | bc) s"

pg_dump -h localhost -p "$PGPORT" -U postgres -Fc -f "$SEED_DIR/seed.dump" "$DB"
"${PSQL[@]}" -d postgres -c "CREATE DATABASE ${DB}_seed TEMPLATE $DB"
"${PSQL[@]}" -d "$DB" -tAc "SELECT 'facts=' || count(*) FROM fact" \
    -c "SELECT 'db size=' || pg_size_pretty(pg_database_size('$DB'))"
ls -la "$SEED_DIR"
