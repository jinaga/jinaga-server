#!/bin/bash
# The queue-worker campaign: workers polling all-completed work queues, by
# history size, write rate and mechanism. Each run starts from a fresh copy
# of the queue template (queue-seed.sh builds it once).
#
#   OUT=results/queue-worker REPS=2 ./run-queue.sh
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"
OUT="${OUT:-$SCRIPT_DIR/results/queue-worker}"
REPS="${REPS:-2}"
DURATION="${DURATION:-30}"
mkdir -p "$OUT"
H=0.000277778   # 1/h in items per second
D=0.0000115741  # 1/day
M=0.0166667     # 1/min
MECHS=("--mechanism fallback" "--mechanism log-forced --cache 0" "--mechanism log-forced --cache 1" "--mechanism log --settle-s 30")
run() {
    LOAD_TEMPLATE=loadtest_queue ./reset.sh >/dev/null 2>&1
    npx ts-node --transpile-only queue-worker.ts --out "$OUT" --duration "$DURATION" "$@" 2>&1 | grep -v "^    at" | tail -2
}
for rep in $(seq 1 "$REPS"); do
    run --mechanism fallback -K 0 --rate 0 --history 100 --label idle --rep "$rep"
    for h in 100 1000 10000 50000; do
        for mech in "${MECHS[@]}"; do run $mech --history $h --rate $H --rep "$rep" --label hist; done
    done
    for h in 10000 50000; do
        for r in $D $M; do
            for mech in "${MECHS[@]}"; do run $mech --history $h --rate $r --rep "$rep" --label rate; done
        done
    done
done
