## matrix

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 7,703 | 0.473 [0.466–0.480] | 4.30 | 77.0 | 12.6 | 29.8 | 100 | 13.0 |
| R=10 W=16 | head-log+cache | 2 | 7,549 | 0.471 | 4.37 | 75.5 | 10.8 | 22.5 | 100.0 | 13.0 |
| R=100 W=16 | base-log+cache | 2 | 9,360 [9,214–9,505] | 4.79 [4.74–4.84] | 15.9 | 93.6 [92.1–95.0] | 51.3 [50.4–52.2] | 138 | 100 | 66.0 |
| R=100 W=16 | head-log+cache | 2 | 9,871 [9,439–10,304] | 4.63 [4.40–4.86] | 13.7 | 98.7 [94.4–103.0] | 35.1 [34.1–36.1] | 72.1 | 100 | 66.0 |
| R=500 W=16 | base-log+cache | 2 | 21,365 | 9.23 | 64.2 | 124 | 132 | 222 | 172 | 114 |
| R=500 W=16 | head-log+cache | 2 | 20,175 | 10.2 | 61.5 | 150 | 108 | 171 | 134 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 0.120 [0.118–0.122] | 0.060 | 0.923 | 0.041 | 0.558 | 0.029 | 0.001 |
| R=10 W=16 | head-log+cache | 2 | 0.121 | 0.061 | 0.916 | 0.042 | 0.554 | 0.026 | 0.000 |
| R=100 W=16 | base-log+cache | 2 | 0.111 | 0.055 | 1.04 | 0.043 | 0.640 | 0.056 | 0.002 |
| R=100 W=16 | head-log+cache | 2 | 0.108 [0.106–0.110] | 0.054 | 1.06 | 0.040 | 0.588 | 0.042 | 0.000 |
| R=500 W=16 | base-log+cache | 2 | 0.051 [0.050–0.052] | 0.032 | 1.09 | 0.022 | 0.610 | 1.13 | 0.001 |
| R=500 W=16 | head-log+cache | 2 | 0.057 | 0.033 | 1.16 | 0.016 | 0.605 | 1.85 | 0.000 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 0.132 | 0.257 | 1.00 | 12.8 | 0.009 | 2.96 | 8.50 |
| R=10 W=16 | head-log+cache | 2 | 0.131 | 0.263 | 1.000 | 11.0 | 0.009 | 2.81 | 8.00 |
| R=100 W=16 | base-log+cache | 2 | 0.106 | 0.743 | 1.00 | 50.9 | 0.012 | 11.7 | 20.0 |
| R=100 W=16 | head-log+cache | 2 | 0.106 | 0.718 | 1.000 | 35.0 | 0.011 | 10.5 | 20.0 |
| R=500 W=16 | base-log+cache | 2 | 0.045 | 0.412 | 1.000 | 90.1 | 38.6 | 20.0 | 20.0 |
| R=500 W=16 | head-log+cache | 2 | 0.047 | 0.463 | 1.000 | 71.0 | 35.5 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | idle in txn | lock held | lock held idle share |
|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 121, 121 | 13.5 | 0.000 | 0.176 | 0.147 | 0.000 |
| R=10 W=16 | head-log+cache | 2 | 121, 121 | 13.6 | 0.001 | 0.000 | 0.159 | 0.000 |
| R=100 W=16 | base-log+cache | 2 | 120, 120 | 20.9 | 0.002 | 1.28 | 0.156 | 0.000 |
| R=100 W=16 | head-log+cache | 2 | 121, 120 | 19.9 | 0.004 | 0.000 | 0.169 | 0.000 |
| R=500 W=16 | base-log+cache | 2 | 124, 123 | 24.0 | 0.073 | 2.90 | 0.377 | 0.000 |
| R=500 W=16 | head-log+cache | 2 | 123, 123 | 25.5 | 0.195 | 0.000 | 0.455 | 0.000 |

| cell | mechanism | reps | afterSave ms/save | log-write idle in txn | log-write lock wait | log-write active |
|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 7.06 | 0.131 | 0.000 | 0.035 |
| R=10 W=16 | head-log+cache | 2 | 5.16 | 0.000 | 0.000 | 0.065 |
| R=100 W=16 | base-log+cache | 2 | 35.7 | 0.901 | 0.008 | 0.069 |
| R=100 W=16 | head-log+cache | 2 | 20.7 [19.8–21.6] | 0.000 | 0.000 | 0.164 |
| R=500 W=16 | base-log+cache | 2 | 60.1 | 1.92 | 0.147 | 0.071 |
| R=500 W=16 | head-log+cache | 2 | 37.9 | 0.000 | 0.003 | 0.161 |

Wait profile (mean active backends per sample, top states):

- (10, 16, 'base-log+cache'): log-read@cpu 0.23, lock-holder@active 0.15, log-write@idle-in-txn 0.13, save@cpu 0.10, other@cpu 0.05, save@IO:WALSync 0.05
- (10, 16, 'head-log+cache'): log-read@cpu 0.25, lock-holder@active 0.16, save@cpu 0.11, log-read@Client:ClientRead 0.04, save@IO:WALSync 0.04, other@cpu 0.04
- (100, 16, 'base-log+cache'): log-read@cpu 0.92, log-write@idle-in-txn 0.90, txn@idle-in-txn 0.38, save@cpu 0.17, lock-holder@active 0.16, log-read@Client:ClientRead 0.11
- (100, 16, 'head-log+cache'): log-read@cpu 0.78, save@cpu 0.19, lock-holder@active 0.17, log-read@Client:ClientRead 0.11, log-write@IO:WALSync 0.09, other@cpu 0.06
- (500, 16, 'base-log+cache'): log-write@idle-in-txn 1.92, txn@idle-in-txn 0.99, log-read@cpu 0.55, lock-holder@active 0.38, save@cpu 0.16, log-write@Lock:transactionid 0.14
- (500, 16, 'head-log+cache'): log-read@cpu 0.54, lock-holder@active 0.45, save@cpu 0.21, save@Lock:advisory 0.19, other@cpu 0.13, log-write@cpu 0.10
