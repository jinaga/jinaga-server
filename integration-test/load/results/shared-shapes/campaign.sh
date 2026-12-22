#!/bin/bash
# Shared shape set + one connection per save: paired remeasure against 826d44f.
set -uo pipefail
L=/home/user/jinaga-server/integration-test/load
B=/home/user/jinaga-server-base/integration-test/load
NEW=$L/results/shared-shapes
BASE=$L/results/shared-shapes-baseline
mkdir -p "$NEW" "$BASE"
cd "$L"
ALL="sitePosts,postComments,siteLivePosts"
CONFIGS="fallback - 0
log - 0
log sitePosts 1
log sitePosts 100
log sitePosts all
log siteLivePosts 1
log siteLivePosts 100
log siteLivePosts all
log postComments 1
log postComments 100
log postComments all
log $ALL 1
log $ALL 100
log $ALL all"
wc() { # dir out mech shapes k rep
  local dir=$1 out=$2 mech=$3 shapes=$4 k=$5 rep=$6
  # Each checkout's own reset.sh, for its own feed-log tables.
  "$dir/reset.sh" >/dev/null || exit 1
  local args=(--mechanism "$mech" --k "$k" --rep "$rep" --writers 1,4,16 --duration 10 --warmup 2 --out "$out")
  [ "$shapes" != "-" ] && args+=(--shapes "$shapes")
  echo "=== $(date -u +%T) $(basename $out) rep $rep: $mech $shapes k=$k"
  (cd "$dir" && npx ts-node --transpile-only writecost.ts "${args[@]}") > "$out/last-writecost.log" 2>&1 || { echo FAILED; tail -5 "$out/last-writecost.log"; }
  grep -E "^(pinned|W=)" "$out/last-writecost.log"
}
echo "=== writecost $(date -u +%T)"
for rep in 1 2; do
  while read -r mech shapes k; do
    [ -z "$mech" ] && continue
    if [ "$mech" = log ]; then wc "$B" "$BASE" $mech $shapes $k $rep; fi
    wc "$L" "$NEW" $mech $shapes $k $rep
  done <<< "$CONFIGS"
done
echo "=== matrix $(date -u +%T)"
COMMON=(--duration 60 --warmup 15 --pool 20 --log-init-reads 30 --log-window-ms 60000 --log-evict-reads 8)
mx() { # dir out mech R W label
  "$1/reset.sh" >/dev/null || exit 1
  echo "--- $(date -u +%T) $6 $3 R=$4 W=$5"
  (cd "$1" && npx ts-node --transpile-only run.ts --mode matrix -m $3 -R $4 -W $5 --label "$6" --out "$2" "${COMMON[@]}") > "$2/last-run.log" 2>&1 || { echo FAILED; tail -5 "$2/last-run.log"; }
  grep -E '"(reads_per_s|writes_per_s|write_p50_ms|write_conns_per_save|write_pool_wait_ms_per_save|read_p50_ms)"' "$2/last-run.log" | tr -d '\n '; echo
}
for rep in 1 2; do
  for r in 10 100 500; do
    for w in 1 16; do
      mx "$L" "$NEW" fallback $r $w "ss-rep$rep"
      mx "$B" "$BASE" log $r $w "base-rep$rep"
      mx "$L" "$NEW" log $r $w "ss-rep$rep"
    done
  done
done
# As run, it ended with two harness processes sharing the database ("2p-sym"
# and "2p-asym" rows and their check-logs.csv), which jinaga-server no longer
# supports: it assumes one process per database.
echo "=== done $(date -u +%T)"
