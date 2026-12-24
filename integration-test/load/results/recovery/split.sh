#!/bin/bash
# The save path with crash recovery: save-lock/split.sh's two setups, the log
# with its cache and the fallback, at this checkout ("head") and at c75ee2b
# ("base", a worktree with this checkout's run.ts copied in, so both sides
# are measured by the same harness), interleaved per run. 16 writers back to
# back in one process, with 16 light readers (alone) or 500 closed-loop
# readers (beside) on the writers' event loop. Head's runs also sample how
# far the durable mark lags max(fact_id).
#   BASE=/path/to/c75ee2b-worktree REPS=2 DURATION=30 WARMUP=10 OUT=... ./split.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
BASE="${BASE:-/home/user/jinaga-server-c75}/integration-test/load"
REPS="${REPS:-2}"
DURATION="${DURATION:-30}"
WARMUP="${WARMUP:-10}"
OUT="${OUT:-$HERE/split}"
mkdir -p "$OUT"
C=(--duration "$DURATION" --warmup "$WARMUP" --seed 7 --sample-waits-ms 100 --sample-idle-in-txn 1 --sample-mark-ms 50)
for rep in $(seq 1 "$REPS"); do
  for mech in log+cache fallback; do
    for setup in alone beside; do
      for side in "head $LOAD" "base $BASE"; do
        set -- $side; tag=$1; dir=$2
        label="$tag-${mech}_${setup}_rep${rep}"
        (cd "$dir" && ./reset.sh >/dev/null 2>&1)
        if [ $mech = fallback ]; then M=(--mechanism fallback); else M=(--mechanism log --cache 1); fi
        W=("${M[@]}" -W 16 --ungated 1 --pool 20)
        if [ $setup = beside ]; then R=(-R 500); else R=(-R 16 --poll-ms 100); fi
        (cd "$dir" && npx ts-node --transpile-only run.ts "${W[@]}" "${R[@]}" "${C[@]}" --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
        echo "$(date -u +%T) $label: $(grep -h '"reads_per_s"\|"writes_per_s"\|"write_p50_ms"\|"mark_lag_p50"' "$OUT"/last-p1.log | tr -d ' \n')"
      done
    done
  done
done
