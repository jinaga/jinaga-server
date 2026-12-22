#!/bin/bash
# The reduced matrix, R in {10, 100, 500} x W in {1, 16}, at 100 reads per
# write: the fallback and the read-rate window at 4a6cda5 (the baseline), and
# the cost-based trigger with the watermark cache at this checkout.
#
#   BASE=/home/user/jinaga-server-4a6cda5 REPS=2 ./matrix.sh
#
# Each run resets the database with its own checkout's reset.sh, so that it
# gets that checkout's feed-log tables.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
BASE="${BASE:-/home/user/jinaga-server-4a6cda5}"
REPS="${REPS:-2}"
DURATION="${DURATION:-40}"
WARMUP="${WARMUP:-10}"
COMMON=(--duration "$DURATION" --warmup "$WARMUP" --pool 20)
for rep in $(seq 1 "$REPS"); do
    for R in 10 100 500; do
        for W in 1 16; do
            (cd "$BASE/integration-test/load" && ./reset.sh >/dev/null 2>&1)
            (cd "$BASE/integration-test/load" && npx ts-node --transpile-only run.ts --mechanism fallback -R $R -W $W "${COMMON[@]}" \
                --out "$HERE/baseline" --label "fallback@4a6cda5" 2>&1 | tail -1)
            (cd "$BASE/integration-test/load" && ./reset.sh >/dev/null 2>&1)
            (cd "$BASE/integration-test/load" && npx ts-node --transpile-only run.ts --mechanism log -R $R -W $W "${COMMON[@]}" \
                --log-init-reads 30 --log-window-ms 60000 --log-evict-reads 8 \
                --out "$HERE/baseline" --label "window@4a6cda5" 2>&1 | tail -1)
            (cd "$LOAD" && ./reset.sh >/dev/null 2>&1)
            (cd "$LOAD" && npx ts-node --transpile-only run.ts --mechanism log -R $R -W $W "${COMMON[@]}" \
                --out "$HERE/matrix" --label "cost@HEAD" 2>&1 | tail -1)
        done
    done
done
