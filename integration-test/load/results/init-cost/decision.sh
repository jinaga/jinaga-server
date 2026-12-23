#!/bin/bash
# The trigger's decision for workers polling queues, by history and worker
# count, against the after-the-fact comparison of connection time with and
# without a log (ana.py). Each cell: the fallback, the forced log with the
# watermark cache (whose instances report their measured init), and the cost
# trigger after a settle of SETTLE seconds (compressed: 150x, so a horizon is
# 144 s). Every run starts from a fresh copy of the queue template.
#
#   BASE=/path/to/worktree/at/6a4566e REPS=1 SETTLE=200 ./decision.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
REPS="${REPS:-1}"
DURATION="${DURATION:-30}"
SETTLE="${SETTLE:-200}"
H=0.000277778   # 1/h in items per second
OUT="$HERE/queue-worker"
run() {
    (cd "$LOAD" && LOAD_TEMPLATE=loadtest_queue ./reset.sh >/dev/null 2>&1)
    (cd "$LOAD" && npx ts-node --transpile-only queue-worker.ts --out "$OUT" --duration "$DURATION" --rate $H "$@" 2>&1 | grep -v "^    at" | tail -1)
}
for rep in $(seq 1 "$REPS"); do
    for h in ${HISTORIES:-100 1000 10000 50000}; do
        for K in ${WORKERS:-1 5 20 50}; do
            run --mechanism fallback --history "$h" -K "$K" --rep "$rep" --label decision
            run --mechanism log-forced --cache 1 --history "$h" -K "$K" --rep "$rep" --label decision
            run --mechanism log --cache 1 --settle-s "$SETTLE" --history "$h" -K "$K" --rep "$rep" --label decision
            # The trigger before this change (20 fallback reads per init), in BASE, a worktree of 6a4566e.
            if [ -n "${BASE:-}" ] && [ "$K" = "${BASE_K:-5}" ]; then
                (cd "$LOAD" && LOAD_TEMPLATE=loadtest_queue ./reset.sh >/dev/null 2>&1)
                (cd "$BASE/integration-test/load" && npx ts-node --transpile-only queue-worker.ts --out "$OUT-base" --duration "$DURATION" --rate $H \
                    --mechanism log --cache 1 --settle-s "$SETTLE" --history "$h" -K "$K" --rep "$rep" --label base 2>&1 | grep -v "^    at" | tail -1)
            fi
        done
    done
done
