#!/bin/bash
# results/init-cost/decision.sh's cells (fallback, forced log with the cache,
# cost trigger with the cache after a settle) at 10,000, 50,000 and 100,000
# items and 1, 5, 20 and 50 workers per queue, on a queue template that has
# 100,000-item queues: queue-seed.sh with --sizes 10000x2,50000x2,100000x2
# into LOAD_DB=bfq (template bfq_queue), its manifest in LOAD_SEED_DIR.
#
#   LOAD_SEED_DIR=/path/to/bfseed REPS=1 SETTLE=200 ./decision.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
export LOAD_DB="${LOAD_DB:-bfq}"
: "${LOAD_SEED_DIR:?set LOAD_SEED_DIR to the directory of the 100,000-item queue manifest}"
export LOAD_SEED_DIR
REPS="${REPS:-1}"
DURATION="${DURATION:-30}"
SETTLE="${SETTLE:-200}"
H=0.000277778   # 1/h in items per second
OUT="$HERE/queue-worker"
run() {
    (cd "$LOAD" && LOAD_TEMPLATE="${LOAD_DB}_queue" ./reset.sh >/dev/null 2>&1)
    (cd "$LOAD" && npx ts-node --transpile-only queue-worker.ts --out "$OUT" --duration "$DURATION" --rate $H "$@" 2>&1 | grep -v "^    at" | tail -1)
}
for rep in $(seq 1 "$REPS"); do
    for h in ${HISTORIES:-10000 50000 100000}; do
        for K in ${WORKERS:-1 5 20 50}; do
            run --mechanism fallback --history "$h" -K "$K" --rep "$rep" --label decision
            run --mechanism log-forced --cache 1 --history "$h" -K "$K" --rep "$rep" --label decision
            run --mechanism log --cache 1 --settle-s "$SETTLE" --history "$h" -K "$K" --rep "$rep" --label decision
        done
    done
done
