#!/bin/bash
# The W = 16 cells of after-385/matrix.sh (R in {10, 100, 500}), the log with
# its cache and the fallback, at this checkout ("head") and at c75ee2b
# ("base", a worktree with this checkout's run.ts copied in), interleaved per
# run. One harness process, pool 20.
#   BASE=/path/to/c75ee2b-worktree REPS=2 DURATION=40 WARMUP=10 OUT=... ./matrix.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
BASE="${BASE:-/home/user/jinaga-server-c75}/integration-test/load"
REPS="${REPS:-2}"
DURATION="${DURATION:-40}"
WARMUP="${WARMUP:-10}"
CELLS="${CELLS:-10:16 100:16 500:16}"
OUT="${OUT:-$HERE/matrix}"
COMMON=(--duration "$DURATION" --warmup "$WARMUP" --sample-waits-ms 100 --sample-idle-in-txn 1 --sample-mark-ms 50)
mkdir -p "$OUT"
for rep in $(seq 1 "$REPS"); do
  for cell in $CELLS; do
    R=${cell%%:*}; W=${cell##*:}
    for mech in log+cache fallback; do
      for side in "head $LOAD" "base $BASE"; do
        set -- $side; tag=$1; dir=$2
        label="$tag-${mech}_m1_R${R}_W${W}_rep${rep}"
        if [ $mech = fallback ]; then M=(--mechanism fallback); else M=(--mechanism log --cache 1); fi
        (cd "$dir" && ./reset.sh >/dev/null 2>&1)
        (cd "$dir" && npx ts-node --transpile-only run.ts "${M[@]}" -R "$R" -W "$W" --pool 20 \
            "${COMMON[@]}" --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
        echo "$(date -u +%T) $label: $(grep -h '"reads_per_s"\|"writes_per_s"\|"write_p50_ms"\|"mark_lag_p50"' "$OUT/last-p1.log" | tr -d ' \n')"
      done
    done
  done
done
