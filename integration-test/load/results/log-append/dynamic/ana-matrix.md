## dynamic/matrix

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 7,504 [7,382–7,625] | 0.491 [0.482–0.499] | 4.34 | 75.0 [73.8–76.2] | 12.5 | 36.2 | 100.0 | 13.0 |
| R=10 W=16 | head-log+cache | 2 | 7,463 [7,110–7,816] | 0.479 [0.452–0.507] | 4.45 | 74.6 [71.1–78.2] | 11.4 [11.1–11.8] | 24.2 | 100.0 | 13.0 |
| R=100 W=16 | base-log+cache | 2 | 10,095 | 4.49 | 13.3 | 101 | 48.5 | 105 | 100.0 | 66.0 |
| R=100 W=16 | head-log+cache | 2 | 9,930 [9,267–10,593] | 4.60 [4.25–4.94] | 13.6 | 99.3 [92.7–105.9] | 35.9 [33.6–38.3] | 73.7 | 100.0 | 66.0 |
| R=500 W=16 | base-log+cache | 2 | 21,180 [20,336–22,024] | 9.37 [8.91–9.82] | 64.8 | 122 [118–127] | 134 [130–139] | 223 | 173 | 114 |
| R=500 W=16 | head-log+cache | 2 | 19,795 [18,810–20,781] | 10.4 [9.8–11.0] | 63.7 | 146 [140–152] | 111 [107–116] | 168 | 136 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 0.120 | 0.060 | 0.900 | 0.041 | 0.570 | 0.531 | 0.001 |
| R=10 W=16 | head-log+cache | 2 | 0.125 [0.121–0.129] | 0.063 | 0.933 | 0.042 | 0.569 | 0.039 | 0.000 |
| R=100 W=16 | base-log+cache | 2 | 0.109 | 0.055 | 1.10 | 0.042 | 0.632 | 0.083 | 0.002 |
| R=100 W=16 | head-log+cache | 2 | 0.112 [0.107–0.116] | 0.056 | 1.11 | 0.041 | 0.584 | 0.052 | 0.000 |
| R=500 W=16 | base-log+cache | 2 | 0.052 [0.050–0.054] | 0.033 | 1.09 | 0.023 | 0.615 | 1.20 | 0.002 |
| R=500 W=16 | head-log+cache | 2 | 0.060 [0.058–0.063] | 0.035 | 1.19 | 0.017 | 0.600 | 1.75 | 0.000 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 0.130 | 0.257 | 1.00 | 13.4 | 0.010 | 2.93 | 14.0 |
| R=10 W=16 | head-log+cache | 2 | 0.130 | 0.264 | 1.000 | 11.6 | 0.009 | 2.83 | 9.00 |
| R=100 W=16 | base-log+cache | 2 | 0.105 | 0.706 | 1.000 | 47.2 | 0.012 | 11.9 | 20.0 |
| R=100 W=16 | head-log+cache | 2 | 0.106 | 0.715 | 1.00 | 35.6 | 0.010 | 10.6 | 20.0 |
| R=500 W=16 | base-log+cache | 2 | 0.044 | 0.415 | 1.000 | 91.7 | 39.1 | 20.0 | 20.0 |
| R=500 W=16 | head-log+cache | 2 | 0.047 | 0.478 | 1.00 | 72.4 | 37.3 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | idle in txn | lock held | lock held idle share |
|---|---|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 120, 120 | 13.6 | 0.041 | 0.178 | 0.172 | 0.000 |
| R=10 W=16 | head-log+cache | 2 | 120, 121 | 13.7 | 0.005 | 0.000 | 0.159 | 0.000 |
| R=100 W=16 | base-log+cache | 2 | 121, 120 | 19.2 | 0.004 | 1.24 | 0.185 | 0.000 |
| R=100 W=16 | head-log+cache | 2 | 119, 120 | 20.1 | 0.004 | 0.000 | 0.173 | 0.000 |
| R=500 W=16 | base-log+cache | 2 | 122, 124 | 23.7 | 0.085 | 2.86 | 0.357 | 0.000 |
| R=500 W=16 | head-log+cache | 2 | 122, 122 | 24.9 | 0.150 | 0.000 | 0.475 | 0.000 |

| cell | mechanism | reps | afterSave ms/save | log-write idle in txn | log-write lock wait | log-write active |
|---|---|---|---|---|---|---|
| R=10 W=16 | base-log+cache | 2 | 7.06 [6.94–7.18] | 0.107 | 0.001 | 0.020 |
| R=10 W=16 | head-log+cache | 2 | 5.78 [5.63–5.93] | 0.000 | 0.000 | 0.085 |
| R=100 W=16 | base-log+cache | 2 | 32.9 [32.4–33.4] | 0.871 | 0.015 | 0.061 |
| R=100 W=16 | head-log+cache | 2 | 21.0 [19.6–22.4] | 0.000 | 0.000 | 0.198 |
| R=500 W=16 | base-log+cache | 2 | 61.5 [59.2–63.8] | 1.90 | 0.177 | 0.077 |
| R=500 W=16 | head-log+cache | 2 | 39.0 [37.4–40.5] | 0.000 | 0.004 | 0.179 |

Wait profile (mean active backends per sample, top states):

- (10, 16, 'base-log+cache'): log-read@cpu 0.22, lock-holder@active 0.17, save@cpu 0.11, log-write@idle-in-txn 0.11, txn@idle-in-txn 0.07, save@IO:WALSync 0.05
- (10, 16, 'head-log+cache'): log-read@cpu 0.25, lock-holder@active 0.16, save@cpu 0.10, other@cpu 0.05, log-write@cpu 0.05, log-read@Client:ClientRead 0.04
- (100, 16, 'base-log+cache'): log-read@cpu 0.89, log-write@idle-in-txn 0.87, txn@idle-in-txn 0.37, save@cpu 0.20, lock-holder@active 0.18, log-read@Client:ClientRead 0.10
- (100, 16, 'head-log+cache'): log-read@cpu 0.94, save@cpu 0.20, lock-holder@active 0.17, log-read@Client:ClientRead 0.12, log-write@cpu 0.11, log-write@IO:WALSync 0.07
- (500, 16, 'base-log+cache'): log-write@idle-in-txn 1.90, txn@idle-in-txn 0.96, log-read@cpu 0.59, lock-holder@active 0.36, save@cpu 0.18, log-write@Lock:transactionid 0.16
- (500, 16, 'head-log+cache'): log-read@cpu 0.59, lock-holder@active 0.47, save@cpu 0.21, save@Lock:advisory 0.15, other@cpu 0.15, log-write@cpu 0.13
