#!/bin/bash
# after-385/split.sh, run at this checkout ("head") and at bf85d4c ("base", a
# worktree with this checkout's run.ts copied in, so both sides are measured by
# the same harness), interleaved per run. 16 writers back to back in one
# process, with 16 light readers (alone) or 500 closed-loop readers (beside)
# on the writers' event loop.
#   BASE=/path/to/bf85d4c-worktree REPS=2 DURATION=30 WARMUP=10 OUT=... ./split.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
BASE="${BASE:-/home/user/jinaga-server-bf85d4c}/integration-test/load"
REPS="${REPS:-2}"
DURATION="${DURATION:-30}"
WARMUP="${WARMUP:-10}"
OUT="${OUT:-$HERE/split}"
mkdir -p "$OUT"
C=(--duration "$DURATION" --warmup "$WARMUP" --seed 7 --sample-waits-ms 100 --sample-idle-in-txn 1)
for rep in $(seq 1 "$REPS"); do
  for mc in "fallback 1" "log 1" "log 0"; do
    set -- $mc; mech=$1; cache=$2
    name="$mech$([ "$mech" = fallback ] || { [ "$cache" = 1 ] && echo +cache || echo -nocache; })"
    for setup in alone beside; do
      for side in "head $LOAD" "base $BASE"; do
        set -- $side; tag=$1; dir=$2
        label="$tag-${name}_${setup}_rep${rep}"
        (cd "$dir" && ./reset.sh >/dev/null 2>&1)
        W=(--mechanism "$mech" --cache "$cache" -W 16 --ungated 1 --pool 20)
        if [ $setup = beside ]; then
          R=(-R 500)
        else
          R=(-R 16 --poll-ms 100)
        fi
        (cd "$dir" && npx ts-node --transpile-only run.ts "${W[@]}" "${R[@]}" "${C[@]}" --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
        echo "$(date -u +%T) $label: $(grep -h '"reads_per_s"\|"writes_per_s"\|"write_p50_ms"\|"loadgen_cpu_pct"' "$OUT"/last-p1.log | tr -d ' \n')"
      done
    done
  done
done
