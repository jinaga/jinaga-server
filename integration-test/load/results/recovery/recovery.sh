#!/bin/bash
# Recovery time against the facts above the mark and against the number of
# logs (recovery.ts), each on a fresh copy of the seed; then the fence bench.
#   OUT=... ./recovery.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
OUT="${OUT:-$HERE}"
REPS="${REPS:-2}"
for rep in $(seq 1 "$REPS"); do
  for cfg in "0 20" "1000 20" "10000 20" "1000 1" "1000 100" "1000 300"; do
    set -- $cfg
    (cd "$LOAD" && ./reset.sh >/dev/null 2>&1)
    (cd "$LOAD" && npx ts-node --transpile-only recovery.ts --facts "$1" --logs "$2" --out "$OUT" --label "K$1_N$2_rep$rep")
  done
done
(cd "$LOAD" && npx ts-node --transpile-only recovery.ts --fence-bench 5000 --out "$OUT" --label fence)
