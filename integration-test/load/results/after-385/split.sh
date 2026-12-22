#!/bin/bash
# Where does a write wait when readers are many? 16 closed-loop writers
# (--ungated: back to back, not one per 100 reads) in process 1, with 16 light
# readers there that poll every 100 ms only to choose write targets, and:
#   alone  - nothing else
#   beside - the same 500 readers in process 1, on the writers' event loop
# for each mechanism. Separates the database (CPU, locks) from the writers'
# own event loop.
#   REPS=2 DURATION=30 WARMUP=10 OUT=... ./split.sh
#
# The rows in split/ also hold an "apart" setup, the 500 readers in a second
# process; jinaga-server assumes one process per database, so it is not run.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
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
      label="${name}_${setup}_rep${rep}"
      (cd "$LOAD" && ./reset.sh >/dev/null 2>&1)
      W=(--mechanism "$mech" --cache "$cache" -W 16 --ungated 1 --pool 20)
      if [ $setup = beside ]; then
        (cd "$LOAD" && npx ts-node --transpile-only run.ts "${W[@]}" -R 500 "${C[@]}" --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
      else
        (cd "$LOAD" && npx ts-node --transpile-only run.ts "${W[@]}" -R 16 --poll-ms 100 "${C[@]}" --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
      fi
      echo "$(date -u +%T) $label: $(grep -h '"reads_per_s"\|"writes_per_s"\|"write_p50_ms"\|"loadgen_cpu_pct"\|"eventloop_p99_ms"' "$OUT"/last-p1.log | tr -d ' \n')"
    done
  done
done
