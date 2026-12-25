#!/bin/bash
# The long-poll worker scenario (worker.ts), every cell from the restored
# seed, fallback and log interleaved cell by cell.
#
#   CODE=/path/to/checkout ./run-worker.sh          # phase "cells"
#
# Environment: CODE (this checkout) OUT (results/worker) REPS ("1 2")
#   MECHS ("fallback log-forced") SHAPES ("sitePosts siteLivePosts")
#   KS ("1 2 5 20") PHASES ("cells idle large") TRIGGER (JSON, "{}")
#
# Cells (nominal per-instance write rate, instances, compression, seconds):
#   1/60 s: N 25, compress 10 (a write every 6 s, reconnects every 30 s), 60 s
#   1/10 s: N 25, compress 1, 90 s
#   1/s:    N 10, compress 1, 40 s
# idle:  K 5, N 25, no landing writes: background only, then reconnects
#        every 5 s (reconnect cost)
# large: K 5, the 3 sites with 1000+ posts, 1 write/s each, 45 s
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CODE="${CODE:-$(cd "$SCRIPT_DIR/../.." && pwd)}"
OUT="${OUT:-$SCRIPT_DIR/results/worker}"
REPS="${REPS:-1 2}"
MECHS="${MECHS:-fallback log-forced}"
SHAPES="${SHAPES:-sitePosts siteLivePosts}"
KS="${KS:-1 2 5 20}"
PHASES="${PHASES:-cells idle large}"
if [ -z "${TRIGGER:-}" ]; then TRIGGER="{}"; fi
LABEL="${LABEL:-}"
mkdir -p "$OUT"
cd "$CODE/integration-test/load"

run() {
    "$SCRIPT_DIR/reset.sh" >/dev/null 2>&1 || { echo "reset failed" >&2; exit 1; }
    echo "=== $(date -u +%T) $*"
    timeout 900 npx ts-node --transpile-only worker.ts "$@" --out "$OUT" --trigger "$TRIGGER" > "$OUT/last-run.log" 2>&1
    local rc=$?
    if [ $rc -ne 0 ]; then
        echo "$(date -u +%FT%T) FAILED rc=$rc: $*" | tee -a "$OUT/failed.txt"
        tail -5 "$OUT/last-run.log" >&2
    else
        grep -E '"(store_reads_per_write|merged_frac|pg_cpu_ms_per_write|server_cpu_ms_per_write|deliver_p50|log_ready)"' "$OUT/last-run.log" | tr -d '\n '; echo
    fi
}

for rep in $REPS; do
    if [[ " $PHASES " == *" cells "* ]]; then
        for shape in $SHAPES; do
            for k in $KS; do
                for cell in "0.016667 25 10 60" "0.1 25 1 90" "1 10 1 40"; do
                    set -- $cell
                    for mech in $MECHS; do
                        run -m "$mech" --shape "$shape" -K "$k" -N "$2" --rate "$1" --compress "$3" -d "$4" \
                            --rep "$rep" --seed $((100 + rep)) --label "${LABEL}cell"
                    done
                done
            done
        done
    fi
    if [[ " $PHASES " == *" idle "* ]]; then
        for shape in $SHAPES; do
            for mech in $MECHS; do
                run -m "$mech" --shape "$shape" -K 5 -N 25 --rate 0 --reconnect-s 1e12 -d 45 --rep "$rep" --seed $((100 + rep)) --label "${LABEL}idle-bg"
                run -m "$mech" --shape "$shape" -K 5 -N 25 --rate 0 --reconnect-s 5 -d 45 --rep "$rep" --seed $((100 + rep)) --label "${LABEL}idle-reconnect"
            done
        done
    fi
    if [[ " $PHASES " == *" large "* ]]; then
        for shape in $SHAPES; do
            for mech in $MECHS; do
                run -m "$mech" --shape "$shape" -K 5 -N 3 --history 2000 --rate 1 -d 45 --rep "$rep" --seed $((100 + rep)) --label "${LABEL}large"
                run -m "$mech" --shape "$shape" -K 5 -N 3 --history 50 --rate 1 -d 45 --rep "$rep" --seed $((100 + rep)) --label "${LABEL}small3"
            done
        done
    fi
done
echo "results in $OUT"
