#!/bin/bash
# The whole save-lock sequence, one run at a time. pg_stat_statements.track
# was set to 'all' on the cluster first (ALTER SYSTEM), so the lock and the
# insert inside jinaga_insert_under_save_lock are counted as statements.
#   BASE=/path/to/bf85d4c-worktree ./campaign.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"$HERE/split.sh"
"$HERE/matrix.sh"
# Write cost, W = 1, every fact type, fallback: this checkout, then bf85d4c.
HEAD_CONFIGS="fallback - 0" PRE_CONFIGS="" WRITERS=1 REPS=2 HEAD_OUT="$HERE/writecost-head" \
    "$HERE/../after-385/writecost.sh"
HEAD_CONFIGS="" PRE_CONFIGS="fallback - 0" PRE="${BASE:-/home/user/jinaga-server-bf85d4c}" WRITERS=1 REPS=2 \
    PRE_OUT="$HERE/writecost-base" "$HERE/../after-385/writecost.sh"
# The container restarted during the last matrix cell; finish.sh reran its two
# missing runs and the head write cost (the base write cost was run by hand
# with the line above).
