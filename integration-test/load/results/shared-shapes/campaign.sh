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
  "$L/reset.sh" >/dev/null || exit 1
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
  "$L/reset.sh" >/dev/null || exit 1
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
echo "=== two-process $(date -u +%T)"
two() { # dir out R W label extra2...
  local dir=$1 out=$2 R=$3 W=$4 label=$5; shift 5
  "$L/reset.sh" >/dev/null || exit 1
  echo "--- $(date -u +%T) two-process $label R=$R W=$W $*"
  local C=(--mode matrix -m log -R $((R/2)) -W $((W/2)) --pool 10 --log-window-ms 60000 --log-evict-reads 8 --out "$out")
  (cd "$dir" && npx ts-node --transpile-only run.ts "${C[@]}" --duration $DUR --warmup $WARM --log-init-reads 30 --label "$label-p1" --write-seed 101 > "$out/last-p1.log" 2>&1 &
   cd "$dir" && npx ts-node --transpile-only run.ts "${C[@]}" --duration $DUR --warmup $WARM "$@" --label "$label-p2" --write-seed 202 > "$out/last-p2.log" 2>&1; wait)
  for p in p1 p2; do grep -E '"(reads_per_s|writes_per_s|write_p50_ms|write_conns_per_save|write_pool_wait_ms_per_save|pg_cpu_s|log_inits|log_appended)"' "$out/last-$p.log" | tr -d '\n '; echo; done
  (cd "$dir" && npx ts-node --transpile-only check-logs.ts --out "$out" --label "$label") 2>&1 | tail -3
}
DUR=60; WARM=15
for rep in 1 2; do
  for r in 100 500; do
    two "$L" "$NEW" $r 16 "2p-sym-R$r-rep$rep" --log-init-reads 30
  done
done
# Asymmetric: process 2 never builds a log of its own, so before the fix it
# keeps none of process 1's logs.
DUR=30; WARM=5
two "$B" "$BASE" 100 4 "2p-asym-base" --log-init-reads 1000000000
two "$L" "$NEW" 100 4 "2p-asym-ss" --log-init-reads 1000000000
echo "=== done $(date -u +%T)"
