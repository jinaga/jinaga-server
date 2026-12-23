## dynamic/split

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 502 | 0.722 | 6.76 | 453 | 34.4 | 62.0 | 1.11 | 20.0 |
| alone | base-log-nocache | 2 | 492 [482–501] | 1.04 [1.00–1.08] | 10.7 | 434 [411–458] | 35.2 [33.8–36.6] | 77.6 | 1.13 | 20.0 |
| alone | head-log+cache | 2 | 486 [476–497] | 0.737 [0.723–0.751] | 9.43 | 427 [415–438] | 36.6 [35.4–37.8] | 64.6 | 1.14 | 20.0 |
| alone | head-log-nocache | 2 | 472 [464–480] | 1.09 [1.01–1.18] | 11.2 | 420 [412–428] | 36.6 | 68.7 | 1.12 | 20.0 |
| beside | base-log+cache | 2 | 19,702 [18,928–20,476] | 10.1 [9.8–10.5] | 67.2 | 115 [110–119] | 144 [138–150] | 236 | 171 | 114 |
| beside | base-log-nocache | 2 | 11,025 [10,491–11,559] | 42.5 [40.4–44.6] | 69.5 | 179 [170–188] | 89.6 [84.9–94.3] | 150 | 61.5 | 114 |
| beside | head-log+cache | 2 | 18,746 [18,393–19,100] | 10.9 [10.7–11.1] | 66.2 | 139 [136–142] | 117 [113–121] | 185 | 135 | 114 |
| beside | head-log-nocache | 2 | 11,186 [10,351–12,022] | 41.5 [38.7–44.4] | 74.6 | 198 [186–210] | 80.6 [76.1–85.1] | 135 | 56.5 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 3.56 | 0.039 | 1.79 | 0.456 | 0.559 | 25.4 | 0.001 |
| alone | base-log-nocache | 2 | 3.63 | 0.041 | 1.78 | 0.510 | 0.561 | 25.9 | 0.001 |
| alone | head-log+cache | 2 | 3.81 [3.71–3.91] | 0.043 | 1.85 | 0.392 | 0.558 | 27.0 | 0.000 |
| alone | head-log-nocache | 2 | 3.99 | 0.044 | 1.88 | 0.410 | 0.557 | 26.1 | 0.000 |
| beside | base-log+cache | 2 | 0.053 [0.052–0.055] | 0.034 | 1.05 | 0.026 | 0.663 | 1.19 | 0.001 |
| beside | base-log-nocache | 2 | 0.153 [0.147–0.159] | 0.058 | 1.68 | 0.045 | 0.697 | 2.88 | 0.001 |
| beside | head-log+cache | 2 | 0.063 [0.062–0.064] | 0.036 | 1.18 | 0.017 | 0.642 | 1.81 | 0.000 |
| beside | head-log-nocache | 2 | 0.158 [0.150–0.166] | 0.057 | 1.76 | 0.032 | 0.690 | 3.83 | 0.000 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 0.501 | 0.788 | 1.00 | 35.3 | 0.010 | 16.4 | 20.0 |
| alone | base-log-nocache | 2 | 0.965 | 1.45 | 1.00 | 36.9 | 0.018 | 16.7 | 20.0 |
| alone | head-log+cache | 2 | 0.484 | 0.842 | 1.00 | 37.5 | 0.011 | 16.4 | 20.0 |
| alone | head-log-nocache | 2 | 0.923 | 1.68 | 1.00 | 38.0 | 0.042 | 16.7 | 20.0 |
| beside | base-log+cache | 2 | 0.044 | 0.441 | 1.00 | 98.6 | 40.7 | 20.0 | 20.0 |
| beside | base-log-nocache | 2 | 0.217 | 0.987 | 1.00 | 51.0 | 38.3 | 20.0 | 20.0 |
| beside | head-log+cache | 2 | 0.047 | 0.499 | 1.00 | 76.5 | 38.4 | 20.0 | 20.0 |
| beside | head-log-nocache | 2 | 0.215 | 1.02 | 1.00 | 43.8 | 37.3 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | idle in txn | lock held | lock held idle share |
|---|---|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 76, 76 | 13.6 | 11.5 | 0.630 | 0.996 | 0.000 |
| alone | base-log-nocache | 2 | 75, 77 | 14.7 | 11.0 | 0.712 | 0.985 | 0.000 |
| alone | head-log+cache | 2 | 68, 71 | 14.6 | 11.4 | 0.000 | 0.987 | 0.000 |
| alone | head-log-nocache | 2 | 69, 76 | 15.4 | 10.9 | 0.000 | 0.975 | 0.000 |
| beside | base-log+cache | 2 | 122, 122 | 24.6 | 0.092 | 2.91 | 0.350 | 0.000 |
| beside | base-log-nocache | 2 | 114, 116 | 19.8 | 0.462 | 1.89 | 0.613 | 0.000 |
| beside | head-log+cache | 2 | 122, 120 | 26.5 | 0.169 | 0.000 | 0.458 | 0.000 |
| beside | head-log-nocache | 2 | 113, 112 | 19.6 | 0.621 | 0.000 | 0.641 | 0.000 |

| cell | mechanism | reps | afterSave ms/save | log-write idle in txn | log-write lock wait | log-write active |
|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 5.06 [4.83–5.29] | 0.457 | 0.041 | 0.189 |
| alone | base-log-nocache | 2 | 5.79 [5.30–6.28] | 0.508 | 0.077 | 0.116 |
| alone | head-log+cache | 2 | 4.98 [4.72–5.25] | 0.000 | 0.010 | 0.609 |
| alone | head-log-nocache | 2 | 5.84 [4.55–7.14] | 0.000 | 0.010 | 0.593 |
| beside | base-log+cache | 2 | 66.4 [63.1–69.7] | 1.94 | 0.184 | 0.079 |
| beside | base-log-nocache | 2 | 30.0 [28.1–31.9] | 1.29 | 0.151 | 0.091 |
| beside | head-log+cache | 2 | 41.4 [40.5–42.3] | 0.000 | 0.000 | 0.195 |
| beside | head-log-nocache | 2 | 21.1 [19.8–22.4] | 0.000 | 0.005 | 0.459 |

Wait profile (mean active backends per sample, top states):

- ('alone', 'base-log+cache'): save@Lock:advisory 11.46, lock-holder@active 1.00, save@cpu 0.78, log-write@idle-in-txn 0.46, other@cpu 0.29, save@IO:WALSync 0.20
- ('alone', 'base-log-nocache'): save@Lock:advisory 10.99, lock-holder@active 0.98, save@cpu 0.75, log-write@idle-in-txn 0.51, other@cpu 0.25, txn@idle-in-txn 0.20
- ('alone', 'head-log+cache'): save@Lock:advisory 11.42, lock-holder@active 0.99, save@cpu 0.74, log-write@cpu 0.33, other@cpu 0.26, save@IO:WALSync 0.17
- ('alone', 'head-log-nocache'): save@Lock:advisory 10.87, lock-holder@active 0.97, save@cpu 0.74, log-write@cpu 0.33, other@cpu 0.27, save@IO:WALSync 0.20
- ('beside', 'base-log+cache'): log-write@idle-in-txn 1.94, txn@idle-in-txn 0.97, log-read@cpu 0.52, lock-holder@active 0.35, save@cpu 0.17, log-write@Lock:transactionid 0.17
- ('beside', 'base-log-nocache'): log-write@idle-in-txn 1.29, log-read@cpu 0.88, lock-holder@active 0.61, txn@idle-in-txn 0.60, save@Lock:advisory 0.46, save@cpu 0.28
- ('beside', 'head-log+cache'): log-read@cpu 0.54, lock-holder@active 0.46, save@cpu 0.22, save@Lock:advisory 0.17, log-write@cpu 0.15, other@cpu 0.12
- ('beside', 'head-log-nocache'): log-read@cpu 0.82, lock-holder@active 0.64, save@Lock:advisory 0.62, save@cpu 0.34, log-write@LWLock:WALWrite 0.18, save@IO:WALSync 0.17
