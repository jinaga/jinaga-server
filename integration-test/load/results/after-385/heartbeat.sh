#!/bin/bash
# The listener's and heartbeat's cost (heartbeat.ts): per process, idle and
# with one writer at 20 posts/s into 10 logged sites. REPS=2 WINDOW=45
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
REPS="${REPS:-2}"; WINDOW="${WINDOW:-45}"
for rep in $(seq 1 "$REPS"); do
  for m in "fallback 1" "log 1" "log 0"; do
    set -- $m
    (cd "$LOAD" && ./reset.sh >/dev/null 2>&1 && npx ts-node --transpile-only heartbeat.ts --mechanism $1 --cache $2 --window "$WINDOW" --rep $rep --out "$HERE/heartbeat") 2>&1 | grep -v "^\s*at "
  done
done
