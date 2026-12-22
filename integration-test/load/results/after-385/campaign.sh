#!/bin/bash
# The whole after-#385 campaign, in order, one run at a time.
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
LOAD="$(cd "$HERE/../.." && pwd)"
cd "$HERE"
echo "== matrix $(date -u +%T)"; ./matrix.sh
echo "== matrix1 $(date -u +%T)"
MODE=1 OUT="$HERE/matrix1" VARIANTS="head $LOAD fallback 1
head $LOAD log 1
head $LOAD log 0" ./matrix.sh
echo "== split $(date -u +%T)"; ./split.sh
echo "== heartbeat $(date -u +%T)"; ./heartbeat.sh
echo "== writecost $(date -u +%T)"; ./writecost.sh
echo "== queue $(date -u +%T)"; (cd "$LOAD" && OUT="$HERE/queue-worker" REPS=2 ./run-queue.sh)
echo "== done $(date -u +%T)"
