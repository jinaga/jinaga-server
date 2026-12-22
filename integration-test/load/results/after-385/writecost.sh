#!/bin/bash
# Write cost after jinaga-server#385 (writecost.ts, no readers): this checkout
# and the same code with #385's change to postgres-store.ts reversed
# (worktree $PRE, not committed), interleaved per rep.
#   REPS=2 WRITERS=1,16 ./writecost.sh
#   HEAD_CONFIGS / PRE_CONFIGS: lines "mechanism shapes k"; empty skips that side
#   HEAD_OUT / PRE_OUT: where each side's rows go
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
PRE="${PRE:-/home/user/jinaga-server-pre385}/integration-test/load"
REPS="${REPS:-2}"
WRITERS="${WRITERS:-1,16}"
ALL="sitePosts,postComments,siteLivePosts"
HEAD_CONFIGS="${HEAD_CONFIGS-fallback - 0
log - 0
log sitePosts 1
log sitePosts all
log siteLivePosts 1
log siteLivePosts all
log postComments 1
log postComments all
log $ALL 1
log $ALL all}"
PRE_CONFIGS="${PRE_CONFIGS-fallback - 0
log - 0
log $ALL 1
log $ALL all}"
one() {   # dir out mech shapes k rep
    local dir=$1 out=$2 mech=$3 shapes=$4 k=$5 rep=$6
    (cd "$dir" && ./reset.sh >/dev/null 2>&1) || { echo "reset failed" >&2; exit 1; }
    args=(--mechanism "$mech" --k "$k" --rep "$rep" --writers "$WRITERS" --duration "${DURATION:-10}" --warmup "${WARMUP:-2}" --out "$out")
    [ "$shapes" != "-" ] && args+=(--shapes "$shapes")
    echo "=== $(date -u +%T) rep $rep $(basename "$out"): $mech $shapes k=$k"
    (cd "$dir" && npx ts-node --transpile-only writecost.ts "${args[@]}" > "$out/last.log" 2>&1) \
        && grep -E "^W=" "$out/last.log" || { echo FAILED; tail -5 "$out/last.log"; }
}
HEAD_OUT="${HEAD_OUT:-$HERE/writecost-head}"
PRE_OUT="${PRE_OUT:-$HERE/writecost-pre385}"
mkdir -p "$HEAD_OUT" "$PRE_OUT"
for rep in $(seq 1 "$REPS"); do
    while read -r m s k; do [ -z "$m" ] || one "$LOAD" "$HEAD_OUT" "$m" "$s" "$k" "$rep"; done <<< "$HEAD_CONFIGS"
    while read -r m s k; do [ -z "$m" ] || one "$PRE" "$PRE_OUT" "$m" "$s" "$k" "$rep"; done <<< "$PRE_CONFIGS"
done
