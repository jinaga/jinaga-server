#!/bin/bash
# The full measurement matrix. Every run starts from the restored seed.
#
#   1. Scale matrix: R x W x mechanism, closed-loop readers, 100:1 reads:writes.
#   2. Rate sweep, all rates in one run: per-instance latency rows (instances.csv).
#   3. Rate sweep, one rate per run: Postgres CPU per read at that rate, so the
#      log-vs-fallback crossover rate can be read off pg_cpu_ms_per_read.
#
# Results append to $OUT/{runs,instances,statements}.csv. A mechanism whose API
# is not available yet (mechanism.ts exits 3) is recorded in skipped.txt and
# the matrix continues.
#
# Environment: DURATION (60) WARMUP (15) POOL (20) READERS ("10 50 100 250 500")
#   WRITERS ("1 4 16") MECHS ("fallback log") SWEEP_MECHS ("fallback log-forced")
#   RATES ("0.1 0.5 1 2 5 10 20 50") OUT (results/)
#   LOG_INIT_READS / LOG_WINDOW_MS / LOG_EVICT_READS (unset: the server's defaults)
#   SKIP_MATRIX=1 / SKIP_SWEEP=1 / SKIP_RATE_RUNS=1
set -uo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$SCRIPT_DIR"

DURATION="${DURATION:-60}"
WARMUP="${WARMUP:-15}"
POOL="${POOL:-20}"
READERS="${READERS:-10 50 100 250 500}"
WRITERS="${WRITERS:-1 4 16}"
MECHS="${MECHS:-fallback log}"
SWEEP_MECHS="${SWEEP_MECHS:-fallback log-forced}"
RATES="${RATES:-0.1 0.5 1 2 5 10 20 50}"
OUT="${OUT:-$SCRIPT_DIR/results}"
mkdir -p "$OUT"
COMMON=(--duration "$DURATION" --warmup "$WARMUP" --pool "$POOL" --out "$OUT")
[ -n "${LOG_INIT_READS:-}" ] && COMMON+=(--log-init-reads "$LOG_INIT_READS")
[ -n "${LOG_WINDOW_MS:-}" ] && COMMON+=(--log-window-ms "$LOG_WINDOW_MS")
[ -n "${LOG_EVICT_READS:-}" ] && COMMON+=(--log-evict-reads "$LOG_EVICT_READS")

run() {
    ./reset.sh || { echo "reset failed" >&2; exit 1; }
    echo "=== $(date -u +%T) run.ts $*"
    npx ts-node --transpile-only run.ts "$@" "${COMMON[@]}" > "$OUT/last-run.log" 2>&1
    local rc=$?
    if [ $rc -eq 3 ]; then
        echo "$(date -u +%FT%T) skipped (mechanism unavailable): $*" | tee -a "$OUT/skipped.txt"
    elif [ $rc -ne 0 ]; then
        echo "$(date -u +%FT%T) FAILED rc=$rc: $*" | tee -a "$OUT/skipped.txt"
        tail -20 "$OUT/last-run.log" >&2
    else
        grep -E '"(reads_per_s|read_p99_ms|writes_per_s|pg_cpu_s|loadgen_cpu_pct)"' "$OUT/last-run.log" | tr -d '\n'; echo
    fi
}

if [ "${SKIP_MATRIX:-0}" != 1 ]; then
    for mech in $MECHS; do
        for r in $READERS; do
            for w in $WRITERS; do
                run --mode matrix --mechanism "$mech" -R "$r" -W "$w"
            done
        done
    done
fi

if [ "${SKIP_SWEEP:-0}" != 1 ]; then
    rates_csv=$(echo $RATES | tr ' ' ',')
    for mech in $SWEEP_MECHS; do
        run --mode sweep --mechanism "$mech" -W 4 --rates "$rates_csv" --per-rate 2 --label all-rates
    done
fi

if [ "${SKIP_RATE_RUNS:-0}" != 1 ]; then
    # Enough instances at each rate that Postgres CPU is measurable: about 20
    # reads/s per shape, between 2 and 12 instances per shape.
    for mech in $SWEEP_MECHS; do
        for rate in $RATES; do
            n=$(awk -v r="$rate" 'BEGIN { n = int(20 / r + 0.999); if (n < 2) n = 2; if (n > 12) n = 12; print n }')
            run --mode sweep --mechanism "$mech" -W 4 --rates "$rate" --per-rate "$n" --label "rate$rate"
        done
    done
fi
echo "results in $OUT"
