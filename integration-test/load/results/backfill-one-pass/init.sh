#!/bin/bash
# The init-cost campaign of results/init-cost/ (init-cost.ts: 35 instances,
# 3 repetitions, idle and beside 4 closed-loop readers), from this checkout
# into init-head/, and from BASE (a worktree of c18ee6b, the paged backfill)
# into init-base/. Template loadtest_initcost (init-cost-seed.sh).
#
#   BASE=/path/to/worktree/at/c18ee6b ./init.sh
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
BASE="${BASE:?set BASE to a worktree at c18ee6b}"
(cd "$LOAD" && npx ts-node --transpile-only init-cost.ts --reps "${REPS:-3}" --load 0,1 --out "$HERE/init-head")
(cd "$BASE/integration-test/load" && npx ts-node --transpile-only init-cost.ts --reps "${REPS:-3}" --load 0,1 --out "$HERE/init-base")
