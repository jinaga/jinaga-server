#!/bin/bash
# The append in one transaction: paired remeasure against 8fec256 (its
# worktree at $B carries this commit's writecost.ts, for --hot).
set -uo pipefail
L=/home/user/jinaga-server/integration-test/load
B=/home/user/jinaga-server-8fec256/integration-test/load
NEW=$L/results/one-transaction
BASE=$L/results/one-transaction-baseline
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
# Resumable: a step whose rows are already in its CSV is skipped.
have() { # csv python-predicate expected
  [ -f "$1" ] && python3 -c "import csv,sys; r=list(csv.DictReader(open(sys.argv[1]))); sys.exit(0 if sum(1 for x in r if eval(sys.argv[2])) >= int(sys.argv[3]) else 1)" "$1" "$2" "$3"
}
wc() { # dir out mech shapes k rep [extra...]
  local dir=$1 out=$2 mech=$3 shapes=$4 k=$5 rep=$6; shift 6
  local sl=${shapes//,/+}; [ "$sl" = "-" ] && sl=none; local kl=$k; [ "$mech" = fallback ] && kl=off
  local lab="" n=9; [ "$*" != "${*/--hot/}" ] && lab=hot n=3
  if have "$out/writecost.csv" "x['mechanism']=='$mech' and x['shapes']=='$sl' and x['k']=='$kl' and x['rep']=='$rep' and x['label']=='$lab'" $n; then echo "skip $(basename $out) $mech $sl $kl $rep $lab"; return; fi
  "$dir/reset.sh" >/dev/null || exit 1
  # Extras first: writecost.ts reads the first occurrence of an option.
  local args=("$@" --mechanism "$mech" --k "$k" --rep "$rep" --writers 1,4,16 --types post,deletion,comment --duration 10 --warmup 2 --out "$out")
  [ "$shapes" != "-" ] && args+=(--shapes "$shapes")
  echo "=== $(date -u +%T) $(basename $out) rep $rep: $mech $shapes k=$k $*"
  (cd "$dir" && npx ts-node --transpile-only writecost.ts "${args[@]}") > "$out/last-writecost.log" 2>&1 || { echo FAILED; tail -5 "$out/last-writecost.log"; }
  grep -E "^(pinned|W=)" "$out/last-writecost.log"
}
echo "=== hot instance $(date -u +%T)"
for rep in 1 2; do
  for shapes in sitePosts siteLivePosts; do
    wc "$B" "$BASE" log $shapes 1 $rep --hot --types post --label hot
    wc "$L" "$NEW" log $shapes 1 $rep --hot --types post --label hot
  done
done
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
  if have "$2/runs.csv" "x['label']=='$6' and x['mechanism']=='$3' and x['readers']=='$4' and x['writers']=='$5'" 1; then echo "skip $6 $3 R=$4 W=$5"; return; fi
  "$1/reset.sh" >/dev/null || exit 1
  echo "--- $(date -u +%T) $6 $3 R=$4 W=$5"
  (cd "$1" && npx ts-node --transpile-only run.ts --mode matrix -m $3 -R $4 -W $5 --label "$6" --out "$2" "${COMMON[@]}") > "$2/last-run.log" 2>&1 || { echo FAILED; tail -5 "$2/last-run.log"; }
  grep -E '"(reads_per_s|writes_per_s|write_p50_ms|write_p99_ms|read_p50_ms|aftersave_ms_per_save|write_pool_wait_ms_per_save)"' "$2/last-run.log" | tr -d '\n '; echo
}
for rep in 1 2; do
  for r in 10 100 500; do
    for w in 1 16; do
      mx "$L" "$NEW" fallback $r $w "ot-rep$rep"
      mx "$B" "$BASE" log $r $w "base-rep$rep"
      mx "$L" "$NEW" log $r $w "ot-rep$rep"
    done
  done
done
echo "=== two-process $(date -u +%T)"
two() { # dir out R W label extra2...
  local dir=$1 out=$2 R=$3 W=$4 label=$5; shift 5
  if have "$out/check-logs.csv" "x.get('label')=='$label'" 1; then echo "skip $label"; return; fi
  "$dir/reset.sh" >/dev/null || exit 1
  echo "--- $(date -u +%T) two-process $label R=$R W=$W $*"
  local C=(--mode matrix -m log -R $((R/2)) -W $((W/2)) --pool 10 --log-window-ms 60000 --log-evict-reads 8 --out "$out")
  (cd "$dir" && npx ts-node --transpile-only run.ts "${C[@]}" --duration $DUR --warmup $WARM --log-init-reads 30 --label "$label-p1" --write-seed 101 > "$out/last-p1.log" 2>&1 &
   cd "$dir" && npx ts-node --transpile-only run.ts "${C[@]}" --duration $DUR --warmup $WARM "$@" --label "$label-p2" --write-seed 202 > "$out/last-p2.log" 2>&1; wait)
  for p in p1 p2; do grep -E '"(reads_per_s|writes_per_s|write_p50_ms|log_inits|log_appended)"' "$out/last-$p.log" | tr -d '\n '; echo; done
  (cd "$dir" && npx ts-node --transpile-only check-logs.ts --out "$out" --label "$label") 2>&1 | tail -3
}
DUR=60; WARM=15
for r in 100 500; do
  two "$L" "$NEW" $r 16 "2p-sym-R$r" --log-init-reads 30
done
echo "=== done $(date -u +%T)"
