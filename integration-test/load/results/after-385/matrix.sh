#!/bin/bash
# The reduced matrix after jinaga-server#385, R in {10, 100, 500} x W in {1, 16}
# at 100 reads per write, run as two harness processes sharing the database
# (half the readers, half the writers and a pool of 10 each; with W=1 the one
# writer is in process 1, which then releases a write per 50 of its reads), so
# that neither generator saturates a core.
#
#   VARIANTS: lines "tag dir mechanism cache" (default below)
#   MODE=2 (two processes) or 1 (one process, R/W/pool whole, as before)
#   REPS=2 DURATION=40 WARMUP=10 ./matrix.sh
#
# "pre385" is this checkout with #385's change to postgres-store.ts reversed
# (a worktree, not committed), to separate what #385 changed from the rest.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
PRE="${PRE:-/home/user/jinaga-server-pre385}"
REPS="${REPS:-2}"
MODE="${MODE:-2}"
DURATION="${DURATION:-40}"
WARMUP="${WARMUP:-10}"
CELLS="${CELLS:-10:1 10:16 100:1 100:16 500:1 500:16}"
VARIANTS="${VARIANTS:-head $LOAD fallback 1
head $LOAD log 1
head $LOAD log 0
pre385 $PRE/integration-test/load fallback 1
pre385 $PRE/integration-test/load log 1}"
OUT="${OUT:-$HERE/matrix}"
COMMON=(--duration "$DURATION" --warmup "$WARMUP")
for rep in $(seq 1 "$REPS"); do
  for cell in $CELLS; do
    R=${cell%%:*}; W=${cell##*:}
    while read -r tag dir mech cache; do
      [ -z "$tag" ] && continue
      name="$tag-$mech$([ "$mech" = fallback ] || { [ "$cache" = 1 ] && echo +cache || echo -nocache; })"
      label="${name}_m${MODE}_R${R}_W${W}_rep${rep}"
      (cd "$dir" && ./reset.sh >/dev/null 2>&1)
      if [ "$MODE" = 1 ]; then
        (cd "$dir" && npx ts-node --transpile-only run.ts --mechanism "$mech" --cache "$cache" -R "$R" -W "$W" --pool 20 \
            "${COMMON[@]}" --sample-waits-ms 100 --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
      else
        if [ "$W" = 1 ]; then W1=1; W2=0; RATIO1=50; else W1=$((W / 2)); W2=$((W / 2)); RATIO1=100; fi
        (cd "$dir" && npx ts-node --transpile-only run.ts --mechanism "$mech" --cache "$cache" -R $((R / 2)) -W $W1 --pool 10 \
            --ratio $RATIO1 --seed 7 --write-seed 101 "${COMMON[@]}" --sample-waits-ms 100 --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1) &
        a=$!
        (cd "$dir" && npx ts-node --transpile-only run.ts --mechanism "$mech" --cache "$cache" -R $((R / 2)) -W $W2 --pool 10 \
            --seed 7 --write-seed 202 "${COMMON[@]}" --out "$OUT/p2" --label "$label" > "$OUT/last-p2.log" 2>&1) &
        b=$!
        wait $a; wait $b
      fi
      echo "$(date -u +%T) $label: $(grep -h '"reads_per_s"\|"writes_per_s"\|"write_p50_ms"\|"loadgen_cpu_pct"' "$OUT"/last-p*.log | tr -d ' \n')"
    done <<< "$VARIANTS"
  done
done
