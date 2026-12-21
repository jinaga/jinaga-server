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
4. **The cost that does not amortize is write latency.** With any instance of a
   shape logged, a save pays one lookup plus one inverse query per relevant
   inverse per new fact, then three short transactions, synchronously. At low
   load write p50 rises from ~5 ms to 16–36 ms. The inverse queries run for
   every saved fact of the pinned type, whichever instance it lands in, so this
   cost is per *shape*, not per logged instance; the demand threshold does not
   control it.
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
- **Write path not isolated.** The lookup query every save makes once the log
  is enabled, and the per-shape inverse queries, were not measured apart from
  the rest of the write.
