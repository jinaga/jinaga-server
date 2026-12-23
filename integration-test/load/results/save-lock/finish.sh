#!/bin/bash
# Resume after the container restarted mid-campaign: the two matrix runs that
# had not completed (R=500 W=16 log + cache, rep 2, head and base, as
# matrix.sh runs them), then the write cost.
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
BASE="${BASE:-/home/user/jinaga-server-bf85d4c}/integration-test/load"
OUT="$HERE/matrix"
for side in "head $LOAD" "base $BASE"; do
  set -- $side; tag=$1; dir=$2
  label="$tag-log+cache_m1_R500_W16_rep2"
  (cd "$dir" && ./reset.sh >/dev/null 2>&1)
  (cd "$dir" && npx ts-node --transpile-only run.ts --mechanism log --cache 1 -R 500 -W 16 --pool 20 \
      --duration 40 --warmup 10 --sample-waits-ms 100 --sample-idle-in-txn 1 --out "$OUT/p1" --label "$label" > "$OUT/last-p1.log" 2>&1)
  echo "$(date -u +%T) $label: $(grep -h '"reads_per_s"\|"writes_per_s"\|"write_p50_ms"\|"loadgen_cpu_pct"' "$OUT/last-p1.log" | tr -d ' \n')"
done
HEAD_CONFIGS="fallback - 0" PRE_CONFIGS="" WRITERS=1 REPS=2 HEAD_OUT="$HERE/writecost-head" \
    "$HERE/../after-385/writecost.sh"
