## split

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| alone | fallback | 2 | 425 [421–430] | 3.69 | 22.3 | 321 | 47.6 | 84.5 | 1.32 | – |
| alone | log+cache | 2 | 503 | 0.443 [0.418–0.467] | 3.00 | 436 [410–463] | 35.4 [33.3–37.5] | 61.9 | 1.16 | 20.0 |
| alone | log-nocache | 2 | 503 | 0.584 [0.516–0.651] | 3.12 | 458 [417–500] | 34.1 [30.9–37.4] | 59.1 | 1.10 | 20.0 |
| apart | fallback | 2 | 5,902 [5,605–6,200] | 84.0 [79.9–88.1] | 132 | 160 [153–168] | 98.3 [93.8–102.9] | 154 | 36.8 | – |
| apart | log+cache | 2 | 18,069 | 14.4 [14.2–14.6] | 33.2 | 226 [223–230] | 68.8 [67.8–69.9] | 115 | 79.8 | 20.0 |
| apart | log-nocache | 2 | 14,883 [13,964–15,802] | 30.1 [28.4–31.8] | 51.1 | 209 [196–223] | 75.1 [70.5–79.8] | 116 | 71.1 | 20.0 |
| beside | fallback | 2 | 6,886 [6,576–7,197] | 71.9 [68.5–75.3] | 104 | 172 [165–180] | 92.0 [87.6–96.3] | 124 | 40.0 | – |
| beside | log+cache | 2 | 30,793 [30,397–31,189] | 5.46 [5.40–5.51] | 67.8 | 53.8 [53.1–54.5] | 297 [293–300] | 396 | 573 | 114 |
| beside | log-nocache | 2 | 15,637 [15,198–16,075] | 30.7 [29.9–31.6] | 51.7 | 112 [109–116] | 141 [136–146] | 204 | 139 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| alone | fallback | 2 | 4.18 | 0.055 | 1.78 | 2.16 | 0.304 | 44.8 | 0.002 |
| alone | log+cache | 2 | 2.77 | 0.032 | 1.39 | 0.232 | 0.400 | 30.6 | 0.002 |
| alone | log-nocache | 2 | 2.90 | 0.032 | 1.46 | 0.240 | 0.390 | 29.3 | 0.002 |
| apart | fallback | 2 | 0.435 [0.411–0.458] | 0.117 | 2.56 | 0.370 | 0.450 | 88.4 | 0.011 |
| apart | log+cache | 2 | 0.084 | 0.038 | 1.53 | 0.023 | 0.498 | 56.3 | 0.002 |
| apart | log-nocache | 2 | 0.123 [0.116–0.131] | 0.051 | 1.83 | 0.025 | 0.505 | 60.6 | 0.002 |
| beside | fallback | 2 | 0.326 [0.314–0.338] | 0.093 | 2.24 | 0.223 | 0.375 | 49.7 | 0.010 |
| beside | log+cache | 2 | 0.026 [0.025–0.026] | 0.022 | 0.797 | 0.009 | 0.515 | 163 | 0.002 |
| beside | log-nocache | 2 | 0.099 [0.097–0.102] | 0.058 | 1.55 | 0.023 | 0.547 | 83.3 | 0.002 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| alone | fallback | 2 | 1.79 | 4.30 | 1.00 | 49.7 | 0.083 | 17.8 | 20.0 |
| alone | log+cache | 2 | 0.513 | 0.440 | 1.00 | 36.7 | 0.009 | 16.2 | 20.0 |
| alone | log-nocache | 2 | 0.980 | 0.675 | 1.00 | 35.1 | 0.008 | 16.3 | 20.0 |
| apart | fallback | 2 | 0.583 | 3.81 | 1.00 | 99.3 | 0.458 | 38.3 | 40.0 |
| apart | log+cache | 2 | 0.080 | 1.04 | 1.00 | 70.6 | 0.012 | 34.7 | 40.0 |
| apart | log-nocache | 2 | 0.245 | 1.39 | 1.00 | 76.7 | 0.013 | 36.5 | 40.0 |
| beside | fallback | 2 | 0.461 | 1.42 | 1.000 | 59.3 | 33.7 | 20.0 | 20.0 |
| beside | log+cache | 2 | 0.036 | 0.216 | 1.000 | 248 | 49.3 | 20.0 | 20.0 |
| beside | log-nocache | 2 | 0.226 | 0.467 | 1.00 | 113 | 29.4 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | waiting on NOTIFY lock | idle in txn | listener CPU ms/s | listeners |
|---|---|---|---|---|---|---|---|---|---|
| alone | fallback | 2 | 51, 51 | 12.3 | 14.3 | 0.000 | 1.36 | 0.000 | 0.000 |
| alone | log+cache | 2 | 70, 72 | 11.6 | 13.2 | 0.003 | 0.995 | 12.7 | 1.00 |
| alone | log-nocache | 2 | 69, 72 | 11.6 | 13.3 | 0.003 | 0.974 | 13.2 | 1.00 |
| apart | fallback | 2 | 30/55, 30/55 | 18.5 | 14.1 | 0.000 | 14.5 | 0.000 | 0.000 |
| apart | log+cache | 2 | 49/98, 48/97 | 30.2 | 12.6 | 0.005 | 1.54 | 27.7 | 2.00 |
| apart | log-nocache | 2 | 45/86, 47/84 | 21.6 | 12.7 | 0.007 | 1.60 | 23.2 | 2.00 |
| beside | fallback | 2 | 78, 79 | 14.4 | 8.50 | 0.000 | 6.33 | 0.000 | 0.000 |
| beside | log+cache | 2 | 122, 124 | 19.3 | 8.75 | 0.000 | 2.70 | 2.33 | 1.00 |
| beside | log-nocache | 2 | 120, 119 | 15.1 | 9.32 | 0.003 | 1.74 | 3.67 | 1.00 |

Wait profile (mean active backends per sample, top states):

- ('alone', 'fallback'): save-lock@Lock:advisory 14.33, other@cpu 1.06, other@idle-in-txn 0.79, save@cpu 0.30, txn@idle-in-txn 0.26, save-lock@idle-in-txn 0.18
- ('alone', 'log+cache'): save-lock@Lock:advisory 13.21, save@cpu 0.40, other@idle-in-txn 0.33, other@cpu 0.24, log-write@idle-in-txn 0.19, txn@idle-in-txn 0.19
- ('alone', 'log-nocache'): save-lock@Lock:advisory 13.26, save@cpu 0.42, other@idle-in-txn 0.34, log-write@idle-in-txn 0.20, other@cpu 0.19, txn@idle-in-txn 0.18
- ('apart', 'fallback'): save-lock@Lock:advisory 14.13, other@idle-in-txn 11.16, txn@idle-in-txn 2.91, other@cpu 2.41, other@Client:ClientRead 0.26, save@idle-in-txn 0.24
- ('apart', 'log+cache'): save-lock@Lock:advisory 12.65, other@idle-in-txn 0.56, log-read@cpu 0.52, log-write@idle-in-txn 0.31, txn@idle-in-txn 0.26, save@idle-in-txn 0.25
- ('apart', 'log-nocache'): save-lock@Lock:advisory 12.67, log-read@cpu 0.70, other@idle-in-txn 0.60, log-write@idle-in-txn 0.33, txn@idle-in-txn 0.27, log-read@Client:ClientRead 0.24
- ('beside', 'fallback'): save-lock@Lock:advisory 8.50, other@idle-in-txn 4.63, other@cpu 1.69, txn@idle-in-txn 1.27, save@idle-in-txn 0.23, save@cpu 0.21
- ('beside', 'log+cache'): save-lock@Lock:advisory 8.75, other@idle-in-txn 0.95, log-read@cpu 0.77, txn@idle-in-txn 0.61, log-write@idle-in-txn 0.51, save@idle-in-txn 0.37
- ('beside', 'log-nocache'): save-lock@Lock:advisory 9.32, log-read@cpu 0.82, other@idle-in-txn 0.59, log-write@idle-in-txn 0.31, txn@idle-in-txn 0.30, save@idle-in-txn 0.27
