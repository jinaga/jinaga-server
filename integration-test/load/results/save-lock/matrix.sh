#!/bin/bash
# The W = 16 cells of after-385/matrix.sh (R in {10, 100, 500}), the fallback
# and the log with the cache, at this checkout ("head") and at bf85d4c
# ("base", a worktree with this checkout's run.ts copied in), interleaved per
# run. One harness process, pool 20, 100 reads per write released.
#   BASE=/path/to/bf85d4c-worktree REPS=2 DURATION=40 WARMUP=10 OUT=... ./matrix.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
BASE="${BASE:-/home/user/jinaga-server-bf85d4c}/integration-test/load"
REPS="${REPS:-2}"
DURATION="${DURATION:-40}"
WARMUP="${WARMUP:-10}"
CELLS="${CELLS:-10:16 100:16 500:16}"
OUT="${OUT:-$HERE/matrix}"
VARIANTS="head $LOAD fallback 1
base $BASE fallback 1
head $LOAD log 1
base $BASE log 1"
COMMON=(--duration "$DURATION" --warmup "$WARMUP")
mkdir -p "$OUT"
for rep in $(seq 1 "$REPS"); do
  for cell in $CELLS; do
    R=${cell%%:*}; W=${cell##*:}
    while read -r tag dir mech cache; do
      [ -z "$tag" ] && continue
      name="$tag-$mech$([ "$mech" = fallback ] || { [ "$cache" = 1 ] && echo +cache || echo -nocache; })"
      label="${name}_m1_R${R}_W${W}_rep${rep}"
      (cd "$dir" && ./reset.sh >/dev/null 2>&1)
      (cd "$dir" && npx ts-node --transpile-only run.ts --mechanism "$mech" --cache "$cache" -R "$R" -W "$W" --pool 20 \
          "${COMMON[@]}" --sample-waits-ms 100 --sample-idle-in-txn 1 --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
      echo "$(date -u +%T) $label: $(grep -h '"reads_per_s"\|"writes_per_s"\|"write_p50_ms"\|"loadgen_cpu_pct"' "$OUT/last-p1.log" | tr -d ' \n')"
    done <<< "$VARIANTS"
  done
done
