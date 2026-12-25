#!/bin/bash
# Write-cost matrix of the feed log (writecost.ts): per shape and per number
# of logged instances k, W writers saving one fact type at a time, no readers.
# Every process starts from the restored seed. Appends to $OUT/writecost*.csv.
#
# Environment: REPS (2) WRITERS ("1,4,16") DURATION (10) WARMUP (2) OUT (results/)
#   CONFIGS: lines "mechanism shapes k" (default below)
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
REPS="${REPS:-2}"
WRITERS="${WRITERS:-1,4,16}"
DURATION="${DURATION:-10}"
WARMUP="${WARMUP:-2}"
OUT="${OUT:-$SCRIPT_DIR/results}"
mkdir -p "$OUT"
ALL="sitePosts,postComments,siteLivePosts"
CONFIGS="${CONFIGS:-fallback - 0
log - 0
log sitePosts 1
log sitePosts 10
log sitePosts 100
log sitePosts all
log siteLivePosts 1
log siteLivePosts 10
log siteLivePosts 100
log siteLivePosts all
log postComments 1
log postComments 10
log postComments 100
log postComments 1000
log postComments all
log $ALL 1
log $ALL 10
log $ALL 100
log $ALL all}"

for rep in $(seq 1 "$REPS"); do
    while read -r mech shapes k; do
        [ -z "$mech" ] && continue
        ./reset.sh >/dev/null || { echo "reset failed" >&2; exit 1; }
        args=(--mechanism "$mech" --k "$k" --rep "$rep" --writers "$WRITERS" --duration "$DURATION" --warmup "$WARMUP" --out "$OUT")
        [ "$shapes" != "-" ] && args+=(--shapes "$shapes")
        echo "=== $(date -u +%T) rep $rep: $mech $shapes k=$k"
        if ! npx ts-node --transpile-only writecost.ts "${args[@]}" > "$OUT/last-writecost.log" 2>&1; then
            echo "$(date -u +%FT%T) FAILED: ${args[*]}" | tee -a "$OUT/skipped.txt"
            tail -20 "$OUT/last-writecost.log" >&2
        else
            grep -E "^(pinned|W=)" "$OUT/last-writecost.log"
        fi
    done <<< "$CONFIGS"
done
echo "results in $OUT"
