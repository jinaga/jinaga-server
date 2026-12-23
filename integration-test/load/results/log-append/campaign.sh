#!/bin/bash
# The feed-log append sequence. pg_stat_statements.track is set to 'all' on
# the cluster for the campaign and reset after it, so the queries inside the
# save's and the log's functions are counted as statements.
#   BASE=/path/to/d2e19af-worktree ./campaign.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PSQL=(psql -X -q -v ON_ERROR_STOP=1 -h localhost -p "${LOAD_PGPORT:-5432}" -U postgres -d postgres)
"${PSQL[@]}" -c "ALTER SYSTEM SET pg_stat_statements.track = 'all'" -c "SELECT pg_reload_conf()" >/dev/null
trap '"${PSQL[@]}" -c "ALTER SYSTEM RESET pg_stat_statements.track" -c "SELECT pg_reload_conf()" >/dev/null' EXIT
"$HERE/split.sh"
"$HERE/matrix.sh"
