#!/bin/bash
# Build the init-cost template once: the blog seed plus init-cost-seed.ts's
# instances, VACUUM ANALYZE, then template loadtest_initcost. init-cost.ts
# copies it into database initcost before each repetition.
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
PGPORT="${LOAD_PGPORT:-5432}"
export PGOPTIONS="-c client_min_messages=warning"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -h localhost -p "$PGPORT" -U postgres)
"$SCRIPT_DIR/pg-start.sh" >/dev/null
"${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS initcost WITH (FORCE)" -c "CREATE DATABASE initcost TEMPLATE loadtest_seed"
"${PSQL[@]}" -d initcost -c "DO \$\$ DECLARE t text; BEGIN
    FOR t IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'feed\\_log\\_%' LOOP
        EXECUTE format('DROP TABLE public.%I CASCADE', t);
    END LOOP; END \$\$"
"${PSQL[@]}" -d initcost -f ../../setup.sql >/dev/null
"${PSQL[@]}" -d initcost -v app_user=dev -f ../../grant.sql >/dev/null
"${PSQL[@]}" -d initcost -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements"
LOAD_DB=initcost npx ts-node --transpile-only init-cost-seed.ts "$@"
"${PSQL[@]}" -d initcost -c "VACUUM ANALYZE"
"${PSQL[@]}" -d postgres -c "DROP DATABASE IF EXISTS loadtest_initcost" -c "CREATE DATABASE loadtest_initcost TEMPLATE initcost"
"${PSQL[@]}" -d initcost -tAc "SELECT 'facts=' || count(*) FROM fact"
