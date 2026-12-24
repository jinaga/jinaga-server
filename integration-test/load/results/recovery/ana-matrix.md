## matrix

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 2,932 [2,871–2,992] | 2.47 [2.40–2.54] | 13.6 | 29.3 [28.7–29.9] | 4.11 [3.97–4.25] | 10.9 | 100 | – |
| R=10 W=16 | base-log+cache | 2 | 9,152 [9,018–9,287] | 0.409 | 3.82 | 91.5 [90.2–92.9] | 9.23 [8.99–9.47] | 18.5 | 100 | 13.0 |
| R=10 W=16 | head-fallback | 2 | 2,979 [2,929–3,029] | 2.41 | 13.6 | 29.8 [29.3–30.3] | 4.15 [4.02–4.29] | 11.4 | 100 | – |
| R=10 W=16 | head-log+cache | 2 | 9,269 | 0.417 [0.399–0.436] | 3.68 | 92.7 | 7.57 | 15.4 | 100.0 | 13.0 |
| R=100 W=16 | base-fallback | 2 | 4,045 [3,885–4,204] | 23.8 [22.8–24.8] | 43.1 | 40.5 [38.9–42.0] | 15.6 [15.0–16.3] | 29.1 | 100.0 | – |
| R=100 W=16 | base-log+cache | 2 | 12,053 [11,902–12,204] | 3.82 | 10.3 | 121 [119–122] | 29.2 [28.7–29.7] | 58.1 | 100.0 | 66.0 |
| R=100 W=16 | head-fallback | 2 | 3,867 [3,784–3,950] | 24.9 [24.3–25.4] | 45.2 | 38.7 [37.8–39.5] | 16.1 [15.8–16.4] | 29.1 | 100.0 | – |
| R=100 W=16 | head-log+cache | 2 | 12,145 [11,820–12,470] | 3.80 [3.70–3.89] | 10.2 | 121 [118–125] | 21.2 [20.8–21.7] | 41.4 | 100.0 | 66.0 |
| R=500 W=16 | base-fallback | 2 | 7,036 [6,963–7,109] | 70.4 | 99.4 | 70.4 [69.7–71.1] | 39.7 | 59.9 | 100.0 | – |
| R=500 W=16 | base-log+cache | 2 | 22,651 [21,996–23,306] | 8.55 [8.34–8.75] | 53.0 | 170 [165–175] | 97.0 [94.3–99.6] | 139 | 133 | 114 |
| R=500 W=16 | head-fallback | 2 | 6,882 [6,666–7,098] | 71.8 [69.2–74.5] | 106 | 68.8 [66.7–71.0] | 40.4 [39.1–41.8] | 64.6 | 100.0 | – |
| R=500 W=16 | head-log+cache | 2 | 22,211 [21,986–22,435] | 9.05 | 49.9 | 200 [198–202] | 80.4 | 116 | 111 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 0.753 [0.733–0.773] | 0.377 | 2.21 | 0.426 | 0.000 | 0.000 | 0.069 |
| R=10 W=16 | base-log+cache | 2 | 0.104 [0.102–0.107] | 0.052 | 0.954 | 0.035 | 0.000 | 0.000 | 0.000 |
| R=10 W=16 | head-fallback | 2 | 0.734 [0.719–0.749] | 0.367 | 2.19 | 0.412 | 0.000 | 0.000 | 0.067 |
| R=10 W=16 | head-log+cache | 2 | 0.100 | 0.050 | 0.926 | 0.034 | 0.000 | 0.000 | 0.000 |
| R=100 W=16 | base-fallback | 2 | 0.585 [0.565–0.605] | 0.292 | 2.36 | 0.444 | 0.000 | 0.000 | 0.052 |
| R=100 W=16 | base-log+cache | 2 | 0.088 [0.087–0.089] | 0.044 | 1.06 | 0.032 | 0.000 | 0.000 | 0.000 |
| R=100 W=16 | head-fallback | 2 | 0.616 [0.596–0.636] | 0.308 | 2.38 | 0.490 | 0.000 | 0.000 | 0.052 |
| R=100 W=16 | head-log+cache | 2 | 0.086 [0.082–0.089] | 0.043 | 1.04 | 0.030 | 0.000 | 0.000 | 0.000 |
| R=500 W=16 | base-fallback | 2 | 0.337 [0.331–0.343] | 0.169 | 2.37 | 0.316 | 0.000 | 0.000 | 0.029 |
| R=500 W=16 | base-log+cache | 2 | 0.051 [0.049–0.053] | 0.029 | 1.15 | 0.013 | 0.000 | 0.000 | 0.000 |
| R=500 W=16 | head-fallback | 2 | 0.343 [0.332–0.354] | 0.171 | 2.36 | 0.306 | 0.000 | 0.000 | 0.026 |
| R=500 W=16 | head-log+cache | 2 | 0.053 [0.052–0.054] | 0.028 | 1.17 | 0.013 | 0.000 | 0.000 | 0.000 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 1.83 | 3.01 | 1.00 | 4.60 | 0.004 | 8.96 | 11.0 |
| R=10 W=16 | base-log+cache | 2 | 0.138 | 0.228 | 1.00 | 9.31 | 0.007 | 2.94 | 8.50 |
| R=10 W=16 | head-fallback | 2 | 1.84 | 2.97 | 1.00 | 4.66 | 0.004 | 8.98 | 11.0 |
| R=10 W=16 | head-log+cache | 2 | 0.140 | 0.224 | 1.11 | 8.00 | 0.007 | 2.81 | 8.50 |
| R=100 W=16 | base-fallback | 2 | 1.12 | 4.86 | 1.000 | 8.31 | 7.84 | 20.0 | 20.0 |
| R=100 W=16 | base-log+cache | 2 | 0.110 | 0.611 | 1.00 | 28.5 | 0.008 | 10.8 | 20.0 |
| R=100 W=16 | head-fallback | 2 | 1.13 | 5.08 | 1.00 | 8.49 | 8.09 | 20.0 | 20.0 |
| R=100 W=16 | head-log+cache | 2 | 0.109 | 0.597 | 1.08 | 21.9 | 0.010 | 9.89 | 20.0 |
| R=500 W=16 | base-fallback | 2 | 0.505 | 2.74 | 1.000 | 9.84 | 30.3 | 20.0 | 20.0 |
| R=500 W=16 | base-log+cache | 2 | 0.048 | 0.423 | 1.000 | 61.3 | 32.8 | 20.0 | 20.0 |
| R=500 W=16 | head-fallback | 2 | 0.501 | 2.80 | 1.000 | 10.1 | 30.9 | 20.0 | 20.0 |
| R=500 W=16 | head-log+cache | 2 | 0.050 | 0.449 | 1.05 | 50.0 | 31.8 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | idle in txn | lock held | lock held idle share |
|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 86, 85 | 13.7 | 0.000 | 4.81 | 0.034 | 0.000 |
| R=10 W=16 | base-log+cache | 2 | 122, 122 | 13.0 | 0.004 | 0.000 | 0.163 | 0.000 |
| R=10 W=16 | head-fallback | 2 | 86, 85 | 13.7 | 0.000 | 4.78 | 0.058 | 0.000 |
| R=10 W=16 | head-log+cache | 2 | 122, 122 | 12.9 | 0.000 | 0.000 | 0.154 | 0.000 |
| R=100 W=16 | base-fallback | 2 | 83, 81 | 15.1 | 0.000 | 11.9 | 0.096 | 0.000 |
| R=100 W=16 | base-log+cache | 2 | 120, 122 | 17.7 | 0.018 | 0.000 | 0.115 | 0.000 |
| R=100 W=16 | head-fallback | 2 | 80, 80 | 15.2 | 0.000 | 11.8 | 0.123 | 0.000 |
| R=100 W=16 | head-log+cache | 2 | 120, 120 | 17.3 | 0.009 | 0.000 | 0.118 | 0.000 |
| R=500 W=16 | base-fallback | 2 | 79, 80 | 16.3 | 0.010 | 11.4 | 0.212 | 0.000 |
| R=500 W=16 | base-log+cache | 2 | 124, 122 | 22.0 | 0.119 | 0.000 | 0.468 | 0.000 |
| R=500 W=16 | head-fallback | 2 | 81, 80 | 16.7 | 0.015 | 11.3 | 0.228 | 0.000 |
| R=500 W=16 | head-log+cache | 2 | 124, 122 | 21.9 | 0.176 | 0.000 | 0.537 | 0.000 |

| cell | mechanism | reps | afterSave ms/save | log-write idle in txn | log-write lock wait | log-write active |
|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=10 W=16 | base-log+cache | 2 | 4.33 [4.25–4.42] | 0.000 | 0.000 | 0.071 |
| R=10 W=16 | head-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=10 W=16 | head-log+cache | 2 | 2.95 | 0.000 | 0.000 | 0.060 |
| R=100 W=16 | base-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=100 W=16 | base-log+cache | 2 | 16.8 [16.6–17.0] | 0.000 | 0.003 | 0.133 |
| R=100 W=16 | head-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=100 W=16 | head-log+cache | 2 | 9.87 [9.64–10.10] | 0.000 | 0.000 | 0.116 |
| R=500 W=16 | base-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=500 W=16 | base-log+cache | 2 | 33.1 [32.4–33.9] | 0.000 | 0.000 | 0.144 |
| R=500 W=16 | head-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=500 W=16 | head-log+cache | 2 | 20.3 [20.0–20.5] | 0.000 | 0.002 | 0.161 |

| cell | mechanism | reps | writes/s | mark lag p50 | mark lag p99 | mark lag max |
|---|---|---|---|---|---|---|
| R=10 W=16 | base-fallback | 2 | 29.3 | – | – | – |
| R=10 W=16 | base-log+cache | 2 | 91.5 | – | – | – |
| R=10 W=16 | head-fallback | 2 | 29.8 | – | – | – |
| R=10 W=16 | head-log+cache | 2 | 92.7 | 5.00 | 12.5 | 15.0 |
| R=100 W=16 | base-fallback | 2 | 40.5 | – | – | – |
| R=100 W=16 | base-log+cache | 2 | 121 | – | – | – |
| R=100 W=16 | head-fallback | 2 | 38.7 | – | – | – |
| R=100 W=16 | head-log+cache | 2 | 121 | 8.00 | 17.5 | 19.5 |
| R=500 W=16 | base-fallback | 2 | 70.4 | – | – | – |
| R=500 W=16 | base-log+cache | 2 | 170 | – | – | – |
| R=500 W=16 | head-fallback | 2 | 68.8 | – | – | – |
| R=500 W=16 | head-log+cache | 2 | 200 | 25.0 | 37.5 | 41.0 |

Wait profile (mean active backends per sample, top states):

- (10, 16, 'base-fallback'): other@idle-in-txn 3.80, other@cpu 1.43, txn@idle-in-txn 1.01, other@Client:ClientRead 0.10, save@cpu 0.03, lock-holder@active 0.03
- (10, 16, 'base-log+cache'): log-read@cpu 0.23, lock-holder@active 0.16, save@cpu 0.11, log-read@Client:ClientRead 0.07, save@IO:WALSync 0.05, other@cpu 0.04
- (10, 16, 'head-fallback'): other@idle-in-txn 3.80, other@cpu 1.35, txn@idle-in-txn 0.98, other@Client:ClientRead 0.12, lock-holder@active 0.06, save@cpu 0.04
- (10, 16, 'head-log+cache'): log-read@cpu 0.21, lock-holder@active 0.15, save@cpu 0.10, log-read@Client:ClientRead 0.05, save@IO:WALSync 0.04, other@cpu 0.04
- (100, 16, 'base-fallback'): other@idle-in-txn 9.48, txn@idle-in-txn 2.39, other@cpu 1.99, other@Client:ClientRead 0.16, lock-holder@active 0.10, save@cpu 0.06
- (100, 16, 'base-log+cache'): log-read@cpu 0.99, save@cpu 0.13, lock-holder@active 0.11, log-read@Client:ClientRead 0.11, log-write@IO:WALSync 0.07, save@IO:WALSync 0.04
- (100, 16, 'head-fallback'): other@idle-in-txn 9.37, txn@idle-in-txn 2.39, other@cpu 2.17, other@Client:ClientRead 0.21, lock-holder@active 0.12, save@cpu 0.06
- (100, 16, 'head-log+cache'): log-read@cpu 0.83, save@cpu 0.15, lock-holder@active 0.12, log-read@Client:ClientRead 0.11, log-write@IO:WALSync 0.06, other@cpu 0.06
- (500, 16, 'base-fallback'): other@idle-in-txn 9.11, other@cpu 2.35, txn@idle-in-txn 2.27, lock-holder@active 0.21, other@Client:ClientRead 0.14, save@cpu 0.13
- (500, 16, 'base-log+cache'): log-read@cpu 0.56, lock-holder@active 0.47, save@cpu 0.17, other@cpu 0.15, save@Lock:advisory 0.12, log-write@cpu 0.10
- (500, 16, 'head-fallback'): other@idle-in-txn 9.09, other@cpu 2.27, txn@idle-in-txn 2.25, lock-holder@active 0.23, other@Client:ClientRead 0.16, save@cpu 0.13
- (500, 16, 'head-log+cache'): lock-holder@active 0.54, log-read@cpu 0.47, save@cpu 0.25, other@cpu 0.19, save@Lock:advisory 0.18, log-write@cpu 0.10
