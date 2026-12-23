## matrix

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 2,508 | 3.33 [3.28–3.38] | 13.3 | 25.1 | 6.10 [6.03–6.17] | 13.4 | 100.0 | – |
| R=10 W=16 | base-log+cache | 2 | 10,516 [10,314–10,718] | 0.432 [0.427–0.437] | 2.74 | 105 [103–107] | 9.54 [9.38–9.69] | 21.6 | 100.0 | 13.0 |
| R=10 W=16 | head-fallback | 2 | 2,488 | 3.35 [3.31–3.38] | 13.5 | 24.9 | 4.12 [4.07–4.17] | 9.43 | 100 | – |
| R=10 W=16 | head-log+cache | 2 | 9,952 [9,113–10,791] | 0.427 [0.413–0.442] | 3.02 | 99.5 [91.1–107.9] | 8.84 [7.95–9.73] | 26.7 | 100 | 13.0 |
| R=100 W=16 | base-fallback | 2 | 4,215 | 22.9 | 40.8 | 42.2 | 18.8 | 31.8 | 100 | – |
| R=100 W=16 | base-log+cache | 2 | 17,022 | 2.59 | 11.2 | 88.5 | 182 | 229 | 192 | 66.0 |
| R=100 W=16 | head-fallback | 2 | 4,264 [4,197–4,331] | 22.7 [22.3–23.1] | 40.5 | 42.6 [42.0–43.3] | 14.5 [14.3–14.7] | 25.9 | 100 | – |
| R=100 W=16 | head-log+cache | 2 | 14,440 | 3.29 | 8.35 | 144 | 34.4 | 67.3 | 100 | 66.0 |
| R=500 W=16 | base-fallback | 2 | 7,844 [7,591–8,098] | 62.6 [61.0–64.2] | 91.8 | 78.5 [75.9–81.0] | 40.6 [39.3–41.8] | 61.4 | 100.0 | – |
| R=500 W=16 | base-log+cache | 2 | 31,866 [26,718–37,013] | 5.44 [4.64–6.24] | 66.5 | 57.0 [47.4–66.5] | 289 [243–336] | 375 | 560 | 114 |
| R=500 W=16 | head-fallback | 2 | 8,296 | 59.4 | 86.0 | 83.0 | 33.2 | 51.1 | 100.0 | – |
| R=500 W=16 | head-log+cache | 2 | 26,499 [22,530–30,468] | 7.38 [6.20–8.55] | 51.9 | 155 [130–179] | 110 [94–127] | 173 | 172 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 0.965 [0.954–0.975] | 0.482 | 2.42 | 0.716 | 0.322 | 0.005 | 0.069 |
| R=10 W=16 | base-log+cache | 2 | 0.084 [0.082–0.085] | 0.042 | 0.880 | 0.029 | 0.341 | 0.006 | 0.002 |
| R=10 W=16 | head-fallback | 2 | 0.977 | 0.488 | 2.43 | 0.732 | 0.341 | 0.015 | 0.077 |
| R=10 W=16 | head-log+cache | 2 | 0.089 [0.081–0.096] | 0.044 | 0.876 | 0.031 | 0.393 | 0.147 | 0.001 |
| R=100 W=16 | base-fallback | 2 | 0.610 | 0.305 | 2.57 | 0.566 | 0.416 | 0.009 | 0.047 |
| R=100 W=16 | base-log+cache | 2 | 0.053 | 0.035 | 0.905 | 0.018 | 0.387 | 137 | 0.002 |
| R=100 W=16 | head-fallback | 2 | 0.604 [0.591–0.616] | 0.302 | 2.57 | 0.562 | 0.456 | 0.018 | 0.047 |
| R=100 W=16 | head-log+cache | 2 | 0.070 | 0.035 | 1.01 | 0.028 | 0.402 | 0.016 | 0.001 |
| R=500 W=16 | base-fallback | 2 | 0.323 [0.312–0.334] | 0.162 | 2.53 | 0.313 | 0.436 | 0.893 | 0.025 |
| R=500 W=16 | base-log+cache | 2 | 0.025 [0.021–0.029] | 0.021 | 0.772 | 0.008 | 0.499 | 162 | 0.002 |
| R=500 W=16 | head-fallback | 2 | 0.308 | 0.154 | 2.56 | 0.302 | 0.424 | 0.162 | 0.023 |
| R=500 W=16 | head-log+cache | 2 | 0.041 [0.034–0.048] | 0.026 | 1.05 | 0.019 | 0.495 | 0.911 | 0.001 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 1.85 | 3.53 | 1.00 | 6.46 | 0.007 | 9.02 | 11.0 |
| R=10 W=16 | base-log+cache | 2 | 0.143 | 0.186 | 1.000 | 9.84 | 0.008 | 3.00 | 8.00 |
| R=10 W=16 | head-fallback | 2 | 1.85 | 3.57 | 1.00 | 4.53 | 0.007 | 8.98 | 11.0 |
| R=10 W=16 | head-log+cache | 2 | 0.144 | 0.202 | 1.00 | 9.45 | 0.008 | 2.92 | 11.5 |
| R=100 W=16 | base-fallback | 2 | 1.12 | 4.62 | 1.00 | 11.7 | 7.43 | 20.0 | 20.0 |
| R=100 W=16 | base-log+cache | 2 | 0.090 | 0.253 | 1.000 | 177 | 3.70 | 20.0 | 20.0 |
| R=100 W=16 | head-fallback | 2 | 1.12 | 4.61 | 1.00 | 7.55 | 7.33 | 20.0 | 20.0 |
| R=100 W=16 | head-log+cache | 2 | 0.111 | 0.511 | 1.00 | 32.5 | 0.012 | 12.1 | 20.0 |
| R=500 W=16 | base-fallback | 2 | 0.505 | 2.41 | 1.00 | 13.9 | 27.1 | 20.0 | 20.0 |
| R=500 W=16 | base-log+cache | 2 | 0.037 | 0.216 | 1.000 | 239 | 49.1 | 20.0 | 20.0 |
| R=500 W=16 | head-fallback | 2 | 0.504 | 2.33 | 1.000 | 8.02 | 25.5 | 20.0 | 20.0 |
| R=500 W=16 | head-log+cache | 2 | 0.046 | 0.344 | 1.000 | 73.5 | 32.5 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | idle in txn | lock held | lock held idle share |
|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 68, 67 | 13.0 | 0.000 | 4.79 | 0.086 | 0.612 |
| R=10 W=16 | base-log+cache | 2 | 120, 120 | 12.1 | 0.000 | 0.647 | 0.291 | 0.536 |
| R=10 W=16 | head-fallback | 2 | 67, 66 | 13.1 | 0.000 | 4.46 | 0.056 | 0.000 |
| R=10 W=16 | head-log+cache | 2 | 119, 120 | 12.3 | 0.013 | 0.175 | 0.140 | 0.000 |
| R=100 W=16 | base-fallback | 2 | 72, 71 | 14.0 | 0.000 | 11.7 | 0.268 | 0.650 |
| R=100 W=16 | base-log+cache | 2 | 121, 121 | 14.3 | 12.1 | 3.09 | 1.00 | 0.796 |
| R=100 W=16 | head-fallback | 2 | 72, 71 | 14.3 | 0.000 | 11.5 | 0.105 | 0.000 |
| R=100 W=16 | head-log+cache | 2 | 120, 120 | 16.1 | 0.002 | 1.28 | 0.103 | 0.000 |
| R=500 W=16 | base-fallback | 2 | 75, 76 | 14.8 | 0.061 | 12.1 | 0.537 | 0.608 |
| R=500 W=16 | base-log+cache | 2 | 122, 124 | 19.1 | 8.88 | 3.45 | 1.00 | 0.711 |
| R=500 W=16 | head-fallback | 2 | 75, 74 | 14.7 | 0.007 | 10.9 | 0.222 | 0.000 |
| R=500 W=16 | head-log+cache | 2 | 122, 124 | 20.5 | 0.068 | 2.84 | 0.362 | 0.000 |

Wait profile (mean active backends per sample, top states):

- (10, 16, 'base-fallback'): other@idle-in-txn 3.71, other@cpu 1.82, txn@idle-in-txn 0.99, other@Client:ClientRead 0.12, lock-holder@idle-in-txn 0.05, lock-holder@active 0.04
- (10, 16, 'base-log+cache'): other@idle-in-txn 0.17, log-read@cpu 0.17, lock-holder@idle-in-txn 0.16, lock-holder@active 0.14, log-write@idle-in-txn 0.11, txn@idle-in-txn 0.09
- (10, 16, 'head-fallback'): other@idle-in-txn 3.60, other@cpu 1.95, txn@idle-in-txn 0.86, other@Client:ClientRead 0.07, lock-holder@active 0.06, save@cpu 0.04
- (10, 16, 'head-log+cache'): log-read@cpu 0.17, lock-holder@active 0.14, log-write@idle-in-txn 0.11, save@cpu 0.08, txn@idle-in-txn 0.06, save@IO:WALSync 0.05
- (100, 16, 'base-fallback'): other@idle-in-txn 9.05, other@cpu 2.51, txn@idle-in-txn 2.36, lock-holder@idle-in-txn 0.17, other@Client:ClientRead 0.13, lock-holder@active 0.09
- (100, 16, 'base-log+cache'): save-lock@Lock:advisory 12.06, lock-holder@idle-in-txn 0.80, log-read@cpu 0.71, other@idle-in-txn 0.69, save@idle-in-txn 0.47, txn@idle-in-txn 0.45
- (100, 16, 'head-fallback'): other@idle-in-txn 9.12, other@cpu 2.49, txn@idle-in-txn 2.34, other@Client:ClientRead 0.15, lock-holder@active 0.10, save@cpu 0.06
- (100, 16, 'head-log+cache'): log-write@idle-in-txn 0.89, log-read@cpu 0.84, txn@idle-in-txn 0.39, save@cpu 0.15, log-read@Client:ClientRead 0.12, lock-holder@active 0.10
- (500, 16, 'base-fallback'): other@idle-in-txn 9.08, other@cpu 2.40, txn@idle-in-txn 2.39, lock-holder@idle-in-txn 0.33, lock-holder@active 0.21, save@idle-in-txn 0.16
- (500, 16, 'base-log+cache'): save-lock@Lock:advisory 8.88, other@idle-in-txn 0.93, log-read@cpu 0.75, lock-holder@idle-in-txn 0.71, txn@idle-in-txn 0.60, log-write@idle-in-txn 0.54
- (500, 16, 'head-fallback'): other@idle-in-txn 8.78, other@cpu 2.73, txn@idle-in-txn 2.12, lock-holder@active 0.22, other@Client:ClientRead 0.17, save@cpu 0.12
- (500, 16, 'head-log+cache'): log-write@idle-in-txn 1.87, txn@idle-in-txn 0.98, log-read@cpu 0.53, lock-holder@active 0.36, save@cpu 0.17, log-write@Lock:transactionid 0.15
