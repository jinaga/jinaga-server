#!/bin/bash
# The cost-trigger cells of results/cost-trigger/matrix.sh (R closed-loop
# readers x W writers on the blog seed, 100 reads per write), with the trigger
# of this checkout and, in BASE (a worktree of 6a4566e), the trigger before
# it, which priced an init at 20 fallback reads.
#
#   BASE=/path/to/worktree/at/6a4566e REPS=1 ./matrix.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
BASE="${BASE:?set BASE to a worktree at 6a4566e}"
REPS="${REPS:-1}"
COMMON=(--duration "${DURATION:-40}" --warmup "${WARMUP:-10}" --pool 20)
for rep in $(seq 1 "$REPS"); do
    for R in 10 100 500; do
        for W in 1 16; do
            (cd "$LOAD" && ./reset.sh >/dev/null 2>&1)
            (cd "$LOAD" && npx ts-node --transpile-only run.ts --mechanism log -R $R -W $W "${COMMON[@]}" \
                --out "$HERE/matrix" --label "probe" 2>&1 | tail -1)
            (cd "$LOAD" && ./reset.sh >/dev/null 2>&1)
            (cd "$BASE/integration-test/load" && npx ts-node --transpile-only run.ts --mechanism log -R $R -W $W "${COMMON[@]}" \
                --out "$HERE/matrix-base" --label "20f@6a4566e" 2>&1 | tail -1)
        done
    done
done
