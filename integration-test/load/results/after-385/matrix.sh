#!/bin/bash
# The reduced matrix after jinaga-server#385, R in {10, 100, 500} x W in {1, 16}
# at 100 reads per write, one harness process (one store, one pool of 20, as
# a server holds) per run.
#
#   VARIANTS: lines "tag dir mechanism cache" (default below)
#   REPS=2 DURATION=40 WARMUP=10 OUT=... CELLS="10:1 ..." ./matrix.sh
#
# "pre385" is this checkout with #385's change to postgres-store.ts reversed
# (a worktree, not committed), to separate what #385 changed from the rest.
#
# The rows in matrix/ were measured with two harness processes sharing the
# database, which jinaga-server no longer supports (one process per
# database); matrix1/ holds the one-process rows this script writes.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
PRE="${PRE:-/home/user/jinaga-server-pre385}"
REPS="${REPS:-2}"
DURATION="${DURATION:-40}"
WARMUP="${WARMUP:-10}"
CELLS="${CELLS:-10:1 10:16 100:1 100:16 500:1 500:16}"
VARIANTS="${VARIANTS:-head $LOAD fallback 1
head $LOAD log 1
head $LOAD log 0
pre385 $PRE/integration-test/load fallback 1
pre385 $PRE/integration-test/load log 1}"
OUT="${OUT:-$HERE/matrix1}"
COMMON=(--duration "$DURATION" --warmup "$WARMUP")
for rep in $(seq 1 "$REPS"); do
  for cell in $CELLS; do
    R=${cell%%:*}; W=${cell##*:}
    while read -r tag dir mech cache; do
      [ -z "$tag" ] && continue
      name="$tag-$mech$([ "$mech" = fallback ] || { [ "$cache" = 1 ] && echo +cache || echo -nocache; })"
      label="${name}_m1_R${R}_W${W}_rep${rep}"
      mkdir -p "$OUT"
      (cd "$dir" && ./reset.sh >/dev/null 2>&1)
      (cd "$dir" && npx ts-node --transpile-only run.ts --mechanism "$mech" --cache "$cache" -R "$R" -W "$W" --pool 20 \
          "${COMMON[@]}" --sample-waits-ms 100 --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
      echo "$(date -u +%T) $label: $(grep -h '"reads_per_s"\|"writes_per_s"\|"write_p50_ms"\|"loadgen_cpu_pct"' "$OUT/last-p1.log" | tr -d ' \n')"
    done <<< "$VARIANTS"
  done
done
