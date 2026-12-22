#!/bin/bash
# The whole after-#385 campaign, in order, one run at a time.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
cd "$HERE"
# As run, it also measured two harness processes sharing the database
# (matrix/, split's "apart") and the listener's heartbeat (heartbeat/), which
# jinaga-server no longer has: it assumes one process per database.
echo "== matrix1 $(date -u +%T)"
VARIANTS="head $LOAD fallback 1
head $LOAD log 1
head $LOAD log 0" ./matrix.sh
echo "== split $(date -u +%T)"; ./split.sh
echo "== writecost $(date -u +%T)"; ./writecost.sh
echo "== queue $(date -u +%T)"; (cd "$LOAD" && OUT="$HERE/queue-worker" REPS=2 ./run-queue.sh)
echo "== done $(date -u +%T)"
