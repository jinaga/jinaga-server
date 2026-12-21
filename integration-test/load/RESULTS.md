# Feed log vs Postgres fallback: results

Measured 2026-12-21 on branch `claude/lucid-euler-834q9k` (feed log of commit
58fcd21 plus init-cost counters). One container, 4 vCPU and 15.7 GB, shared by
PostgreSQL 16.15 and the Node load generator. Seed: 100,082 blog facts
(~119 MB database, fits in `shared_buffers`). Every run starts from the
restored seed; 15 s warm-up, 60 s measured. Raw rows are in `results/`;
`python3 analyze.py` regenerates every table below and `results/summary.json`.

## Conclusions

1. **Per read, the log is cheaper at every rate measured (0.1 to 50 reads/s per
   instance).** It saves 0.42–0.56 ms of Postgres CPU per read on ~50-tuple
   feed instances (0.81 ms at 0.1/s, where background CPU inflates both), and
   0.99 ms on ~360-tuple instances. Postgres CPU per read is measured from
   `/proc` over the whole cluster and includes the write path at 1 write per
   100 reads, the log's append and inverse work included. Read latency is also
   lower at every rate: p50 0.7–1.7 ms against 1.7–4.0 ms, p99 2.4–5.5 against
   5.1–8.8. **No read-cost or read-latency crossover exists in this range.**
2. **The crossover is therefore an amortization threshold.** An init costs
   5.6–6.9 ms of Postgres CPU per feed instance at ~50 tuples (13.4 ms at ~360),
   so a log repays its init after **N\* ≈ 13 reads** (means 10.7–15.1 across
   rates 0.5–50/s; range over repetitions 9–20; 13.6 at the larger history,
   because init cost and per-read saving both grow with history).
3. **Recommended thresholds: `initReads` 30 per `windowMs` 60 000 (0.5 reads/s
   per feed instance), `evictReads` 8 (0.13 reads/s).** Initializing at about
   twice the upper bound of N\* means an instance whose demand persists one
   more window repays its init within that window. The 30:8 gap (≈4×) is the
   hysteresis: for a Poisson reader at exactly the init rate, P(fewer than 8
   reads in a 60 s window) ≈ 5×10⁻⁷, so a log does not flap. Eviction can be lax
   because a logged instance below the init rate still reads cheaper than the
   fallback; what it costs is storage (~0.5 KB per tuple) and writes into it.
   Validated in demand mode (`demand-validate` runs): feed instances read at
   ≥1/s were logged, at ≤0.25/s none, at 0.5/s some (26 of 48 feed instances
   ready in both repetitions). Demand counts per *feed*, so a two-feed
   specification read at 1/s puts 0.5/s on each feed.
4. **The cost that does not amortize is the write path; it is now measured
   per shape (see [Write cost per shape](#write-cost-per-shape)).** A logged
   shape adds 1.0–1.2 ms of Postgres CPU to every save of a fact type its
   inverses pin (3.8 ms for a deletion under `siteLivePosts`), whichever
   instance it lands in; a save that lands in a logged instance adds ~3 ms
   more; and every logged instance adds ~0.3 µs to every save of every type.
   Logging a shape pays when its logged instances together serve about 2
   reads per relevant write (8 per deletion), and an instance pays when it
   serves about 6 reads per write that lands in it. **After write-path fixes
   1 and 2 the shape term is 0.24–0.41 ms (under 1 read per relevant write)
   and the per-instance tax is gone; see
   [After write-path fixes 1 and 2](#after-write-path-fixes-1-and-2).**
5. **Under load (R × W matrix) the log serves 2.4–3.2× the reads at 3–4× lower
   p50**, with 25–45× fewer buffer hits per read, and Postgres CPU per read
   drops 3× at matched write ratio (R=10, W=16: 1.41 → 0.46 ms). The faster
   reads demand 3× the writes at 100:1, and the slower write path cannot
   supply them: the 100:1 ratio holds for the log only at R=10/W=16. In the
   cells where fallback writers keep up, its write p50 is 9–414 ms; the log's
   write p50 is 37–644 ms across the matrix. Throughput for the log is a lower bound: its generator ran at
   90–113% of one core.

## Rate sweep and break-even

Open-loop Poisson readers at one rate per run; 2–12 instances per shape
(sitePosts, siteLivePosts with two feeds, postComments), sized to keep about
20 reads/s per shape; sites nearest 100 posts (`rate5-h1000`: nearest 1000).
`log-forced` pins every instance before warm-up; its init cost is the
Postgres CPU over the pinning (`log_pin_pg_cpu_s`) divided by the inits.
Break-even reads = init CPU / CPU saved per read; [lo, hi] combine the
extremes of the repetitions.


| mech | run label | reps | PG CPU ms/read | PG exec ms/read | read p50 | read p99 | write p50 | write p99 |
|---|---|---|---|---|---|---|---|---|
| fallback | rate0.1 | 2 | 1.82 ±0.028 | 0.565 ±0.021 | 4.04 ±0.021 | 8.82 ±0.24 | 5.24 ±0.23 | 10.8 ±0.46 |
| fallback | rate0.5 | 2 | 1.54 ±0.018 | 0.539 ±0.015 | 2.79 ±0.0075 | 6.89 ±0.16 | 26.6 ±19 | 72.6 ±0.32 |
| fallback | rate1 | 2 | 1.41 ±0.011 | 0.478 ±0.02 | 2.52 ±0.093 | 6.63 ±0.11 | 5.64 ±0.13 | 73.5 ±9.9 |
| fallback | rate2 | 2 | 1.27 ±0.0018 | 0.462 ±1.1e-05 | 2.16 ±0.037 | 6.15 ±0.44 | 6.28 ±1.3 | 76.9 ±3.5 |
| fallback | rate5 | 2 | 1.31 ±0.0072 | 0.45 ±0.015 | 2.28 ±0.055 | 6.12 ±0.093 | 5.12 ±0.2 | 66.3 ±0.61 |
| fallback | rate10 | 2 | 1.27 ±0.049 | 0.423 ±0.0042 | 2.29 ±0.11 | 6.84 ±0.63 | 4.57 ±0.14 | 69.9 ±0.97 |
| fallback | rate20 | 2 | 1.13 ±0.04 | 0.422 ±0.007 | 1.83 ±0.097 | 5.45 ±0.053 | 5.95 ±1 | 62.7 ±2.2 |
| fallback | rate50 | 2 | 1.06 ±0.0036 | 0.419 ±0.007 | 1.67 ±0.009 | 5.09 ±0.087 | 4.68 ±0.042 | 68.4 ±0.85 |
| fallback | rate5-h1000 | 2 | 1.86 ±0.059 | 1.04 ±0.045 | 2.27 ±0.032 | 10.3 ±0.094 | 8.28 ±3.4 | 70 ±6 |
| log-forced | rate0.1 | 2 | 1.01 ±0 | 0.142 ±0.0042 | 1.67 ±0.042 | 5.47 ±0.61 | 22.5 ±1.9 | 23.3 ±1.5 |
| log-forced | rate0.5 | 2 | 0.985 ±0.076 | 0.274 ±0.059 | 1.47 ±0.02 | 3.51 ±0.26 | 20 ±0.088 | 72.9 ±9 |
| log-forced | rate1 | 2 | 0.902 ±0.0051 | 0.297 ±0.0074 | 1.24 ±0.01 | 3.29 ±0.49 | 22.7 ±4.9 | 83.5 ±0.6 |
| log-forced | rate2 | 2 | 0.794 ±0.012 | 0.276 ±0.014 | 0.993 ±0.0075 | 2.67 ±0.31 | 20.9 ±2.8 | 73.4 ±3.3 |
| log-forced | rate5 | 2 | 0.88 ±0.063 | 0.304 ±0.051 | 1.16 ±0.023 | 3.25 ±0.072 | 35.6 ±17 | 79.1 ±6.8 |
| log-forced | rate10 | 2 | 0.812 ±0.028 | 0.263 ±0.015 | 1.07 ±0.028 | 2.8 ±0.16 | 17 ±0.38 | 76.2 ±11 |
| log-forced | rate20 | 2 | 0.692 ±0.03 | 0.232 ±0.026 | 0.841 ±0.014 | 2.63 ±0.074 | 16.8 ±0.31 | 70.3 ±3 |
| log-forced | rate50 | 2 | 0.645 ±0.022 | 0.24 ±0.012 | 0.722 ±0.015 | 2.44 ±0.062 | 15.9 ±0.31 | 71.4 ±0.54 |
| log-forced | rate5-h1000 | 2 | 0.878 ±0.03 | 0.32 ±0.024 | 1.14 ±0.04 | 3.37 ±0.44 | 20.1 ±0.14 | 77.9 ±4.8 |

### Init and break-even

| run label | inits | backfilled | init PG CPU ms/feed | init wall ms/feed | saved ms/read | break-even reads [lo, hi] |
|---|---|---|---|---|---|---|
| rate0.1 | 48 | 2466 | 5.62 | 12.6 | 0.810 | 6.9 [6.7, 7.2] |
| rate0.5 | 48 | 2466 | 5.94 | 13.3 | 0.556 | 10.7 [9.0, 13.1] |
| rate1 | 48 | 2466 | 6.25 | 13.5 | 0.506 | 12.4 [11.2, 13.6] |
| rate2 | 40 | 2154 | 6.12 | 14.0 | 0.478 | 12.8 [12.2, 13.4] |
| rate5 | 16 | 912 | 5.94 | 15.1 | 0.427 | 13.9 [11.3, 17.5] |
| rate10 | 8 | 441 | 6.88 | 19.7 | 0.455 | 15.1 [11.8, 19.8] |
| rate20 | 8 | 441 | 5.62 | 15.6 | 0.436 | 12.9 [9.9, 17.1] |
| rate50 | 8 | 441 | 6.25 | 16.0 | 0.417 | 15.0 [11.3, 19.1] |
| rate5-h1000 | 16 | 5778 | 13.44 | 24.0 | 0.987 | 13.6 [12.2, 15.3] |

"PG exec" is `pg_stat_statements` execution time, which includes lock waits;
it agrees in direction. Write p99 is ~70 ms in both mechanisms, so the tail is
not specific to the log; the log moves the median.

## Matrix: R closed-loop readers × W writers

100 feed instances cycling the three shapes, readers assigned by Zipf(1.0),
no think time, 2% churn to new clients that read from an empty bookmark.
`log` is demand mode with the thresholds above; every instance that had a
reader was initialized during warm-up (`log fallback reads` = 0 in every
window). Means of 2 repetitions; ± is half the range.


| mech | R | W | reps | reads/s | ratio | read p50 | p95 | p99 | write p50 | write p99 | PG CPU ms/read | gen CPU % | ev-loop p99 | log reads | fallback reads | ready |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| fallback | 10 | 1 | 2 | 1856 ±73 | 100 ±0.05 | 4.36 ±0.21 | 12.6 ±0.25 | 20.3 ±0.54 | 9.4 ±0.31 | 99 ±1.7 | 1.36 ±0.073 | 62.5 ±1.8 | 14.2 ±0.11 | – | – | – |
| fallback | 10 | 4 | 2 | 1804 ±63 | 100 ±0.05 | 4.45 ±0.17 | 13 ±0.33 | 21.2 ±0.8 | 12.2 ±0.9 | 137 ±12 | 1.39 ±0.064 | 63.1 ±0.8 | 14.3 ±0.18 | – | – | – |
| fallback | 10 | 16 | 2 | 1795 ±60 | 100 ±0.05 | 4.41 ±0.16 | 13.3 ±0.26 | 21.8 ±0.83 | 13.1 ±0.2 | 145 ±13 | 1.41 ±0.056 | 62.2 ±0.95 | 14.3 ±0.005 | – | – | – |
| fallback | 50 | 1 | 2 | 1942 ±17 | 100 ±0 | 24.2 ±0.12 | 40.3 ±0.68 | 50.8 ±1.1 | 25.6 ±0.3 | 139 ±0.85 | 1.35 ±5e-05 | 55 ±0.9 | 16.2 ±0.075 | – | – | – |
| fallback | 50 | 4 | 2 | 2116 ±1.9e+02 | 100 ±0.15 | 22.3 ±2 | 38.7 ±2.8 | 49.5 ±3.8 | 44.4 ±0.32 | 223 ±31 | 1.27 ±0.12 | 56 ±0.65 | 16 ±0.17 | – | – | – |
| fallback | 50 | 16 | 2 | 2098 ±10 | 100 ±0.1 | 22.3 ±0.072 | 39.2 ±0.35 | 50.6 ±0.7 | 66.2 ±1.1 | 308 ±10 | 1.3 ±0.0037 | 56.2 ±0.35 | 16 ±0.065 | – | – | – |
| fallback | 100 | 1 | 2 | 2662 ±98 | 142 ±2.8 | 36.5 ±1.3 | 52.9 ±1.8 | 62.6 ±2.2 | 32.6 ±0.11 | 141 ±5.1 | 0.953 ±0.043 | 59.3 ±0.7 | 16 ±0.12 | – | – | – |
| fallback | 100 | 4 | 2 | 2606 ±45 | 100 ±0.25 | 37.1 ±0.73 | 55.3 ±0.76 | 67.3 ±1 | 136 ±3.4 | 369 ±9.1 | 1.06 ±0.015 | 61.2 ±1 | 16 ±0.045 | – | – | – |
| fallback | 100 | 16 | 2 | 2676 ±48 | 99.8 ±0.15 | 36.4 ±0.71 | 53.2 ±1 | 63.8 ±1.2 | 179 ±14 | 523 ±13 | 1.01 ±0.022 | 61.6 ±1 | 16.1 ±0.03 | – | – | – |
| fallback | 250 | 1 | 2 | 3463 ±1.2e+02 | 246 ±5 | 71.4 ±2.4 | 92.7 ±3 | 104 ±3.1 | 51.6 ±1.6 | 149 ±0.15 | 0.722 ±0.012 | 57.5 ±0.05 | 16.2 ±0.17 | – | – | – |
| fallback | 250 | 4 | 2 | 3853 ±3.2e+02 | 149 ±1.9 | 64.3 ±5.2 | 87.1 ±7.8 | 100 ±8.1 | 144 ±12 | 361 ±41 | 0.723 ±0.055 | 59.1 ±0.7 | 16.6 ±0.45 | – | – | – |
| fallback | 250 | 16 | 2 | 3274 ±1e+02 | 100 ±0.4 | 76.2 ±2.5 | 98.5 ±1 | 111 ±1.2 | 414 ±25 | 742 ±6 | 0.799 ±0.021 | 58.8 ±0.05 | 15.5 ±0.32 | – | – | – |
| fallback | 500 | 1 | 2 | 5009 ±6.7e+02 | 424 ±5.5 | 101 ±14 | 125 ±15 | 137 ±15 | 70.3 ±8.2 | 161 ±14 | 0.495 ±0.081 | 58.1 ±0.15 | 17.2 ±0.26 | – | – | – |
| fallback | 500 | 4 | 2 | 5112 ±1.2e+02 | 240 ±3.3 | 97.6 ±2.2 | 125 ±2.3 | 141 ±3.9 | 183 ±4.3 | 403 ±3.2 | 0.536 ±0.019 | 60.2 ±1 | 18.6 ±0.04 | – | – | – |
| fallback | 500 | 16 | 2 | 4344 ±29 | 140 ±3.2 | 115 ±0.44 | 141 ±1.7 | 153 ±2.1 | 511 ±5.6 | 873 ±14 | 0.586 ±0.0081 | 59.5 ±0.75 | 15.9 ±0.025 | – | – | – |
| log | 10 | 1 | 2 | 5874 ±5.6e+02 | 264 ±7.4 | 1.07 ±0.11 | 3.42 ±0.15 | 5.33 ±0.22 | 37.3 ±3.3 | 116 ±3.6 | 0.328 ±0.028 | 102 ±1.5 | 14.3 ±0.13 | 3.217e+05 ±3.1e+04 | 0 ±0 | 13 ±0 |
| log | 10 | 4 | 2 | 4796 ±2.2e+02 | 125 ±2 | 1.26 ±0.072 | 4.09 ±0.092 | 6.55 ±0.056 | 99 ±3.8 | 254 ±0.6 | 0.431 ±0.017 | 94.7 ±1.5 | 15.3 ±0.1 | 2.634e+05 ±1.2e+04 | 0 ±0 | 13 ±0 |
| log | 10 | 16 | 2 | 4496 ±3e+02 | 98.2 ±0.25 | 1.56 ±0.065 | 4.63 ±0.094 | 7.15 ±0.083 | 279 ±12 | 531 ±2.4 | 0.461 ±0.032 | 94.6 ±2.4 | 14.9 ±0.2 | 2.467e+05 ±1.6e+04 | 0 ±0 | 13 ±0 |
| log | 50 | 1 | 2 | 5466 ±1.6e+02 | 741 ±2.9 | 6.17 ±0.23 | 11 ±0.23 | 14.1 ±0.22 | 137 ±3.9 | 216 ±2.6 | 0.274 ±0.0053 | 92.5 ±0.55 | 17.7 ±0.05 | 2.271e+05 ±6.5e+03 | 0 ±0 | 44 ±0 |
| log | 50 | 4 | 2 | 6329 ±3.4e+02 | 259 ±3.6 | 5.64 ±0.35 | 11.4 ±0.32 | 14.9 ±0.26 | 154 ±7.3 | 327 ±22 | 0.293 ±0.01 | 106 ±1.7 | 17.4 ±0.035 | 2.618e+05 ±1.4e+04 | 0 ±0 | 44 ±0 |
| log | 50 | 16 | 2 | 5314 ±4.4e+02 | 128 ±6.6 | 8.5 ±0.71 | 15 ±0.94 | 18.7 ±1.1 | 382 ±14 | 659 ±24 | 0.376 ±0.028 | 101 ±2.4 | 15.9 ±0.28 | 2.194e+05 ±1.8e+04 | 0 ±0 | 44 ±0 |
| log | 100 | 1 | 2 | 6603 ±75 | 1.22e+03 ±18 | 12 ±0.099 | 18.5 ±0.3 | 22.2 ±0.5 | 192 ±1.2 | 273 ±6.2 | 0.221 ±0.0019 | 89.9 ±0.85 | 18.1 ±0.07 | 2.208e+05 ±2.8e+03 | 0 ±0 | 66 ±0 |
| log | 100 | 4 | 2 | 8479 ±8e+02 | 407 ±8.3 | 9.75 ±0.98 | 16.4 ±1.3 | 20.3 ±1.4 | 185 ±14 | 367 ±24 | 0.229 ±0.02 | 104 ±1.3 | 17.5 ±0.56 | 2.798e+05 ±2.6e+04 | 0 ±0 | 66 ±0 |
| log | 100 | 16 | 2 | 7308 ±5.5e+02 | 210 ±8.4 | 12.9 ±0.95 | 20.4 ±1.2 | 24.7 ±1.2 | 454 ±16 | 768 ±17 | 0.281 ±0.02 | 98.8 ±0.05 | 15.5 ±0.36 | 2.413e+05 ±1.8e+04 | 0 ±0 | 66 ±0 |
| log | 250 | 1 | 2 | 8359 ±1.9e+02 | 2.46e+03 ±40 | 26.3 ±0.55 | 35.9 ±1 | 41.2 ±0.66 | 320 ±9.8 | 445 ±14 | 0.156 ±0.003 | 94.7 ±0.9 | 19.8 ±0.36 | 1.898e+05 ±3.7e+03 | 0 ±0 | 100 ±0 |
| log | 250 | 4 | 2 | 9346 ±3e+02 | 686 ±2.8 | 23.9 ±0.86 | 34.6 ±0.75 | 40.6 ±1 | 303 ±12 | 490 ±18 | 0.175 ±0.0053 | 105 ±0.2 | 19.1 ±0.5 | 2.092e+05 ±6.8e+03 | 0 ±0 | 100 ±0 |
| log | 250 | 16 | 2 | 9167 ±3.7e+02 | 320 ±1.6 | 26.2 ±1.3 | 36.3 ±0.87 | 43.9 ±0.38 | 552 ±28 | 929 ±26 | 0.208 ±0.0062 | 107 ±0.75 | 17.2 ±0.095 | 2.006e+05 ±8.6e+03 | 0 ±0 | 100 ±0 |
| log | 500 | 1 | 2 | 1.057e+04 ±2.4e+02 | 4.63e+03 ±5.7 | 43.1 ±1.1 | 56.4 ±0.39 | 64.9 ±0.42 | 483 ±13 | 637 ±13 | 0.109 ±0.0012 | 101 ±0.3 | 22.9 ±0.065 | 1.545e+05 ±3.7e+03 | 0 ±0 | 114 ±0 |
| log | 500 | 4 | 2 | 1.185e+04 ±7.1e+02 | 1.18e+03 ±0.95 | 38.5 ±2.6 | 53.2 ±2.9 | 62.2 ±1.6 | 431 ±25 | 620 ±33 | 0.118 ±0.0042 | 106 ±0 | 22.1 ±0.57 | 1.724e+05 ±1e+04 | 0 ±0 | 114 ±0 |
| log | 500 | 16 | 2 | 1.291e+04 ±48 | 524 ±8 | 36.7 ±0.027 | 52.6 ±0.25 | 62.3 ±0.11 | 644 ±17 | 1.06e+03 ±21 | 0.138 ±0.0011 | 113 ±0.35 | 18.8 ±0.01 | 1.814e+05 ±3.7e+02 | 0 ±0 | 114 ±0 |

Further per-cell values (`results/summary.json`): buffer hits per read
fallback 395–1168, log 8–48; log tables 4.9–9.6 MB holding 9.0k–18.0k
backfilled tuples (13–114 inits, all in warm-up); init wall time under load
88 ms (R=10) to 330 ms (R=500) per instance, against 13–20 ms idle.

### Where the 100:1 ratio broke

- Fallback: holds to R=50 at W=1 and to R=100 at W≥4; at R=250 only W=16; at
  R=500 never (140 at W=16). Writers queue behind readers for the pool (20)
  and serialize on the save lock.
- Log: holds only at R=10/W=16 (98); 125–4630 elsewhere. Reads are 3× faster
  and each save is slower, so writers fall behind sooner. Cells with ratio >
  100 under-count write CPU per read and overstate read throughput relative
  to a true 100:1 workload; compare CPU per read at matched ratio.

### Generator saturation control

Four cells were rerun as two harness processes (R/2, W/2, pool 10 each, so
the same 20 connections; labels `probe-2proc-*`):

| cell | 1 process reads/s | 2 processes reads/s | change |
|---|---|---|---|
| log R=100 W=4 | 8479 | 9136 | +8% |
| log R=250 W=16 | 9167 | 10572 | +15% |
| fallback R=100 W=4 | 2606 | 3223 | +24% |
| fallback R=250 W=16 | 3274 | 3295 | +1% |

The fallback was never generator-bound (gen CPU 55–63%); its +24% is within
the spread between instance sets drawn by different seeds. The log gains
8–15%, so its matrix throughput is understated by about that much. The
binding limit is the container: Postgres used 2.2–2.7 cores and the
generator up to 1.3.

## Confounders and limits

- **Shared CPU.** Postgres and the generator share 4 vCPU. Closed-loop
  throughput is the container's capacity, not Postgres's; latency at higher R
  is mostly queueing (Little's law: R / throughput).
- **Warm cache.** The database fits in `shared_buffers`; blocks read from disk
  are ~0. A store larger than memory would raise the fallback's per-read cost
  (it touches 25–45× more buffers) more than the log's.
- **Single-process demand.** Demand is counted per process. N replicator
  processes each see 1/N of an instance's reads, so the effective threshold is
  N × `initReads`.
- **CPU accounting.** `/proc` CPU ticks are 10 ms, so a pin of 8 instances
  (~50 ms) carries ±20% quantization; the sweep's low-rate runs (≈4 reads/s
  total at 0.1/s) are dominated by background CPU, which is why both curves
  fall with rate.
- **Two repetitions.** Spreads are half-ranges of two runs, not confidence
  intervals.
- **History.** Two sizes measured (~50 and ~360 tuples per feed instance). The
  break-even count did not move between them; larger histories were not tested.
- **Write path.** Isolated in [Write cost per shape](#write-cost-per-shape),
  without readers. Under read load the log's write latency rose further (p50
  16–36 ms) than the isolated cost explains (+2–8 ms); a likely cause is that
  a save with the log takes 5–7 pooled connections in sequence instead of
  one, each queued behind readers. Measured since: see
  [Pool use by a logged save](#pool-use-by-a-logged-save).

## Write cost per shape

Measured 2026-12-21 with `writecost.ts` (`run-writecost.sh`): no readers,
W closed-loop writers saving one fact type at a time, 2 s warm-up and 10 s
measured per segment, every process from the restored seed. Configurations:
log disabled; log enabled with no instance; each shape alone and all three
together with k ∈ {1, 10, 100, all} instances logged (every feed of the shape;
k = 1000 too for `postComments`; "all" is 300 sites or 20,000 posts); W ∈ {1,
4, 16}; 2 repetitions. Write targets are uniform over the population (a site
for a post, a post for a comment or title, a live post for a deletion), so a
fraction k/N of the relevant saves lands in a logged instance.

Instrumentation: `FeedLogController.stats().write` (new) times each part of
`afterSave` and counts its statements: the logged-instance lookup, the
fact-id query, the inverse queries per shape, and the remove, reserve, insert
and resolve transactions. Timers run inside `afterSave` only, so nothing runs
with the log disabled. Postgres CPU per save is `/proc` over the cluster net of
its idle rate; `pg_stat_statements` (with `track_planning` on for the load
database) gives exec and plan time by statement category.
`python3 analyze-writecost.py` regenerates every table here and
`results/writecost-summary.json`. Raw rows: `results/writecost.csv`,
`results/writecost-statements.csv`.

Relevant types (the pin types of a shape's inverses): `sitePosts` → post;
`siteLivePosts` → post and deletion (both feeds); `postComments` → comment.
Title saves are relevant to none.

### Findings

1. **The cost has three parts, and only one is per shape.**
   - *Per shape, per relevant save* (c_S): the fact-id query (~0.55 ms wall,
     shared by all shapes a save touches) and one inverse query per relevant
     inverse (0.75 ms wall each; 1.8 ms each for the two deletion inverses of
     `siteLivePosts`). Flat in k from 1 to 300 (inverse 0.73–0.88 ms for
     posts). **c_S = 1.00 [0.80, 1.20] ms of Postgres CPU per post for
     `sitePosts`, 1.21 [1.04, 1.39] per post and 3.79 [3.54, 4.04] per
     deletion for `siteLivePosts`, 0.96 [0.65, 1.26] per comment for
     `postComments`.**
   - *Per hit*: a relevant save that lands in a logged instance runs reserve,
     insert and resolve, three transactions of ~16 statements: **2.8–3.4 ms of
     Postgres CPU per hit** (both estimates agree: k=all − k=1 by `/proc`, and
     the append statements alone by the model below), +4.3–4.8 ms wall.
   - *Per logged instance, on every save*: the lookup has no index on
     `fact_types`, so it scans every instance row and returns every instance of
     the relevant shapes. **0.31 µs of Postgres CPU per logged feed instance
     per save of any type** (irrelevant post/deletion saves, up to 20,000
     instances); for relevant saves it also ships and maps those rows: 34 ms
     lookup + 15 ms JavaScript per comment at 20,000 logged `postComments`.
2. **Planning dominates.** The inverse and fact-id statements spend 87–96% of
   their Postgres time planning (each runs as an unnamed statement): for a
   deletion under `siteLivePosts`, 2.33 ms of which 96% is plan. Execution is
   0.03–0.06 ms.
3. **Shapes add.** All three logged together cost, per post at k=1, 1.70 ms
   against 2.27 for the sum of each alone less the shared lookup; the
   difference is the fact-id query, which runs once per save however many
   shapes. The inverse parts add exactly (1.49 ms wall against 0.73 + 0.79).
4. **Latency.** At W=1 a relevant save gains its `afterSave` wall time: +1.7
   to +1.8 ms per post (p50 2.8 → 5.2 ms at k=10), +4.4 to +4.8 ms per
   deletion, plus ~4.5 ms per hit. At W ≥ 4 it disappears into the queue for
   the save lock: `afterSave` runs after commit, outside the lock, and post
   throughput at k=10 rose (425 → 472–506 saves/s at W=4) while p50 held or
   fell. Postgres CPU per save does not depend on W (post 1.07–1.44 ms at
   k=10 for W 1–16).
5. **Fact types with two or more predecessors cost ~50 ms to save with the log
   off** (comment 50.7, title 48.5 ms of Postgres CPU; post 1.65). The insert
   CTE's plan sequentially scans `fact` twice when it has more than one edge
   row (auto_explain). This is independent of the log and grows with the
   fact table; it also makes `/proc` deltas for comment and title saves
   unusable (±2–6 ms noise, and a smaller table in log runs, which save fewer
   posts before those segments). Comment costs therefore come from the model.

Model, for comment saves: Δ CPU per save = `pg_stat_statements` exec + plan of
the log's statements + β × the log's statement count. Fitted on the 72
post/deletion segments at W=1: **β = 0.138 ms per statement, rmse 0.28 ms**.
β is what each statement costs outside pss: parse, analyze, protocol,
transaction bookkeeping.

### Breakdown, W=1 (relevant saves; means of 2 reps, wall ms per save unless noted)

| shapes | k | type | Δ PG CPU ms | afterSave | lookup | fact ids | inverse | reserve+insert+resolve | remove | JS | lookup rows |
|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 0 | post | 0.08 | 0.27 | 0.27 | – | – | – | – | 0.01 | 0 |
| sitePosts | 1 | post | 1.08 | 1.69 | 0.32 | 0.52 | 0.73 | 0.01 | – | 0.10 | 1 |
| sitePosts | all (300) | post | 4.15 | 7.68 | 0.99 | 0.68 | 0.88 | 4.76 | – | 0.36 | 300 |
| siteLivePosts | 1 | post | 1.29 | 1.81 | 0.34 | 0.55 | 0.79 | 0.01 | – | 0.11 | 1 |
| siteLivePosts | 1 | deletion | 4.00 | 4.78 | 0.37 | 0.59 | 3.62 | 0.01 | – | 0.19 | 2 |
| siteLivePosts | all (300) | deletion | 8.09 | 13.53 | 1.93 | 0.75 | 3.72 | 4.69 | 1.58 | 0.87 | 601 |
| postComments | 1 | comment | 0.96 (model) | 2.27 | 0.48 | 0.70 | 0.90 | – | – | 0.19 | 1 |
| postComments | all (20k) | comment | 30.5 ±5.9 | 60.0 | 33.9 | 2.72 | 2.37 | 5.98 | – | 15.1 | 19,983 |
| all three | 1 | post | 1.70 | 2.56 | 0.33 | 0.53 | 1.49 | 0.02 | – | 0.18 | 2 |
| all three | all | post | 14.9 | 19.7 | 10.5 | 0.74 | 1.84 | 5.87 | – | 0.74 | 601 |

Irrelevant saves pay the lookup only: 0.27 ms wall and 0.08–0.21 ms CPU with
no instance; post and deletion saves with 20,000 `postComments` instances
logged cost +6.1 and +6.5 ms CPU (lookup 6.4 ms), titles +7.7 ms wall.

### Cost versus k (W=1, Δ Postgres CPU ms per relevant save)

| shape, type | k=1 | 10 | 100 | all | appended per save at all |
|---|---|---|---|---|---|
| sitePosts, post | 1.08 ±0.20 | 1.44 ±0.03 | 2.35 ±0.13 | 4.15 ±0.12 | 1.00 |
| siteLivePosts, post | 1.29 ±0.17 | 1.22 ±0.06 | 2.03 ±0.37 | 4.03 ±0.01 | 1.00 |
| siteLivePosts, deletion | 4.00 ±0.25 | 3.50 ±0.50 | 5.44 ±0.54 | 8.09 ±0.27 | 1.00 |
| all three, post | 1.70 ±0.10 | 2.10 ±0.09 | 3.17 ±0.36 | 14.9 ±0.34 | 2.00 |

Growth with k is the hit fraction (k/300) times ~3 ms, plus the lookup. **The
cost is per shape in the sense the earlier finding meant**: a shape with one
logged instance already makes every relevant save pay c_S. It is not flat in
k: appends grow with the share of relevant writes that land in logged
instances, and the lookup with the number of logged instances.

### Thresholds

With s = CPU saved per read by a logged instance (0.48 [0.42, 0.56] ms, from
the rate sweep), init I ≈ 6 ms per feed instance, a ≈ 3 ms per hit and
τ ≈ 0.31 µs per logged instance per save:

- **Per shape.** Logging any instance of S pays when Σ over its logged
  instances of r_i × s > Σ over its relevant types of w_t × c_S,t, i.e. when
  the logged instances together serve **ρ_S = c_S / s reads per relevant
  write**:

  | shape | relevant type | c_S ms CPU | ρ_S reads per relevant write [lo, hi] | wall per relevant save (W=1) |
  |---|---|---|---|---|
  | sitePosts | post | 1.00 | 2.1 [1.4, 2.9] | 1.4 ms |
  | siteLivePosts | post | 1.21 | 2.5 [1.9, 3.3] | 1.5 ms |
  | siteLivePosts | deletion | 3.79 | 7.9 [6.3, 9.6] | 4.5 ms |
  | postComments | comment | 0.96 | 2.0 [1.2, 3.0] | 1.8 ms |

  [lo, hi] combines the extremes of c_S over repetitions (± the model's rmse
  for comments) with the range of s.
- **Per instance**, given its shape is logged: an instance pays when
  r_i × s > I / lifetime + w_i × a + τ × W_total, where w_i is the rate of
  relevant saves that land in it and W_total the rate of all saves: **r_i ≥
  0.5/s (the existing demand threshold) and r_i ≥ 6.3 [5.0, 8.1] × w_i and
  r_i ≥ W_total / 1,500**.

**Against the 100:1 workload.** Reads are 100× writes overall, so a shape
whose logged instances receive a fraction g of all reads and whose relevant
types are a fraction f of all writes pays when 100 g / f > ρ_S, i.e. g/f >
0.02 (posts, comments) or 0.08 (deletions under a negative shape). In the
matrix workload of this study (two thirds of reads on the site shapes, and
about half of all writes are posts or deletions of those sites) g/f ≈ 1: the
log pays by ~12–50× on CPU. Per instance, writes
followed readers, so r_i/w_i ≈ 100 ≫ 6.3. A shape fails the rule only when
its writes are spread over many instances and its reads concentrated on a few,
or when its write rate exceeds its read rate. The instance term matters only
at high write rates: at 1,000 saves/s an instance needs 0.67 reads/s, above
the demand threshold.

Uncertainty: c_S for posts is measured to ±0.2 ms (2 reps); comments rest on
the model (rmse 0.28 ms); s is from ~50-tuple instances and grows with
history (0.99 ms at ~360 tuples), which lowers ρ_S for larger instances; the
lookup tax is fitted through 16 points of which the largest (20,000 instances)
dominates; all on a warm cache with 4 shared vCPU.

### Recommended write-path fixes

Fixes 1 and 2 are implemented and remeasured in
[After write-path fixes 1 and 2](#after-write-path-fixes-1-and-2); fix 3 is not.

1. **Prepare the inverse and fact-id statements** (named statements, as the
   read path's `feedStatements` mode already does). Planning is 87–96% of
   their Postgres time. Estimated effect: c_S per post 1.0 → ~0.5 ms, per
   deletion 3.8 → ~1.4 ms, so ρ_S ≈ 1 and ≈ 3.
2. **Look up instances by the givens the inverse produced, not by fact
   type.** Run the inverse first, then fetch only the matched instances by
   `instance_key` (indexed); skip the lookup entirely for a type no logged
   shape pins (an in-process set of logged shapes, or a GIN index on
   `fact_types`). Removes τ (6.4 ms per save at 20,000 instances) and the
   49 ms per relevant save at 20,000 `postComments` instances.
3. **Fold reserve, insert and resolve into one transaction or one function
   call.** ~16 statements × β ≈ 2.2 ms of the ~3 ms per hit is per-statement
   overhead; 4–5 statements would bring a hit to ~1 ms (a ≈ 1, instance ratio
   ≈ 2). The separate reservation transaction exists for concurrent appends
   (#158 §5); since saves are already serialized by the save lock, holding the
   instance row across the insert costs little, but this changes the protocol
   and needs its own proof.

With all three, the shape term becomes ~1 read per relevant write and the
instance term ~2 reads per landed write, and the binding threshold is again
the init's amortization.

## After write-path fixes 1 and 2

Measured 2026-12-21, same container, harness and method as above (write-cost
grid: 19 configurations × W ∈ {1, 4, 16} × 4 types, 2 reps, restored seed
before every process; matrix: R ∈ {10, 100, 500} × W ∈ {1, 16} × {fallback,
log}, 60 s after 15 s warm-up, 2 reps, `initReads` 30 / `windowMs` 60 000 /
`evictReads` 8). Raw rows: `results/after-fixes-1-2/`; the code before the
fixes (commit 2874141) was rerun on the matrix's log cells in the same session
with the new pool counters: `results/before-fixes-pool-probe/`.
`python3 analyze-writecost.py results/after-fixes-1-2` regenerates the
write-cost tables.

### What changed

1. **Named statements.** The inverse queries, the fact-id query and the new
   instance lookup are sent as named statements (`flog_<sha1 of the text>`),
   as the read path's feed statements are, and unnamed under
   `feedStatements: "unnamed"`. The SQL is unchanged. There is one name per
   (shape, inverse), plus the fact-id and lookup statements, so the number
   per connection is bounded by the logged shapes. PostgreSQL switched every
   inverse and fact-id statement to a cached generic plan: `pg_stat_statements`
   records 0 plans per save for them (before: one per call, 87–96% of their
   time). The lookup by `instance_key = ANY($1)` is still custom-planned on
   each call (~0.04 ms), because its generic plan's row estimate is worse.
2. **Only the instances an inverse names.** `afterSave` keeps an in-process
   set of logged shapes (a reference count per shape of its instances that
   are initializing or ready). A save whose types no logged shape's inverses
   pin sends no statement. Otherwise it runs those shapes' inverses first,
   computes the instance key of each returned row from its givens, and reads
   `feed_log_instance` by `instance_key` (the existing unique index) for those
   keys only; the fact-id query runs only when a row named a logged instance.
   No index was needed.

**Multi-process caveat.** The set is per process, so a save committed by
another process sharing the database is not appended to this process's logs
(before, every process found every log in `feed_log_instance`). A deployment
with the log enabled must save through one process until the set of logged
shapes is shared through the database.

**The backfill race still holds.** A shape enters the set synchronously in
`startInitialize`, before step 1's `INSERT` is sent, and leaves it only after
the instance's eviction has committed (or its initialization failed and its
row was evicted). A save that commits after the backfill snapshot reads the
set after that commit, hence after step 1 committed, hence after the shape
entered the set; it runs the shape's inverse and looks up the instance in a
statement that starts after step 1 committed, so it sees the row and appends.
The argument in `PostgresFeedLog.initialize` is updated. Evidence: the
integration test "backfills while writers save, with no tuple lost or
doubled" fails 3 of 3 runs when the shape is added to the set only once the
log is ready (a mutant), and passes with the shape added before step 1.

Tests: all eight tests in `integration-test/jinaga-test/feed-log.test.js`
(the seven that existed and one new) pass against PostgreSQL 16, in 5
consecutive runs. A new one, "reads only the logged instances a save's
inverses name, and none for a type no logged shape pins", logs four sites and
saves a post with its title into one: the lookup returns 1 row (before the
fix: 9, every non-evicted instance of the post and title types in the
database), and a save of a site sends no lookup (before: 1). `npm run build`
and `npm test` pass.

### Write cost, before → after (W=1, Postgres CPU per relevant save, means of 2 reps)

| shape | relevant type | c_S before | c_S after [lo, hi] | ρ_S before | ρ_S after [lo, hi] | afterSave wall per relevant save, before → after |
|---|---|---|---|---|---|---|
| sitePosts | post | 1.00 | 0.33 [0.27, 0.38] | 2.1 | 0.7 [0.5, 0.9] | 1.69 → 0.65 ms |
| siteLivePosts | post | 1.21 | 0.24 [0.19, 0.28] | 2.5 | 0.5 [0.3, 0.7] | 1.81 → 0.62 ms |
| siteLivePosts | deletion | 3.79 | 0.41 [0.40, 0.42] | 7.9 | 0.9 [0.7, 1.0] | 4.78 → 0.89 ms |
| postComments | comment (model) | 0.96 | 0.32 [0.07, 0.58] | 2.0 | 0.7 [0.1, 1.4] | 2.27 → 1.25 ms |

c_S is now Δ CPU at k=1 against the log disabled: with no logged instance an
enabled log sends nothing, so nothing is subtracted (before, the lookup every
save paid was subtracted and counted as a separate tax). The lookup is now
inside c_S. ρ_S = c_S / 0.48 [0.42, 0.56] ms saved per read; [lo, hi] combine
the repetitions' extremes with the range of s (comments: ± the model's rmse,
β = 0.113 ms per statement, rmse 0.25 ms, refitted on the 72 post/deletion
segments of these runs). Where the wall time went for a post at k=1: lookup
0.19 ms, inverse 0.32 ms (0.73 before), fact ids 0 (0.52 before, now only on
a hit), JavaScript 0.12 ms. In Postgres the inverse costs 0.043 ms per post
(0.378 before) and the two deletion inverses 0.084 ms (2.33 before).

**Per hit** (a relevant save landing in a logged instance; fix 3 not done):
2.2–3.5 ms of Postgres CPU by `/proc` (k=all − k=1), 2.4–3.0 by the
statement model; before 2.8–3.4. About 4–5 ms of wall at W=1.

**The per-instance term is gone.** Saves of a type no logged shape pins send
no statement: the fitted tax is 0.013 µs per logged feed instance per save
(before 0.31 µs), i.e. zero within noise; a post saved with 20,000
`postComments` instances logged costs +0.15–0.35 ms CPU over the disabled log
whatever the number of instances (before +6.1 ms), and `afterSave` takes 0.01
ms. For relevant saves the lookup reads only the named instance: at 20,000
logged `postComments` instances a comment's `afterSave` takes 6.05 ms (before
60.0), its lookup 0.50 ms (before 33.9; 0.38 ms at k=1) and its JavaScript
0.29 ms (before 15.1). What still grows with k is the share of saves that
land in a logged instance (appended per save k/N), times the per-hit cost:

| shape, type | k=1 | 10 | 100 | all | appended per save at all |
|---|---|---|---|---|---|
| sitePosts, post | 0.33 ±0.05 (1.08) | 0.44 ±0.25 (1.44) | 1.11 ±0.33 (2.35) | 2.54 ±0.41 (4.15) | 1.00 |
| siteLivePosts, post | 0.24 ±0.04 (1.29) | 0.54 ±0.06 (1.22) | 1.22 ±0.13 (2.03) | 3.40 ±0.01 (4.03) | 1.00 |
| siteLivePosts, deletion | 0.41 ±0.01 (4.00) | 0.59 ±0.04 (3.50) | 1.67 ±0.38 (5.44) | 3.87 ±0.00 (8.09) | 1.00 |
| all three, post | 0.50 ±0.12 (1.70) | 0.74 ±0.03 (2.10) | 1.72 ±0.50 (3.17) | 3.15 ±0.05 (14.9) | 2.00 |

Δ Postgres CPU ms per relevant save at W=1, after (before). Comment and
title saves cost ~45 ms with the log off (the two-predecessor insert plan,
finding 5 above), so their `/proc` deltas (±2–8 ms) remain unusable; comments
use the model.

**Writers.** At W ≥ 4 the cost still disappears into the save lock's queue:
at k=10, post throughput 452 → 427–462 saves/s at W=4 and 377 → 402–444 at
W=16, deletions 419 → 484 and 380 → 441. At W=1 a relevant save gains ~0.9–1.3
ms of p50 (2.4 → 3.3–3.6 ms; before +2.4 to +4.7 ms).

### End to end: the matrix

| cell | mech | reads/s | ratio | write p50 ms | write p99 ms | PG CPU ms/read | conns per save | pool wait ms per save | afterSave ms (conns, pool wait) |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | fallback | 1649 ±79 | 100 | 10.1 | 111 | 1.5 | 1.0 | 0.02 | – |
| R=10 W=1 | log, before | 5020 ±164 | 261 | 42.8 | 129 | 0.361 | 6.7 | 0.06 | 22.0 |
| R=10 W=1 | log, after | 5046 ±110 | 253 | 41.1 | 127 | 0.352 | 6.4 | 0.05 | 20.1 (5.4, 0.08) |
| R=10 W=16 | fallback | 1591 ±54 | 100 | 13.3 | 155 | 1.6 | 1.0 | 0.02 | – |
| R=10 W=16 | log, before | 4077 ±123 | 98.5 | 323 | 637 | 0.499 | 6.7 | 4.1 | 28.6 |
| R=10 W=16 | log, after | 4283 ±2 | 98.5 | 305 ±25 | 657 | 0.467 | 6.5 | 4.0 | 24.4 (5.5, 3.5) |
| R=100 W=1 | fallback | 2438 ±98 | 134 | 33.7 | 151 | 1.0 | 1.0 | 12.3 | – |
| R=100 W=1 | log, before | 6276 ±75 | 1190 | 196 | 310 | 0.223 | 6.6 | 42.4 | 120 |
| R=100 W=1 | log, after | 6235 ±292 | 1144 | 193 | 309 | 0.222 | 6.3 | 40.2 | 115 (5.3, 34.2) |
| R=100 W=16 | fallback | 2577 ±59 | 100 | 186 | 527 | 1.1 | 1.0 | 13.9 | – |
| R=100 W=16 | log, before | 6436 ±168 | 204 | 501 | 833 | 0.308 | 6.7 | 86.2 | 105 |
| R=100 W=16 | log, after | 6715 ±193 | 210 | 491 | 790 | 0.291 | 6.4 | 79.3 | 94.5 (5.4, 66.7) |
| R=500 W=1 | fallback | 4747 ±304 | 428 | 72.1 | 177 | 0.499 | 1.0 | 42.4 | – |
| R=500 W=1 | log, before | 10392 ±277 | 4551 | 481 | 634 | 0.109 | 6.6 | 243 | 320 |
| R=500 W=1 | log, after | 10387 ±249 | 4467 | 492 | 634 | 0.107 | 6.4 | 238 | 313 (5.4, 201) |
| R=500 W=16 | fallback | 4299 ±362 | 141 | 519 | 859 | 0.596 | 1.0 | 53.7 | – |
| R=500 W=16 | log, before | 12006 ±89 | 510 | 680 | 1083 | 0.144 | 6.6 | 246 | 264 |
| R=500 W=16 | log, after | 11420 ±146 | 499 | 709 | 1093 | 0.149 | 6.3 | 249 | 266 (5.3, 210) |

"Before" is commit 2874141 rerun in this session. Reads/s of the same cells
in the first session were 1–15% higher for both mechanisms, so the container
drifted between sessions; compare within this table. Means of 2 reps; ± is half the range where it matters.

**Fixes 1 and 2 do not change the matrix.** Write latency, write throughput,
read throughput and Postgres CPU per read of the log cells are within the
repetition spread of the code before them (write p50 −6% to +4%, reads/s −5%
to +5%). That is what the write-cost model predicts for this workload: only
~114 feed instances are logged, so the per-instance tax was ~0.04 ms, and
writes follow the readers, so nearly every save lands in a logged instance
and pays the per-hit append (three transactions) that fix 3 addresses, not the
per-shape term fixes 1 and 2 removed.

### Pool use by a logged save

The hypothesis holds, and it explains most of the loaded write latency at
R ≥ 100. Counting every `pool.connect` a writer's `save` makes (wrapped,
attributed through async context) and its wait:

- A fallback save checks out **1.0** connection; a logged save **6.3–6.7**
  (6.6–6.7 before the fixes; after, 5.3–5.5 of them in `afterSave`: inverse,
  lookup, fact ids, reserve, insert, resolve).
- With readers saturating the pool of 20, each checkout queues behind them.
  Pool wait per logged save: 0.05 ms at R=10/W=1, 4 ms at R=10/W=16, 40 ms at
  R=100/W=1, 79–86 ms at R=100/W=16, 238–249 ms at R=500 — 3.3–5.7× the
  fallback save's single wait (12–54 ms at R ≥ 100), 3.3–6.2× counting the
code before the fixes.
- In `afterSave`, pool wait is 0.4% of its wall at R=10/W=1, 14% at
  R=10/W=16, 30% at R=100/W=1, 71% at R=100/W=16 and 64–79% at R=500.
- At R=10 the pool is not the cause: `afterSave` takes 20–24 ms with almost no
  wait, against ~5 ms per hit idle. The generator ran at 99–102% of one core
  (event-loop p99 15 ms), and a hit is ~18 sequential round trips, each
  resumed by the busy event loop; that is the likely cause (inferred, not
  isolated).

So the remaining lever for write latency under read load is the number of
connections and round trips per logged save: fix 3 (one transaction for
reserve, insert and resolve), and running `afterSave` on one checked-out
connection (or on the save's own, after its commit) would take a logged save
from ~6.4 checkouts to 1–2.

### Revised rule

With s = 0.48 [0.42, 0.56] ms saved per read, I ≈ 6 ms per init, a ≈ 2.9
[2.2, 3.5] ms of CPU per hit and τ ≈ 0:

- **Per shape.** ρ_S = c_S / s: **0.7 reads per relevant post (sitePosts), 0.5
  per post and 0.9 per deletion (siteLivePosts), 0.7 per comment
  (postComments); every upper bound ≤ 1.4.** Under 100 reads per write the
  shape term is met whenever g/f > ~0.01, where g is the share of all reads
  its logged instances serve and f the share of all writes of its relevant
  types: one percent of the reads per percent of the writes.
- **Per instance** (shape logged): r_i ≥ 0.5/s (the demand threshold, 30 per
  60 s; evict below 8) **and r_i ≥ a/s × w_i ≈ 6 [4, 8] × w_i**, where w_i is
  the rate of relevant saves landing in it. The W_total / 1,500 term is gone.
- **Binding term.** The per-hit ratio is now the only write term that is not
  near 1, and it is unchanged by these fixes; the init's amortization (13
  reads) and the demand threshold bind for most instances. Fix 3 would bring
  a to ~1 ms and the instance ratio to ~2.

Uncertainty: 2 repetitions; c_S after is 0.2–0.4 ms, so `/proc` resolution
(±0.05 ms per save over ~3,000 saves) is now a visible fraction of it; the
comment figures rest on the model (rmse 0.25 ms, larger than c_S's spread);
s comes from ~50-tuple instances.
