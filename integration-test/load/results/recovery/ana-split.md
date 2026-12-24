## split

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 490 [482–498] | 2.03 [2.01–2.06] | 19.5 | 619 [609–628] | 24.7 [24.1–25.2] | 41.2 | 0.791 | – |
| alone | base-log+cache | 2 | 510 [496–525] | 0.567 [0.484–0.650] | 4.06 | 545 [484–606] | 29.3 [25.9–32.6] | 42.0 | 0.945 | 20.0 |
| alone | head-fallback | 2 | 492 [487–498] | 2.16 [2.04–2.29] | 18.7 | 608 [593–623] | 25.2 [24.7–25.7] | 41.1 | 0.810 | – |
| alone | head-log+cache | 2 | 510 [487–532] | 0.604 [0.530–0.678] | 4.19 | 530 [464–596] | 30.2 [26.4–34.0] | 42.0 | 0.972 | 20.0 |
| beside | base-fallback | 2 | 8,568 [8,481–8,654] | 57.4 | 85.0 | 400 [393–407] | 39.1 [38.4–39.9] | 61.0 | 21.4 | – |
| beside | base-log+cache | 2 | 24,109 [23,406–24,812] | 8.02 [7.84–8.20] | 47.9 | 180 [175–185] | 91.9 [89.3–94.5] | 128 | 134 | 114 |
| beside | head-fallback | 2 | 8,563 [8,224–8,902] | 57.6 [55.5–59.7] | 85.0 | 401 [374–427] | 39.4 [36.7–42.1] | 58.0 | 21.4 | – |
| beside | head-log+cache | 2 | 22,288 [20,990–23,587] | 9.28 [8.53–10.03] | 50.1 | 199 [186–213] | 80.8 [75.6–86.1] | 119 | 112 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 3.62 [3.55–3.69] | 0.028 | 1.77 | 0.915 | 0.000 | 0.000 | 0.001 |
| alone | base-log+cache | 2 | 3.43 [3.33–3.54] | 0.032 | 1.75 | 0.260 | 0.000 | 0.000 | 0.000 |
| alone | head-fallback | 2 | 3.60 [3.54–3.66] | 0.029 | 1.77 | 0.869 | 0.000 | 0.000 | 0.001 |
| alone | head-log+cache | 2 | 3.27 [3.11–3.42] | 0.032 | 1.66 | 0.213 | 0.000 | 0.000 | 0.000 |
| beside | base-fallback | 2 | 0.267 [0.260–0.275] | 0.047 | 2.29 | 0.116 | 0.000 | 0.000 | 0.005 |
| beside | base-log+cache | 2 | 0.048 [0.046–0.050] | 0.027 | 1.15 | 0.012 | 0.000 | 0.000 | 0.000 |
| beside | head-fallback | 2 | 0.267 [0.259–0.275] | 0.047 | 2.28 | 0.117 | 0.000 | 0.000 | 0.004 |
| beside | head-log+cache | 2 | 0.054 [0.050–0.059] | 0.029 | 1.20 | 0.014 | 0.000 | 0.000 | 0.000 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 1.86 | 2.75 | 1.00 | 25.8 | 0.033 | 17.3 | 20.0 |
| alone | base-log+cache | 2 | 0.525 | 0.591 | 1.00 | 29.7 | 0.007 | 16.3 | 20.0 |
| alone | head-fallback | 2 | 1.82 | 2.72 | 1.000 | 26.2 | 0.033 | 17.3 | 20.0 |
| alone | head-log+cache | 2 | 0.521 | 0.603 | 1.02 | 30.6 | 0.008 | 16.3 | 20.0 |
| beside | base-fallback | 2 | 0.435 | 1.66 | 1.00 | 14.5 | 25.4 | 20.0 | 20.0 |
| beside | base-log+cache | 2 | 0.048 | 0.393 | 1.00 | 58.4 | 30.3 | 20.0 | 20.0 |
| beside | head-fallback | 2 | 0.438 | 1.66 | 1.00 | 14.5 | 25.6 | 20.0 | 20.0 |
| beside | head-log+cache | 2 | 0.049 | 0.440 | 1.05 | 51.5 | 31.2 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | idle in txn | lock held | lock held idle share |
|---|---|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 51, 51 | 12.3 | 13.9 | 0.557 | 1.00 | 0.000 |
| alone | base-log+cache | 2 | 70, 64 | 12.5 | 12.2 | 0.000 | 1.00 | 0.000 |
| alone | head-fallback | 2 | 53, 53 | 12.1 | 13.9 | 0.528 | 1.00 | 0.000 |
| alone | head-log+cache | 2 | 68, 65 | 12.5 | 12.6 | 0.000 | 1.00 | 0.000 |
| beside | base-fallback | 2 | 90, 90 | 15.0 | 2.86 | 8.58 | 0.917 | 0.000 |
| beside | base-log+cache | 2 | 122, 123 | 20.9 | 0.122 | 0.000 | 0.445 | 0.000 |
| beside | head-fallback | 2 | 89, 91 | 15.0 | 2.85 | 8.73 | 0.905 | 0.000 |
| beside | head-log+cache | 2 | 123, 123 | 22.5 | 0.212 | 0.000 | 0.586 | 0.000 |

| cell | mechanism | reps | afterSave ms/save | log-write idle in txn | log-write lock wait | log-write active |
|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| alone | base-log+cache | 2 | 2.85 [2.31–3.40] | 0.000 | 0.009 | 0.448 |
| alone | head-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| alone | head-log+cache | 2 | 2.19 [1.80–2.57] | 0.000 | 0.010 | 0.379 |
| beside | base-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| beside | base-log+cache | 2 | 31.6 [30.7–32.5] | 0.000 | 0.002 | 0.132 |
| beside | head-fallback | 2 | 0.000 | 0.000 | 0.000 | 0.000 |
| beside | head-log+cache | 2 | 20.5 [19.1–22.0] | 0.000 | 0.003 | 0.162 |

| cell | mechanism | reps | writes/s | mark lag p50 | mark lag p99 | mark lag max |
|---|---|---|---|---|---|---|
| alone | base-fallback | 2 | 619 | – | – | – |
| alone | base-log+cache | 2 | 545 | – | – | – |
| alone | head-fallback | 2 | 608 | – | – | – |
| alone | head-log+cache | 2 | 530 | 41.5 | 69.5 | 74.5 |
| beside | base-fallback | 2 | 400 | – | – | – |
| beside | base-log+cache | 2 | 180 | – | – | – |
| beside | head-fallback | 2 | 401 | – | – | – |
| beside | head-log+cache | 2 | 199 | 24.5 | 37.5 | 38.5 |

Wait profile (mean active backends per sample, top states):

- ('alone', 'base-fallback'): save@Lock:advisory 13.93, lock-holder@active 1.00, save@cpu 0.83, other@cpu 0.69, other@idle-in-txn 0.45, save@IO:WALSync 0.19
- ('alone', 'base-log+cache'): save@Lock:advisory 12.20, lock-holder@active 1.00, save@cpu 0.81, other@cpu 0.24, log-write@IO:WALSync 0.18, log-write@cpu 0.17
- ('alone', 'head-fallback'): save@Lock:advisory 13.87, lock-holder@active 1.00, save@cpu 0.83, other@cpu 0.66, other@idle-in-txn 0.43, save@IO:WALSync 0.20
- ('alone', 'head-log+cache'): save@Lock:advisory 12.63, lock-holder@active 1.00, save@cpu 0.80, other@cpu 0.22, save@IO:WALSync 0.17, log-write@cpu 0.14
- ('beside', 'base-fallback'): other@idle-in-txn 6.76, save@Lock:advisory 2.86, txn@idle-in-txn 1.82, other@cpu 1.42, lock-holder@active 0.92, save@cpu 0.69
- ('beside', 'base-log+cache'): log-read@cpu 0.47, lock-holder@active 0.44, save@cpu 0.19, other@cpu 0.14, save@Lock:advisory 0.12, log-write@cpu 0.08
- ('beside', 'head-fallback'): other@idle-in-txn 6.91, save@Lock:advisory 2.85, txn@idle-in-txn 1.82, other@cpu 1.43, lock-holder@active 0.91, save@cpu 0.71
- ('beside', 'head-log+cache'): lock-holder@active 0.59, log-read@cpu 0.48, save@cpu 0.27, save@Lock:advisory 0.21, other@cpu 0.18, log-write@cpu 0.10
