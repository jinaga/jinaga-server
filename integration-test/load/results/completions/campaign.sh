#!/bin/bash
# The completions-feed campaign: newest-first reads against the written order.
#
#   BASE=/path/to/a/worktree/at/1582bdb ./campaign.sh
#
# BASE is a worktree of the commit before newest-first reads (1582bdb), with
# node_modules linked in; this checkout (ROOT) is "head". Every run starts from a
# fresh copy of the queue template (queue-seed.sh builds it once).
#
# 1. plans.csv: newest-first.ts, statement level, head only (it measures both
#    orders from head's generator).
# 2. bench.csv: queue-bench.ts on the fallback, base and head interleaved.
# 3. queue-worker/runs.csv: queue-worker.ts, the fallback in base and head,
#    and in head the log with the cache and the cost trigger.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
ROOT="$(cd "$LOAD/../.." && pwd)"
BASE="${BASE:?set BASE to a worktree at 1582bdb}"
REPS="${REPS:-2}"
DURATION="${DURATION:-30}"
H=0.000277778   # 1/h in items per second
D=0.0000115741  # 1/day
M=0.0166667     # 1/min
reset() { (cd "$LOAD" && LOAD_TEMPLATE=loadtest_queue ./reset.sh >/dev/null 2>&1); }

echo "== plans $(date -u +%T)"
reset
(cd "$LOAD" && npx ts-node --transpile-only newest-first.ts --out "$HERE")

echo "== bench $(date -u +%T)"
for rep in $(seq 1 "$REPS"); do
    for v in "base $BASE" "head $ROOT"; do
        set -- $v
        reset
        (cd "$2/integration-test/load" && npx ts-node --transpile-only queue-bench.ts --mechanism fallback --rep "$rep" --out "$HERE/bench-$1")
    done
done

echo "== queue-worker $(date -u +%T)"
worker() {
    local tree="$1"; shift
    reset
    (cd "$tree/integration-test/load" && npx ts-node --transpile-only queue-worker.ts --duration "$DURATION" "$@" 2>&1 | grep -v "^    at" | tail -1)
}
cells() {
    for h in 100 1000 10000 50000; do echo "$h $H"; done
    for h in 10000 50000; do echo "$h $D"; echo "$h $M"; done
}
for rep in $(seq 1 "$REPS"); do
    while read -r h r; do
        worker "$BASE" --out "$HERE/queue-worker-base" --mechanism fallback --history "$h" --rate "$r" --rep "$rep" --label base
        worker "$ROOT" --out "$HERE/queue-worker-head" --mechanism fallback --history "$h" --rate "$r" --rep "$rep" --label head
        worker "$ROOT" --out "$HERE/queue-worker-head" --mechanism log-forced --cache 1 --history "$h" --rate "$r" --rep "$rep" --label head
        worker "$ROOT" --out "$HERE/queue-worker-head" --mechanism log --settle-s 30 --history "$h" --rate "$r" --rep "$rep" --label head
    done < <(cells)
done
echo "== done $(date -u +%T)"
