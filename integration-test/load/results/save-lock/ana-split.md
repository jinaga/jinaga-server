## split

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 465 | 2.50 [2.44–2.57] | 18.8 | 489 | 30.2 | 63.5 | 0.952 | – |
| alone | base-log+cache | 2 | 527 | 0.357 [0.351–0.363] | 2.49 | 568 | 27.3 | 46.7 | 0.928 | 20.0 |
| alone | base-log-nocache | 2 | 524 | 0.419 [0.414–0.425] | 2.68 | 584 | 26.5 | 45.3 | 0.897 | 20.0 |
| alone | head-fallback | 2 | 467 | 3.40 [3.25–3.55] | 21.9 | 679 [673–686] | 22.0 | 42.0 | 0.687 | – |
| alone | head-log+cache | 2 | 538 | 0.425 [0.417–0.433] | 3.41 | 767 | 20.4 | 31.9 | 0.702 | 20.0 |
| alone | head-log-nocache | 2 | 548 | 0.593 [0.564–0.623] | 3.86 | 743 [725–762] | 20.9 [20.5–21.3] | 34.3 | 0.738 | 20.0 |
| beside | base-fallback | 2 | 8,442 [8,308–8,576] | 58.8 [57.7–59.9] | 84.7 | 212 | 74.8 | 102 | 39.8 | – |
| beside | base-log+cache | 2 | 36,482 [36,009–36,956] | 4.77 | 56.2 | 65.4 [64.7–66.0] | 247 [243–250] | 318 | 558 | 114 |
| beside | base-log-nocache | 2 | 18,396 [18,158–18,633] | 26.3 [26.0–26.7] | 41.5 | 132 [131–134] | 120 [119–121] | 162 | 139 | 114 |
| beside | head-fallback | 2 | 9,025 [8,685–9,365] | 54.5 [52.3–56.7] | 81.8 | 437 [426–448] | 36.0 [35.1–36.9] | 52.7 | 20.6 | – |
| beside | head-log+cache | 2 | 28,896 | 6.60 | 45.2 | 168 | 99.4 | 154 | 172 | 114 |
| beside | head-log-nocache | 2 | 17,366 [17,059–17,673] | 27.0 [26.6–27.3] | 45.1 | 284 [280–289] | 56.8 [56.0–57.6] | 92.0 | 61.0 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 3.89 [3.84–3.93] | 0.037 | 1.81 | 1.96 | 0.239 | 29.5 | 0.001 |
| alone | base-log+cache | 2 | 2.60 | 0.024 | 1.37 | 0.237 | 0.325 | 24.0 | 0.001 |
| alone | base-log-nocache | 2 | 2.71 | 0.024 | 1.42 | 0.246 | 0.317 | 23.3 | 0.001 |
| alone | head-fallback | 2 | 4.48 | 0.031 | 2.09 | 2.13 | 0.250 | 20.4 | 0.000 |
| alone | head-log+cache | 2 | 3.35 | 0.023 | 1.80 | 0.368 | 0.350 | 15.8 | 0.001 |
| alone | head-log-nocache | 2 | 3.37 | 0.025 | 1.85 | 0.387 | 0.358 | 16.0 | 0.001 |
| beside | base-fallback | 2 | 0.267 [0.262–0.272] | 0.076 | 2.25 | 0.177 | 0.325 | 40.1 | 0.008 |
| beside | base-log+cache | 2 | 0.021 | 0.018 | 0.769 | 0.007 | 0.414 | 136 | 0.002 |
| beside | base-log-nocache | 2 | 0.079 | 0.046 | 1.45 | 0.019 | 0.454 | 71.5 | 0.002 |
| beside | head-fallback | 2 | 0.266 [0.253–0.280] | 0.045 | 2.40 | 0.143 | 0.388 | 5.90 | 0.004 |
| beside | head-log+cache | 2 | 0.035 [0.035–0.036] | 0.022 | 1.02 | 0.017 | 0.544 | 0.683 | 0.001 |
| beside | head-log-nocache | 2 | 0.101 | 0.038 | 1.75 | 0.029 | 0.469 | 1.62 | 0.001 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 1.80 | 3.33 | 1.00 | 32.6 | 0.047 | 17.5 | 20.0 |
| alone | base-log+cache | 2 | 0.534 | 0.350 | 1.00 | 28.1 | 0.007 | 16.2 | 20.0 |
| alone | base-log-nocache | 2 | 0.980 | 0.500 | 1.00 | 27.4 | 0.007 | 16.2 | 20.0 |
| alone | head-fallback | 2 | 1.72 | 3.86 | 1.00 | 23.4 | 0.059 | 17.7 | 20.0 |
| alone | head-log+cache | 2 | 0.536 | 0.478 | 1.00 | 20.8 | 0.006 | 16.2 | 20.0 |
| alone | head-log-nocache | 2 | 0.983 | 0.782 | 1.00 | 21.5 | 0.007 | 16.4 | 20.0 |
| beside | base-fallback | 2 | 0.462 | 1.16 | 1.000 | 47.9 | 27.4 | 20.0 | 20.0 |
| beside | base-log+cache | 2 | 0.037 | 0.184 | 1.000 | 203 | 41.7 | 20.0 | 20.0 |
| beside | base-log-nocache | 2 | 0.228 | 0.396 | 1.00 | 95.9 | 24.9 | 20.0 | 20.0 |
| beside | head-fallback | 2 | 0.437 | 1.60 | 1.00 | 12.6 | 23.9 | 20.0 | 20.0 |
| beside | head-log+cache | 2 | 0.046 | 0.309 | 0.999 | 66.0 | 29.3 | 20.0 | 20.0 |
| beside | head-log-nocache | 2 | 0.222 | 0.628 | 1.00 | 31.9 | 24.3 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | idle in txn | lock held | lock held idle share |
|---|---|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 45, 44 | 12.0 | 14.3 | 1.54 | 1.00 | 0.309 |
| alone | base-log+cache | 2 | 64, 63 | 11.3 | 13.6 | 1.07 | 1.00 | 0.289 |
| alone | base-log-nocache | 2 | 65, 65 | 11.4 | 13.5 | 1.17 | 1.00 | 0.328 |
| alone | head-fallback | 2 | 44, 44 | 12.6 | 13.8 | 0.536 | 1.00 | 0.000 |
| alone | head-log+cache | 2 | 68, 69 | 12.0 | 11.9 | 0.522 | 0.998 | 0.000 |
| alone | head-log-nocache | 2 | 72, 70 | 12.2 | 11.8 | 0.558 | 1.00 | 0.000 |
| beside | base-fallback | 2 | 82, 80 | 14.2 | 8.52 | 6.88 | 1.00 | 0.551 |
| beside | base-log+cache | 2 | 121, 120 | 17.2 | 8.83 | 3.51 | 1.00 | 0.732 |
| beside | base-log-nocache | 2 | 122, 123 | 13.9 | 9.40 | 2.70 | 1.00 | 0.748 |
| beside | head-fallback | 2 | 85, 82 | 14.0 | 2.49 | 8.63 | 0.889 | 0.000 |
| beside | head-log+cache | 2 | 122, 123 | 18.3 | 0.059 | 2.80 | 0.343 | 0.000 |
| beside | head-log-nocache | 2 | 118, 116 | 15.4 | 0.455 | 2.03 | 0.589 | 0.000 |

Wait profile (mean active backends per sample, top states):

- ('alone', 'base-fallback'): save-lock@Lock:advisory 14.34, other@cpu 0.94, lock-holder@active 0.69, other@idle-in-txn 0.59, save@cpu 0.37, txn@idle-in-txn 0.31
- ('alone', 'base-log+cache'): save-lock@Lock:advisory 13.56, lock-holder@active 0.71, save@cpu 0.48, lock-holder@idle-in-txn 0.29, other@idle-in-txn 0.26, other@cpu 0.20
- ('alone', 'base-log-nocache'): save-lock@Lock:advisory 13.53, lock-holder@active 0.67, save@cpu 0.45, lock-holder@idle-in-txn 0.33, other@idle-in-txn 0.28, other@cpu 0.19
- ('alone', 'head-fallback'): save@Lock:advisory 13.79, other@cpu 1.10, lock-holder@active 1.00, save@cpu 0.77, other@idle-in-txn 0.44, save@IO:WALSync 0.24
- ('alone', 'head-log+cache'): save@Lock:advisory 11.89, lock-holder@active 1.00, save@cpu 0.84, log-write@idle-in-txn 0.37, other@cpu 0.22, save@IO:WALSync 0.16
- ('alone', 'head-log-nocache'): save@Lock:advisory 11.84, lock-holder@active 1.00, save@cpu 0.75, log-write@idle-in-txn 0.40, other@cpu 0.24, save@IO:WALSync 0.23
- ('beside', 'base-fallback'): save-lock@Lock:advisory 8.52, other@idle-in-txn 4.71, other@cpu 1.79, txn@idle-in-txn 1.21, lock-holder@idle-in-txn 0.55, lock-holder@active 0.45
- ('beside', 'base-log+cache'): save-lock@Lock:advisory 8.83, other@idle-in-txn 0.93, lock-holder@idle-in-txn 0.73, log-read@cpu 0.68, log-write@idle-in-txn 0.60, txn@idle-in-txn 0.58
- ('beside', 'base-log-nocache'): save-lock@Lock:advisory 9.40, log-read@cpu 0.87, lock-holder@idle-in-txn 0.75, other@idle-in-txn 0.68, txn@idle-in-txn 0.37, log-write@idle-in-txn 0.33
- ('beside', 'head-fallback'): other@idle-in-txn 6.86, save@Lock:advisory 2.49, txn@idle-in-txn 1.78, other@cpu 1.62, lock-holder@active 0.89, save@cpu 0.66
- ('beside', 'head-log+cache'): log-write@idle-in-txn 1.87, txn@idle-in-txn 0.93, log-read@cpu 0.47, lock-holder@active 0.34, log-write@Lock:transactionid 0.19, save@cpu 0.17
- ('beside', 'head-log-nocache'): log-write@idle-in-txn 1.40, log-read@cpu 0.81, txn@idle-in-txn 0.63, lock-holder@active 0.59, save@Lock:advisory 0.46, save@cpu 0.31
