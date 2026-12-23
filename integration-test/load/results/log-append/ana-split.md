## split

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 497 | 0.732 | 5.71 | 446 | 35.0 | 58.8 | 1.12 | 20.0 |
| alone | base-log-nocache | 2 | 483 | 0.993 [0.964–1.023] | 6.12 | 444 [437–451] | 35.4 [34.8–36.0] | 55.5 | 1.09 | 20.0 |
| alone | head-log+cache | 2 | 495 [487–504] | 0.726 | 5.12 | 448 | 35.1 | 51.9 | 1.11 | 20.0 |
| alone | head-log-nocache | 2 | 485 | 0.976 | 6.01 | 435 | 36.1 | 53.2 | 1.12 | 20.0 |
| beside | base-log+cache | 2 | 19,013 | 10.6 | 71.1 | 111 | 147 | 246 | 171 | 114 |
| beside | base-log-nocache | 2 | 11,101 | 42.2 | 68.8 | 181 | 88.8 | 146 | 61.4 | 114 |
| beside | head-log+cache | 2 | 17,955 [17,533–18,377] | 11.5 [11.3–11.8] | 66.5 | 135 [131–138] | 122 [118–125] | 176 | 133 | 114 |
| beside | head-log-nocache | 2 | 11,542 [11,416–11,668] | 40.2 [39.7–40.7] | 67.5 | 206 [204–209] | 77.3 [76.4–78.3] | 119 | 55.9 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 3.62 | 0.040 | 1.80 | 0.439 | 0.572 | 26.0 | 0.001 |
| alone | base-log-nocache | 2 | 3.81 | 0.041 | 1.84 | 0.466 | 0.572 | 26.1 | 0.001 |
| alone | head-log+cache | 2 | 3.60 [3.54–3.66] | 0.039 | 1.78 | 0.387 | 0.556 | 27.1 | 0.000 |
| alone | head-log-nocache | 2 | 3.75 | 0.041 | 1.82 | 0.397 | 0.564 | 28.1 | 0.000 |
| beside | base-log+cache | 2 | 0.053 | 0.034 | 1.02 | 0.025 | 0.680 | 1.28 | 0.001 |
| beside | base-log-nocache | 2 | 0.155 | 0.059 | 1.72 | 0.043 | 0.695 | 2.71 | 0.001 |
| beside | head-log+cache | 2 | 0.061 [0.060–0.063] | 0.035 | 1.10 | 0.017 | 0.638 | 1.77 | 0.000 |
| beside | head-log-nocache | 2 | 0.154 | 0.055 | 1.78 | 0.032 | 0.679 | 3.69 | 0.000 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 0.494 | 0.757 | 1.00 | 35.8 | 0.009 | 16.3 | 20.0 |
| alone | base-log-nocache | 2 | 0.932 | 1.22 | 1.00 | 36.0 | 0.012 | 16.5 | 20.0 |
| alone | head-log+cache | 2 | 0.503 | 0.724 | 1.00 | 35.7 | 0.009 | 16.3 | 20.0 |
| alone | head-log-nocache | 2 | 0.963 | 1.22 | 1.00 | 36.7 | 0.012 | 16.6 | 20.0 |
| beside | base-log+cache | 2 | 0.044 | 0.456 | 1.00 | 102 | 42.1 | 20.0 | 20.0 |
| beside | base-log-nocache | 2 | 0.217 | 0.980 | 0.999 | 50.4 | 38.0 | 20.0 | 20.0 |
| beside | head-log+cache | 2 | 0.046 | 0.519 | 1.00 | 79.1 | 39.4 | 20.0 | 20.0 |
| beside | head-log-nocache | 2 | 0.216 | 0.990 | 1.000 | 41.4 | 36.0 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | idle in txn | lock held | lock held idle share |
|---|---|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 76, 76 | 13.1 | 11.5 | 0.617 | 1.00 | 0.000 |
| alone | base-log-nocache | 2 | 77, 76 | 13.1 | 11.5 | 0.624 | 0.998 | 0.000 |
| alone | head-log+cache | 2 | 72, 72 | 13.1 | 12.1 | 0.000 | 0.998 | 0.000 |
| alone | head-log-nocache | 2 | 72, 72 | 13.1 | 12.1 | 0.000 | 1.00 | 0.000 |
| beside | base-log+cache | 2 | 122, 122 | 25.2 | 0.076 | 2.94 | 0.379 | 0.000 |
| beside | base-log-nocache | 2 | 117, 116 | 19.5 | 0.504 | 1.90 | 0.597 | 0.000 |
| beside | head-log+cache | 2 | 122, 122 | 25.5 | 0.096 | 0.000 | 0.462 | 0.000 |
| beside | head-log-nocache | 2 | 114, 116 | 19.0 | 0.648 | 0.000 | 0.649 | 0.000 |

| cell | mechanism | reps | afterSave ms/save | log-write idle in txn | log-write lock wait | log-write active |
|---|---|---|---|---|---|---|
| alone | base-log+cache | 2 | 4.94 | 0.444 | 0.036 | 0.157 |
| alone | base-log-nocache | 2 | 4.96 | 0.449 | 0.043 | 0.154 |
| alone | head-log+cache | 2 | 3.72 | 0.000 | 0.010 | 0.456 |
| alone | head-log-nocache | 2 | 3.70 | 0.000 | 0.004 | 0.396 |
| beside | base-log+cache | 2 | 68.5 | 1.88 | 0.164 | 0.071 |
| beside | base-log-nocache | 2 | 29.8 | 1.32 | 0.134 | 0.080 |
| beside | head-log+cache | 2 | 42.8 [41.6–44.1] | 0.000 | 0.002 | 0.127 |
| beside | head-log-nocache | 2 | 19.4 | 0.000 | 0.011 | 0.303 |

Wait profile (mean active backends per sample, top states):

- ('alone', 'base-log+cache'): save@Lock:advisory 11.53, lock-holder@active 1.00, save@cpu 0.79, log-write@idle-in-txn 0.44, other@cpu 0.27, save@IO:WALSync 0.18
- ('alone', 'base-log-nocache'): save@Lock:advisory 11.50, lock-holder@active 1.00, save@cpu 0.80, log-write@idle-in-txn 0.45, other@cpu 0.24, txn@idle-in-txn 0.18
- ('alone', 'head-log+cache'): save@Lock:advisory 12.05, lock-holder@active 1.00, save@cpu 0.81, other@cpu 0.25, log-write@cpu 0.19, log-write@IO:WALSync 0.15
- ('alone', 'head-log-nocache'): save@Lock:advisory 12.14, lock-holder@active 1.00, save@cpu 0.80, other@cpu 0.23, save@IO:WALSync 0.17, log-read@cpu 0.17
- ('beside', 'base-log+cache'): log-write@idle-in-txn 1.88, txn@idle-in-txn 1.06, log-read@cpu 0.52, lock-holder@active 0.38, save@cpu 0.16, log-write@Lock:transactionid 0.15
- ('beside', 'base-log-nocache'): log-write@idle-in-txn 1.32, log-read@cpu 0.93, lock-holder@active 0.60, txn@idle-in-txn 0.58, save@Lock:advisory 0.50, save@cpu 0.30
- ('beside', 'head-log+cache'): log-read@cpu 0.47, lock-holder@active 0.46, save@cpu 0.24, other@cpu 0.13, save@Lock:advisory 0.10, log-write@cpu 0.08
- ('beside', 'head-log-nocache'): log-read@cpu 0.77, lock-holder@active 0.65, save@Lock:advisory 0.65, save@cpu 0.39, save@IO:WALSync 0.17, log-write@IO:WALSync 0.12
