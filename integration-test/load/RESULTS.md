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
   [After write-path fixes 1 and 2](#after-write-path-fixes-1-and-2). After
   fix 3, a hit costs 0.5–0.9 ms instead of ~3 and an instance pays at about
   1.4 reads per write that lands in it; see
   [Append in one transaction](#append-in-one-transaction).**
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
[After write-path fixes 1 and 2](#after-write-path-fixes-1-and-2); fix 3 in
[Append in one transaction](#append-in-one-transaction).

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
   (#158 §5). Holding the instance row across the insert changes the
   protocol and needs its own proof. *Correction (see [Append in one
   transaction](#append-in-one-transaction)): this paragraph first said the
   save lock already serializes saves, so the lock would cost little. It
   does not serialize appends: `afterSave` runs after the save has committed
   and released the advisory lock. The merged protocol is safe because of the
   instance row's lock, held to commit, and that lock serializes appends to
   one instance.*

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

**Multi-process caveat (fixed in "Shared shape set and one connection per save" below).** The set is per process, so a save committed by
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

## Shared shape set and one connection per save

Measured 2026-12-21/22, same container, harness and method as above, with the
code before this change (826d44f) rerun in the same session and interleaved
with it run by run (baseline, then this change, each from a restored seed).
Write-cost grid: fallback, log with no instance, and each shape alone and all
three together at k ∈ {1, 100, all}, W ∈ {1, 4, 16}, 2 reps. Matrix: R ∈ {10,
100, 500} × W ∈ {1, 16} × {fallback, log 826d44f, log after}, 60 s after 15 s
warm-up, 2 reps, `initReads` 30 / `windowMs` 60 000 / `evictReads` 8. Raw rows:
`results/shared-shapes/` (this change, and the fallback cells) and
`results/shared-shapes-baseline/` (826d44f). `campaign.sh` there is the exact
sequence; `cmp.py` and `wcw.py` print the matrix and the writer tables.

### What changed

1. **The set of logged shapes lives in the database.** A new table,
   `feed_log_shape`, holds one row per specification text with the number of
   its instances that are initializing or ready, in any process. Step 1 of an
   initialization counts its instance in the transaction that inserts the
   instance row; an eviction uncounts it in the transaction that marks the row
   evicted (one statement: a data-modifying CTE over the evicted rows). After a
   save commits, `afterSave` reads `SELECT specification FROM feed_log_shape
   WHERE instances > 0 AND fact_types && $1` (named, generic plan) and runs the
   inverses of the shapes it returns; a process that has never seen a shape
   parses it from its text. No process keeps a copy, so no copy can be stale.
   Cost: one statement per save, on a connection the save already holds.
   A save of a type no logged shape pins sends that statement and nothing else.
2. **One connection per save.** `ConnectionFactory.withTransactionThen` runs
   the save's transaction and then, after its commit and before releasing the
   connection, `afterSave` on the same connection: shape read, inverses, type
   and role loads, instance lookup, fact ids, and the removal and the reserve,
   insert and resolve transactions. Reserve, insert and resolve are still three
   transactions, in that order, so the concurrency tests' ordering arguments
   are unchanged. If the eviction that follows a failed append fails on that
   connection too, the store retries it on a pooled one after releasing the
   save's. A failure before the instances are known evicts every live instance
   whose `fact_types` overlap the saved types, in any process.

**The race argument, for any number of processes** (`PostgresFeedLog.initialize`).
A tuple comes to exist when the save holding its last fact commits. If that
commit precedes the backfill snapshot, the snapshot holds the tuple. If it
follows it, then the writer's shape read, which starts after the commit on the
save's own connection, starts after the snapshot, hence after step 1 committed
in whatever process ran it; a READ COMMITTED statement sees every commit that
precedes its start, so it finds the shape counted, runs its inverse, and its
later lookup finds the instance row. A shape's count drops only in the
transaction that evicts one of its instances, so it is positive while any
instance is initializing or ready. Increments and decrements are row updates
of the form `instances = instances ± n`, which re-read the latest version under
a concurrent update, so none is lost.

**What stays per process, and why that is safe.** Demand counting and read
routing. A process serves a page from a log only when the page's own statement
reads the instance row as `ready`, so an eviction by another process makes the
read fall back (a log bookmark falls back to the start). A process that finds
an instance already initialized elsewhere adopts it (`isReady`). Two processes
with different demand can evict and rebuild one another's logs: that costs
initializations, never a tuple.

### Tests

All ten tests in `integration-test/jinaga-test/feed-log.test.js` pass against
PostgreSQL 16 (database `feedlogtest` on the load cluster) in 5 consecutive
runs. Two are new:

- "appends a save committed by another process to this process's log": two
  `PostgresStore`s on two pools; the second saves a post before the first
  initializes a log of a shape not logged before, then a post with its title
  and the deletion of the first post. At 826d44f it fails: the log still holds
  the deleted post and lacks the new one. After: passes.
- "checks out one pooled connection for a save that lands in a log" (counting
  `pool.connect`): a post with its title appended to a log, and a deletion
  removing it. At 826d44f: 7 checkouts for the first save. After: 1 each.

Mutant: a per-process cache of the shape-set read (keyed by the saved types,
never refreshed) fails the multi-process test 3 of 3 runs. `npm run build` and
`npm test` pass. The rest of the integration suite gives the same results at
826d44f and after (5 suites fail at both in this container for environmental
reasons: content service, bookmark-prune migration, duplicates, read endpoint,
time projection).

### Write cost (no readers): unchanged within noise

| shape | relevant type | c_S 826d44f [lo, hi] | c_S after [lo, hi] | ρ_S after | per hit 826d44f → after | afterSave wall, k=1, 826d44f → after |
|---|---|---|---|---|---|---|
| sitePosts | post | 0.16 [−0.06, 0.37] | 0.20 [0.20, 0.21] | 0.4 | 1.86 → 1.75 | 0.63 → 0.65 ms |
| siteLivePosts | post | −0.07 [−0.11, −0.03] | 0.15 [0.13, 0.17] | 0.3 | 2.37 → 2.34 | 0.58 → 0.68 ms |
| siteLivePosts | deletion | 0.13 [−0.06, 0.31] | 0.39 [0.32, 0.45] | 0.8 | 3.05 → 2.95 | 0.81 → 0.95 ms |
| postComments | comment (model) | 0.25 [−0.01, 0.50] | 0.24 [−0.02, 0.51] | 0.5 | 2.56 → 2.50 | 1.14 → 1.22 ms |

ms of Postgres CPU per relevant save at W=1 (`/proc`; comments by the
statement model, β = 0.082 ms per statement). ρ_S = c_S / 0.48 ms saved per
read. The shape read adds a named statement with a cached generic plan: 0.002–0.027 ms
of execution in `pg_stat_statements`, 0 plans, about one statement's overhead
(β ≈ 0.08 ms) of CPU, and 0.13–0.44 ms of wall per save, to every save,
relevant or not, once the log is enabled. With the log enabled and nothing
logged, Δ Postgres CPU per save against the disabled log is −0.09 ±0.15 ms
(post) and −0.10 ±0.14 (deletion), i.e. not measurable; `afterSave` takes
0.15–0.42 ms of wall (before: 0.01–0.03).

**Still flat in k.** At k = 1, 100, all the lookup takes 0.13–0.25 ms for a
post and 0.24–0.44 ms for a comment, and the fitted tax on a save of an
irrelevant type is 0.006 µs per logged feed instance (11 points, up to 20,000
instances). What grows with k is still only the share of saves that land in
a logged instance, times the per hit cost (1.75–2.95 ms, unchanged).

**Writers.** `afterSave` checked out 2.0 (k=1) to 8.0 (siteLivePosts
deletion, k=all) connections per relevant save at 826d44f, and 0 after. At
W ∈ {4, 16} with no readers the pool is not contended, and throughput and p50
are within the repetitions' spread of 826d44f (e.g. all three shapes, k=100,
deletions at W=16: 422 → 519 saves/s, p50 36.9 → 30.5 ms; posts at k=all, W=16:
457 → 438 saves/s).

### End to end: the matrix

| cell | mech | reads/s | read p50 ms | ratio | writes/s | write p50 ms | write p99 ms | PG CPU ms/read | conns per save | pool wait ms per save | afterSave ms |
|---|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | fallback | 1746 ±59 | 4.7 | 100 | 17.5 | 9.9 | 107 | 1.4 | 1.0 | 0.02 | – |
| R=10 W=1 | log 826d44f | 5404 ±180 | 1.1 | 254 | 21.3 | 37.1 | 123 | 0.346 | 6.4 | 0.05 | 18.4 |
| R=10 W=1 | log after | 5439 ±78 | 1.1 | 260 | 20.9 | 37.6 | 120 | 0.339 | 1.0 | 0.01 | 19.1 |
| R=10 W=16 | fallback | 1784 ±17 | 4.5 | 100 | 17.8 | 11.8 | 133 | 1.4 | 1.0 | 0.02 | – |
| R=10 W=16 | log 826d44f | 4157 ±208 | 1.8 | 99.5 | 41.8 | 379 ±13 | 627 | 0.486 | 6.4 | 5.6 | 23.5 |
| R=10 W=16 | log after | 4138 ±127 | 1.8 | 99.5 | 41.6 | 327 ±29 | 682 | 0.490 | 1.0 | 0.68 | 21.7 |
| R=100 W=1 | fallback | 2514 ±210 | 38.9 | 139 | 18.1 | 33.2 | 146 | 1.0 | 1.0 | 12.1 | – |
| R=100 W=1 | log 826d44f | 6676 ±100 | 11.9 | 1155 | 5.8 | 180 ±4 | 286 | 0.213 | 6.3 | 37.7 | 107 |
| R=100 W=1 | log after | 6983 ±109 | 11.3 | 958 | 7.3 | 136 ±5 | 240 | 0.210 | 1.0 | 5.8 | 74.9 |
| R=100 W=16 | fallback | 2870 ±76 | 33.6 | 100 | 28.7 | 192 | 526 | 0.929 | 1.0 | 12.8 | – |
| R=100 W=16 | log 826d44f | 7665 ±585 | 12.3 | 218 | 35.2 | 453 ±35 | 771 | 0.260 | 6.4 | 69.7 | 82.7 |
| R=100 W=16 | log after | 7179 ±494 | 13.2 | 186 | 38.5 | 411 ±14 | 719 | 0.277 | 1.0 | 12.8 | 19.6 |
| R=500 W=1 | fallback | 5215 ±425 | 95.9 | 439 | 11.9 | 67.5 | 162 | 0.466 | 1.0 | 39.2 | – |
| R=500 W=1 | log 826d44f | 12178 ±1513 | 37.6 | 4476 | 2.7 | 420 ±44 | 601 | 0.095 | 6.4 | 207 | 274 |
| R=500 W=1 | log after | 11879 ±1345 | 38.7 | 2419 | 4.9 | 214 ±26 | 301 | 0.103 | 1.0 | 31.4 | 105 |
| R=500 W=16 | fallback | 4621 ±253 | 108 | 138 | 33.4 | 474 | 810 | 0.560 | 1.0 | 49.3 | – |
| R=500 W=16 | log 826d44f | 12518 ±532 | 37.8 | 513 | 24.4 | 666 ±14 | 1044 | 0.138 | 6.3 | 229 | 244 |
| R=500 W=16 | log after | 11456 ±70 | 43.2 | 399 | 28.7 | 557 ±17 | 869 | 0.155 | 1.0 | 41.6 | 30.2 |

Means of 2 reps, ± half the range where it matters.

- **Checkouts 6.3–6.4 → 1.0 per logged save, and the pool wait falls to the
  fallback's.** Pool wait per logged save: 37.7 → 5.8 ms at R=100/W=1, 69.7 →
  12.8 at R=100/W=16, 207 → 31.4 at R=500/W=1, 229 → 41.6 at R=500/W=16; the
  fallback's single wait in the same cells is 12.1, 12.8, 39.2, 49.3 ms.
- **Write latency under read load.** p50 −24% at R=100/W=1 (180 → 136 ms),
  −9% at R=100/W=16, −49% at R=500/W=1 (420 → 214 ms), −16% at R=500/W=16
  (666 → 557 ms); p99 −7% to −50%. Write throughput rose where writers had
  fallen behind (R=500/W=1: 2.7 → 4.9 writes/s, achieved ratio 4476 → 2419;
  R=500/W=16: 24.4 → 28.7). A logged save still takes 1.5–3× the fallback's
  p50 at R ≥ 100: at W=1 `afterSave` still takes 75–105 ms with no pool wait,
  i.e. ~18 sequential round trips resumed by an event loop at 91–103% of a
  core (inferred, as before, not isolated), and at W=16 the save lock's queue.
  At R=10 nothing moves: the pool was never the cause there.
- **Holding the connection longer costs readers little.** Reads/s, read p50
  and Postgres CPU per read are within the repetitions' spread in five cells.
  At R=500/W=16 reads/s are 8% lower (12,518 ±532 → 11,456 ±70) and read p50
  14% higher; that cell also completed 18% more writes (ratio 513 → 399), each
  of which costs Postgres CPU. Connection time held by `afterSave` did not
  grow: 28.7 writes/s × 30 ms ≈ 0.9 of the pool's 20 connections after,
  against 24.4 × (244 − 194 ms waiting) ≈ 1.2 before. So the likelier cause
  is the extra writes, but this is not isolated.

### Two processes sharing the database

Two harness processes, each with half the readers, half the writers and a
pool of 10 (20 in all, as in one process), the same instances and readers
(`--seed`) and distinct writes (`--write-seed`), both with the log in `auto`.
After each run `check-logs.ts` compared every `ready` log with the feed query.

| run | reads/s (sum) | ratio | write p50 ms (p1, p2) | conns per save | pool wait ms per save | PG CPU ms per client read | per store read | ready logs checked | mismatched |
|---|---|---|---|---|---|---|---|---|---|
| R=100 W=16, rep 1 | 5,230 | 139 | 418, 429 | 1.0 | 15.3, 16.0 | 0.388 | 0.566 | 44 (16,173 tuples) | 0 |
| R=100 W=16, rep 2 | 5,397 | 140 | 415, 421 | 1.0 | 15.2, 15.4 | 0.375 | 0.547 | 44 (16,269) | 0 |
| R=500 W=16, rep 1 | 10,769 | 337 | 508, 497 | 1.0 | 41.0, 42.3 | 0.186 | 0.521 | 100 (19,494) | 0 |
| R=500 W=16, rep 2 | 9,724 | 340 | 564, 545 | 1.0 | 46.5, 45.7 | 0.201 | 0.560 | 100 (19,345) | 0 |
| one process, R=100 W=16 | 7,179 | 186 | 411 | 1.0 | 12.8 | 0.277 | 0.503 | – | – |
| one process, R=500 W=16 | 11,456 | 399 | 557 | 1.0 | 41.6 | 0.155 | 0.669 | – | – |

- **Correct.** Every ready log matched the feed query after every run, 0 of
  288 instances mismatched. To show the check can fail, the same procedure ran
  with process 2 never building a log of its own (`--log-init-reads` 10⁹,
  R=100, W=4, 30 s): at 826d44f 42 of 44 logs mismatched (343 tuples missing,
  68 removed tuples still present: process 2's posts and deletions); after
  the change, 0 of 44.
- **Cost.** A save costs the same in either process: 1.0 checkout, pool wait
  15 ms (R=100) and 41–47 ms (R=500) against 12.8 and 41.6 in one process,
  write p50 −11% to +1% of one process at R=500 and +1% to +4% at R=100. Postgres
  CPU per *store* read is the same or lower. Per *client* read it is 36–40%
  higher at R=100 and 20–30% at R=500, and reads/s are 25% and 6–15% lower,
  because the in-flight coalescing is per process: the same instances read
  in two processes reach the store 0.69 (R=100) and 0.36 (R=500) times per
  client read, against 0.55 and 0.23 in one. That is the harness's coalescing,
  not the log.

### Revised rule

With s = 0.48 [0.42, 0.56] ms saved per read, I ≈ 6 ms per init, a ≈ 1.8–3.0
ms of CPU per hit:

- **Enabling the log** now costs every save one statement (≈ 0.1 ms CPU, i.e.
  ≈ 0.2 reads' worth, and 0.15–0.4 ms of wall), whatever is logged. Under
  100 reads per write that is 0.2% of the reads' saving; it is the price of
  appending saves from every process.
- **Per shape** unchanged: ρ_S = c_S / s = 0.3–0.8 reads per relevant save,
  every upper bound ≤ 1.2; the shape term is met when g/f > ~0.01.
- **Per instance** unchanged: r_i ≥ 0.5/s (30 per 60 s; evict below 8) and
  r_i ≥ a/s × w_i ≈ 4–6 × w_i.
- **Write latency.** A logged save no longer queues behind readers more than
  once: its pool wait equals the fallback save's. What remains is the per hit
  work (≈ 18 round trips, three transactions), which fix 3 addresses.
- **Deployment.** Any number of processes may share the database with the log
  enabled; the multi-process caveat above no longer applies.

Uncertainty: 2 repetitions; c_S is 0.15–0.4 ms, close to the `/proc`
resolution; the comment figures rest on the statement model; the two-process
runs share one 4-CPU container with Postgres, so a second Node process takes
CPU from Postgres as well as giving the generator more.

## Append in one transaction

Measured 2026-12-22 (fix 3). The code before it, 8fec256, was rerun in this
session as the baseline for every compared cell. Write-cost grid: fallback,
log with no instance, each shape alone and all three together at k ∈ {1,
100, all}, W ∈ {1, 4, 16}, post, deletion and comment saves, 2 reps (titles,
relevant to no shape, were dropped). Hot instance: `--hot`, every post into
one logged instance, W ∈ {1, 4, 16}, 2 reps. Matrix: R ∈ {10, 100, 500} ×
W ∈ {1, 16} × {fallback, log 8fec256, log after}, 60 s after 15 s warm-up,
interleaved cell by cell, 2 reps, `initReads` 30 / `windowMs` 60 000 /
`evictReads` 8. Raw rows: `results/one-transaction/` and
`results/one-transaction-baseline/`; `campaign.sh` is the sequence, `ana.py`
prints the write-cost tables and `cmp.py` the matrix.

The container restarted during the campaign (on a host about 25% slower for
a single fallback writer), and two defects in the first version of this
change were found and fixed (below); every number here comes from runs after
the restart, of the committed code. The grid's baseline ran before the final
"after" grid rather than interleaved with it (07:39–09:38 and 09:44–10:42
UTC), the hot runs likewise; the matrix is interleaved.

### What changed

1. **The append is one transaction** (`PostgresFeedLog.append`), as
   jinaga-spec's `FeedLog.lean` states and `Proofs/FeedLog.lean` proves
   (`reach_dense`, `no_late_publication`, `caught`, `delivered`,
   `merged_refines`, `ordered_no_cycle`):

   ```
   BEGIN; SET LOCAL …                                          -- one round trip
   SELECT … FROM feed_log_instance WHERE instance_id = ANY(…) AND state <> 'evicted'
     ORDER BY instance_id FOR UPDATE                           -- held to COMMIT
   for each locked instance i with next_position ≠ W + 1: evict i, in this transaction
   one statement: fresh := tuples with no positioned row, each once;
     insert fresh[k] at W_i + 1 + k ON CONFLICT (instance_id, hashes)
       DO UPDATE SET position = EXCLUDED.position WHERE position IS NULL;
     W_i := W_i + |fresh|, next_position := W_i + 1
   COMMIT                                                      -- any error: ROLLBACK
   ```

   Positions are dense, 1 … W; a rollback leaves `W` where it was, so the next
   append reuses positions no reader was handed ("never reused once
   published"). A tombstone met by the insert takes the position and stays
   removed, so a backfill/writer race or a removal before the append no longer
   leaves a gap. The reservation book (`reservations.ts`) and the reserve and
   resolve transactions are gone; `pageOf` moved to `log-page.ts`.
2. **The switch.** The append is safe on an instance only when nothing is
   reserved above `W`, i.e. `next_position = W + 1` (jinaga-spec `idle_iff`,
   `merged_switch`, `inv158_reach`). A crash between #158's insert and
   resolve can leave committed rows above `W`; appending at `W + 1` then puts
   two rows at one position, and a full page can return one and move past
   the other. Under the lock, on every append (a three-transaction writer in
   another process may still reserve during an upgrade), an instance with
   `next_position ≠ W + 1` is evicted instead of appended to; a demand-driven
   log is rebuilt in a new generation. The append keeps `next_position = W + 1`
   so that such a writer reserves above its rows. Belt and braces: the
   position index is now unique, `ux_feed_log_tuple_position` on
   `(instance_id, position) WHERE position IS NOT NULL` (tombstones have no
   position), so any other route to a shared position is an error, which
   evicts, rather than a skipped tuple. `setup.sql` evicts any instance that
   holds a duplicate position before it builds the index.
3. **Lock order.** Every transaction that writes a log takes instance rows
   first, in `instance_id` order, then shape rows in `text_md5` order, then
   tuple rows in `(instance_id, hashes)` order. `remove()` now locks its
   instance rows before its tombstones; `evictWhere` locks its instance rows
   (`SELECT … ORDER BY instance_id FOR UPDATE`) before its `UPDATE`, its shape
   rows in order, and its tuple rows in key order before its `DELETE` (the
   last for a three-transaction writer during an upgrade, which takes no
   instance lock). Before, an eviction deleting tuples in scan order and a
   removal marking them in hash order deadlocked.
4. **The append's statements are planned with sequential scans, hash joins
   and merge joins off** (`SET LOCAL`, in the BEGIN round trip). They are
   named, as the rest of the write path's are, and a connection keeps the
   generic plan it first makes. Made while the log tables were nearly empty,
   that plan scanned them whole: the first version of this change spent 2–6
   ms per append in that statement instead of 0.15 (W=1 segments right after
   a large backfill; hot-instance segments as the log grew) until autovacuum's
   `ANALYZE` replaced the plan, and once 57 ms. `EXPLAIN` of the generic plan
   on empty tables: hash anti join over a sequential scan of
   `feed_log_tuple` without the settings, index probes of
   `ux_feed_log_tuple` and the instance key with them. Sent unnamed instead,
   an append paid 0.35 ms of planning and about 0.8 ms more wall. The
   write-cost harness now runs `ANALYZE` on the log tables after pinning, as
   autovacuum would on a running server.

**Correction.** "Recommended write-path fixes" said appends were already
serialized by the save lock. They are not: `afterSave` runs after the save
has committed and released the advisory lock. The merged protocol is safe
because of the instance row's lock, held to commit, and that lock serializes
appends to one instance (measured below).

### Tests

All fourteen tests in `integration-test/jinaga-test/feed-log.test.js` pass
against PostgreSQL 16 (database `feedlogtest`) in 5 consecutive runs; `npm
run build` and `npm test` pass. Four are new; each fails at 8fec256 (the same
file, run against 8fec256's build and schema):

| test | 8fec256 | after |
|---|---|---|
| keeps positions dense, 1 to W, through concurrent appends that share tuples (12 concurrent appends of 8 of 30 tuples) | fails: positions have gaps | passes |
| leaves no gap when an append rolls back (a tuple with no hashes violates NOT NULL) | fails: the next tuple at position 4, positions 2–3 a gap | passes: positions 1, 2 |
| does not append behind rows a stranded reservation left above the watermark (W = 0, committed reservation 1–101 with rows at 2–101, then 51 and 60 saves) | fails (W stays 0: the stranded reservation holds the log back) | passes |
| evicts and removes overlapping tuples concurrently without a deadlock (3 repetitions; a third connection holds the eviction's first heap tuple until both are queued, observed in `pg_stat_activity`; the evicting store has index scans off) | fails: `deadlock detected` in 3 of 3 | passes: 0 of 3, every run, the instance evicted |

The stranded-reservation test is the reviewers' counterexample. With item 2's
check removed and the non-unique position index restored it fails with one
tuple never delivered (a page boundary falls between two rows at one
position); with the check removed but the unique index kept it passes,
because the second colliding insert errors and evicts.

Mutant: the lock released before the insert (COMMIT and BEGIN after the
locking `SELECT`, so the insert runs outside it) fails the dense-positions
test 3 of 3 runs (and the reader-bookmark test once).

### Per hit: 15 statements → 4, CPU 2.2–3.2 → 0.5–0.9 ms

W = 1, k = all (every relevant save lands in a logged instance), means of 2
reps:

| shapes | type | append statements per hit | append wall ms per hit | Postgres CPU per hit, ms (/proc, k=all − k=1) [lo, hi after] | by statement model (β 0.08–0.14) | `afterSave` ms |
|---|---|---|---|---|---|---|
| sitePosts | post | 15 → 4 | 3.67 → 0.97 | 2.21 → 0.65 [0.49, 0.81] | 1.9–2.8 → 0.49–0.73 | 4.61 → 1.82 |
| siteLivePosts | post | 15 → 4 | 3.96 → 1.05 | 2.47 → 0.69 [0.45, 0.94] | 1.9–2.8 → 0.50–0.74 | 5.00 → 1.99 |
| siteLivePosts | deletion (append + removal) | 15 → 4 | 4.24 → 0.99 | 3.15 → 1.21 [0.93, 1.49] | 1.9–2.8 → 0.51–0.75 | 6.85 → 3.24 |
| postComments (20,000 instances) | comment | 15 → 4 | 5.05 → 2.17 | /proc unusable | 2.1–3.0 → 0.90–1.14 | 5.92 → 3.48 |
| all three | post (2 appends) | 8.5 → 2 | 2.46 → 0.77 | 1.52 → 0.50 [0.35, 0.64] | 1.2–1.7 → 0.40–0.52 | 6.36 → 2.72 |

Statement counts are round trips: BEGIN with its settings, the lock, the
insert, COMMIT. The statement model is `pg_stat_statements` exec + plan of the
append's statements plus β per statement, per appended tuple; its
`pg_stat_statements` part fell 0.68–0.88 → 0.17–0.19 ms (0.58 at 20,000
logged instances). Comment saves still cost ~60 ms with the log off (the
two-predecessor insert plan), so their `/proc` deltas are noise.

**Shape cost and flatness.** c_S (k = 1, against the disabled log): post
0.17 [0.12, 0.22] and 0.21 [0.19, 0.23], deletion 0.32 [0.30, 0.34] (8fec256
in this session: 0.23, 0.29, 0.35): unchanged within noise, as expected,
since at k = 1 almost no save lands. Δ CPU at k = 1 / 100 / all: post 0.17 /
0.43 / 0.82, deletion 0.32 / 0.78 / 1.53, i.e. c_S plus the hit fraction
(0, 0.33, 1) times the per-hit cost: flat per hit in k.

**Writers** (k = all, saves/s, 8fec256 → after; log off in brackets): posts
135 → 221 at W=1 (334), 417 → 511 at W=4 (470), 383 → 444 at W=16 (386);
deletions 100 → 168, 340 → 498, 340 → 464; p50 at W=16 40 → 35 ms (41). At
W ≥ 4 the logged save now keeps pace with the disabled log, because the save
lock, not the log, is the queue.

### Hot instance: one log, W writers

| shape | W | saves/s 8fec256 | after | save p50 ms | save p99 ms | append wall ms | Postgres CPU per save ms |
|---|---|---|---|---|---|---|---|
| sitePosts | 1 | 132 ±2 | 228 ±9 | 7.1 → 4.1 | 13.8 → 8.7 | 3.77 → 0.91 | 4.20 → 2.30 |
| sitePosts | 4 | 355 ±10 | 511 ±14 | 10.9 → 7.5 | 19.7 → 13.5 | 7.14 → 1.07 | 4.56 → 2.69 |
| sitePosts | 16 | 322 ±18 | 507 ±0 | 43.8 → 31.2 | 141 → 44 | 44.4 → 1.10 | 5.42 → 2.82 |
| siteLivePosts | 1 | 143 ±1 | 220 ±11 | 6.5 → 4.3 | 13.4 → 8.9 | 3.45 → 0.92 | 3.89 → 2.41 |
| siteLivePosts | 4 | 354 ±11 | 515 ±5 | 10.9 → 7.4 | 20.6 → 13.3 | 7.11 → 1.05 | 4.57 → 2.70 |
| siteLivePosts | 16 | 313 ±14 | 486 ±10 | 43.9 → 32.3 | 150 → 50 | 45.7 → 1.18 | 5.63 → 3.00 |

The merged protocol serializes appends to one instance on its row lock, held
across the insert and two client round trips (about 1 ms). It was already
serialized at 8fec256: reserve and resolve each lock the same row, and at
W=16 each waited 23–28 ms for it, so the append took 44 ms there and 1.1 ms
now. A hot instance now absorbs about 500 saves/s, the save lock's rate with
the log off; the instance lock is not the limit in this container.

One run in eight at W ≥ 4 convoyed (`results/one-transaction/hot-extra/`, a
verification run of the committed code before the campaign: siteLivePosts,
W=4 391 saves/s with appends at 5.4 ms, W=16 254 saves/s at 58.7 ms, against
515 and 486 in the other runs). Postgres-side time of the lock and insert
statements rose to 4.2 and 57.5 ms, with no planning, so the time was spent
waiting for the lock; the likely cause is a lock holder delayed between its
statements by the generator's event loop (inferred, not isolated). Sending
the lock, insert and COMMIT in one round trip would keep the lock inside the
server; not done.

### End to end: the matrix

| cell | mech | reads/s | read p50 | ratio | writes/s | write p50 ms | write p99 ms | PG CPU ms/read | pool wait ms per save | `afterSave` ms |
|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | fallback | 1600 ±29 | 5.0 | 100 | 16.0 | 10.6 | 114 | 1.5 | 0.02 | – |
| R=10 W=1 | log 8fec256 | 4876 ±72 | 1.2 | 248 | 19.6 | 43.5 | 128 | 0.357 | 0.01 | 22.3 |
| R=10 W=1 | log after | 4548 ±9 | 1.3 | 188 | 24.3 | 29.3 | 111 | 0.392 | 0.01 | 11.6 |
| R=10 W=16 | fallback | 1663 ±13 | 4.9 | 100 | 16.6 | 11.7 | 124 | 1.5 | 0.02 | – |
| R=10 W=16 | log 8fec256 | 4188 ±118 | 1.7 | 100 | 41.9 | 320 ±34 | 620 | 0.480 | 0.58 | 21.7 |
| R=10 W=16 | log after | 4293 ±8 | 1.7 | 97 | 44.3 | 281 ±30 | 549 | 0.459 | 0.54 | 10.5 |
| R=100 W=1 | fallback | 2485 ±47 | 38.8 | 131 | 19.0 | 33.0 | 136 | 1.0 | 12.0 | – |
| R=100 W=1 | log 8fec256 | 6258 ±234 | 12.8 | 954 | 6.6 | 153 ±10 | 249 | 0.222 | 6.2 | 86.3 |
| R=100 W=1 | log after | 5837 ±292 | 13.7 | 675 | 8.6 | 114 ±4 | 186 | 0.239 | 6.8 | 44.4 |
| R=100 W=16 | fallback | 2518 ±41 | 38.5 | 100 | 25.2 | 161 | 534 | 1.0 | 14.1 | – |
| R=100 W=16 | log 8fec256 | 6096 ±63 | 15.6 | 178 | 34.3 | 459 | 765 | 0.319 | 14.8 | 22.3 |
| R=100 W=16 | log after | 6615 ±384 | 14.4 | 177 | 37.3 | 426 | 691 | 0.294 | 13.7 | 10.6 |
| R=500 W=1 | fallback | 4628 ±308 | 108 | 423 | 10.9 | 75.7 | 171 | 0.495 | 43.7 | – |
| R=500 W=1 | log 8fec256 | 10477 ±6 | 43.4 | 2437 | 4.3 | 241 | 344 | 0.109 | 35.6 | 119 |
| R=500 W=1 | log after | 10788 ±67 | 42.2 | 1761 | 6.1 | 160 | 241 | 0.110 | 33.8 | 53.6 |
| R=500 W=16 | fallback | 4349 ±18 | 115 | 135 | 32.2 | 495 | 811 | 0.576 | 52.9 | – |
| R=500 W=16 | log 8fec256 | 11544 ±325 | 42.7 | 385 | 30.0 | 532 ±17 | 826 | 0.154 | 41.3 | 30.7 |
| R=500 W=16 | log after | 11009 ±316 | 44.6 | 383 | 28.7 | 551 ±24 | 879 | 0.155 | 43.5 | 15.8 |

Means of 2 reps, ± half the range where it matters.

- **`afterSave` halves in every cell** (22 → 12 ms at R=10/W=1, 86 → 44 at
  R=100/W=1, 119 → 54 at R=500/W=1; 22–31 → 11–16 at W=16): about 11 fewer
  round trips, each resumed by an event loop near a full core.
- **Write latency at W=1 falls 25–34%** (p50 43.5 → 29.3, 153 → 114, 241 →
  160 ms; p99 −13% to −30%), and writers keep closer to 100:1 (achieved ratio
  248 → 188, 954 → 675, 2437 → 1761). At W=16 write p50 moves −12%, −7% and
  +4%, within or near the spread: there the queue is the save lock.
- **Reads.** Reads/s and Postgres CPU per read are within the spread except
  R=10/W=1 and R=100/W=1, where reads/s fell 7% (4876 → 4548, 6258 → 5837
  ±292) and CPU per read rose 10% and 8%: those cells completed 24% and 30%
  more writes, each of which costs Postgres CPU. Not isolated.
- **Two processes sharing the database** (R=100 and R=500, W=16, each process
  half the readers, writers and pool): after each run `check-logs.ts`
  compared every ready log with the feed query: **0 of 144 mismatched**
  (44 logs with 15,922 tuples; 100 with 19,329).

### Revised rule

With s = 0.48 [0.42, 0.56] ms saved per read, I ≈ 6 ms per init, and now
a ≈ 0.65 [0.45, 0.94] ms of Postgres CPU per hit (posts; 0.9–1.1 by the
model at 20,000 logged instances):

- **Enabling the log** unchanged: one statement per save (≈ 0.1 ms CPU).
- **Per shape** unchanged: ρ_S = c_S / s = 0.4 per post, 0.7 per deletion,
  every upper bound ≤ 0.8 in this session; met when g/f > ~0.01.
- **Per instance**, shape logged: r_i ≥ 0.5/s (30 per 60 s; evict below 8)
  **and r_i ≥ a/s × w_i ≈ 1.4 [0.8, 2.2] × w_i** (was 4–6). The store
  averages 100 reads per write, so the instance term binds only for an
  instance whose share of all writes is ~70 times its share of all reads;
  the init's amortization (≈ 13 reads) and the demand threshold bind
  everywhere else.
- **Hot instances.** Appends to one instance are serialized on its row lock
  for about 1 ms each; one instance absorbed ~500 saves/s here, the save
  lock's rate. Above that rate, a log stops being free for its writers, which
  wait for the lock in `afterSave` (after their save has committed).
- **Upgrades.** A log kept by the three-transaction protocol is evicted at
  its first append under this code if anything is reserved above its
  watermark, and is otherwise appended to in place.

Uncertainty: 2 repetitions; the per-hit `/proc` figures span ±0.2 ms between
repetitions; comment figures rest on the statement model (β 0.08–0.14); the
grid's baseline and after runs were not interleaved; one hot run in eight
convoyed; all on a warm cache with 4 shared vCPU.
