#!/bin/bash
# Reset the load database to the seed: copy the loadtest_seed template (fast,
# or LOAD_TEMPLATE, e.g. loadtest_queue from queue-seed.sh),
# rebuilding the template from seed.dump if it is missing. Then re-apply
# setup.sql and grant.sql, so tables added to the schema after the seed was
# taken (e.g. the feed log's) exist and are granted.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
LOAD_SCRATCH="${LOAD_SCRATCH:-/tmp/claude-0/s/920025926980/scratchpad}"
SEED_DIR="${LOAD_SEED_DIR:-$LOAD_SCRATCH/loadseed}"
PGPORT="${LOAD_PGPORT:-5432}"
DB="${LOAD_DB:-loadtest}"
APP_USER="${LOAD_APP_USER:-dev}"
export PGOPTIONS="-c client_min_messages=warning"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -h localhost -p "$PGPORT" -U postgres)

"$SCRIPT_DIR/pg-start.sh" >/dev/null

if [ -z "$("${PSQL[@]}" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '${DB}_seed'")" ]; then
    [ -f "$SEED_DIR/seed.dump" ] || { echo "no seed: run seed.sh" >&2; exit 1; }
    "${PSQL[@]}" -d postgres -c "CREATE DATABASE ${DB}_seed"
    pg_restore -h localhost -p "$PGPORT" -U postgres -d "${DB}_seed" -j 4 "$SEED_DIR/seed.dump"
    "${PSQL[@]}" -d "${DB}_seed" -c "ANALYZE"
fi

"${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS $DB WITH (FORCE)" -c "CREATE DATABASE $DB TEMPLATE ${LOAD_TEMPLATE:-${DB}_seed}"
# The feed log's tables are empty in a seed (a run builds its logs), but a
# seed taken from an earlier checkout has that checkout's shape of them,
# which setup.sql does not migrate. Drop them, so setup.sql creates this
# checkout's.
"${PSQL[@]}" -d "$DB" -c "DO \$\$ DECLARE t text; BEGIN
    FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'feed\\_log\\_%' LOOP
        EXECUTE format('DROP TABLE public.%I CASCADE', t);
    END LOOP; END \$\$"
"${PSQL[@]}" -d "$DB" -f "$REPO_DIR/setup.sql" >/dev/null
"${PSQL[@]}" -d "$DB" -v app_user="$APP_USER" -f "$REPO_DIR/grant.sql" >/dev/null
"${PSQL[@]}" -d "$DB" -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements" -c "CHECKPOINT"
