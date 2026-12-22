## matrix1

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | head-fallback | 2 | 1,981 [1,942–2,020] | 4.10 [4.03–4.17] | 18.6 | 19.8 [19.4–20.2] | 8.04 | 19.0 | 100 | – |
| R=10 W=1 | head-log+cache | 2 | 9,418 [9,312–9,525] | 0.371 [0.364–0.378] | 3.53 | 72.7 | 13.2 | 29.3 | 130 | 13.0 |
| R=10 W=1 | head-log-nocache | 2 | 6,068 [5,819–6,318] | 1.09 [1.05–1.13] | 4.66 | 59.0 [56.5–61.5] | 16.2 [15.7–16.8] | 36.1 | 103 | 13.0 |
| R=10 W=16 | head-fallback | 2 | 2,033 [1,961–2,105] | 4.00 [3.85–4.16] | 18.1 | 20.3 [19.6–21.1] | 7.79 [7.28–8.30] | 17.5 | 100.0 | – |
| R=10 W=16 | head-log+cache | 2 | 8,780 | 0.430 | 3.65 | 87.8 | 14.0 [13.8–14.2] | 32.3 | 100.0 | 13.0 |
| R=10 W=16 | head-log-nocache | 2 | 5,844 [5,548–6,139] | 1.14 [1.09–1.19] | 4.82 | 58.4 [55.5–61.4] | 18.1 [17.3–18.8] | 38.0 | 100 | 13.0 |
| R=100 W=1 | head-fallback | 2 | 3,313 | 29.0 | 54.1 | 33.1 | 24.5 | 43.0 | 100 | – |
| R=100 W=1 | head-log+cache | 2 | 12,396 [11,982–12,811] | 3.78 [3.65–3.91] | 10.5 | 16.1 [15.7–16.6] | 60.8 [58.6–62.9] | 120 | 767 | 66.0 |
| R=100 W=1 | head-log-nocache | 2 | 7,538 [7,335–7,741] | 10.4 [10.1–10.8] | 21.6 | 13.3 [13.0–13.5] | 74.7 [71.1–78.3] | 136 | 568 | 66.0 |
| R=100 W=16 | head-fallback | 2 | 3,346 [3,214–3,479] | 28.8 [27.6–30.1] | 54.7 | 33.5 [32.1–34.8] | 24.2 [23.2–25.3] | 42.9 | 100 | – |
| R=100 W=16 | head-log+cache | 2 | 13,667 | 3.12 [3.08–3.15] | 13.9 | 69.1 [68.1–70.1] | 230 [227–234] | 307 | 198 | 66.0 |
| R=100 W=16 | head-log-nocache | 2 | 8,282 [8,191–8,373] | 10.5 [10.4–10.7] | 21.3 | 82.8 [81.9–83.8] | 97.0 | 152 | 100.0 | 66.0 |
| R=500 W=1 | head-fallback | 2 | 6,001 [5,855–6,147] | 82.2 [80.1–84.2] | 122 | 18.9 [18.5–19.4] | 52.3 [51.3–53.3] | 80.2 | 317 | – |
| R=500 W=1 | head-log+cache | 2 | 18,877 [18,542–19,212] | 13.5 [13.3–13.6] | 27.9 | 4.95 [4.90–5.00] | 211 [208–213] | 310 | 3,813 | 114 |
| R=500 W=1 | head-log-nocache | 2 | 11,934 [11,196–12,673] | 38.1 [35.6–40.5] | 58.7 | 7.79 [7.33–8.25] | 132 [124–140] | 186 | 1,532 | 114 |
| R=500 W=16 | head-fallback | 2 | 6,071 | 81.2 | 117 | 60.7 [60.1–61.3] | 52.6 | 78.2 | 100.0 | – |
| R=500 W=16 | head-log+cache | 2 | 29,780 | 5.72 | 69.9 | 52.4 | 304 | 406 | 568 | 114 |
| R=500 W=16 | head-log-nocache | 2 | 14,346 [13,995–14,696] | 33.4 [32.6–34.1] | 57.6 | 103 [100–106] | 153 [148–159] | 217 | 139 | 114 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | head-fallback | 2 | 1.19 [1.17–1.21] | 0.595 | 2.36 | 0.923 | 0.407 | 0.008 | 0.099 |
| R=10 W=1 | head-log+cache | 2 | 0.096 | 0.054 | 0.905 | 0.034 | 0.409 | 0.004 | 0.002 |
| R=10 W=1 | head-log-nocache | 2 | 0.290 [0.284–0.296] | 0.147 | 1.76 | 0.061 | 0.482 | 0.004 | 0.002 |
| R=10 W=16 | head-fallback | 2 | 1.16 [1.12–1.21] | 0.582 | 2.36 | 0.894 | 0.388 | 0.008 | 0.089 |
| R=10 W=16 | head-log+cache | 2 | 0.110 [0.108–0.112] | 0.055 | 0.967 | 0.037 | 0.450 | 0.051 | 0.002 |
| R=10 W=16 | head-log-nocache | 2 | 0.305 [0.298–0.312] | 0.152 | 1.78 | 0.064 | 0.541 | 0.022 | 0.002 |
| R=100 W=1 | head-fallback | 2 | 0.740 [0.732–0.747] | 0.370 | 2.45 | 0.716 | 0.495 | 0.009 | 0.067 |
| R=100 W=1 | head-log+cache | 2 | 0.057 [0.057–0.058] | 0.051 | 0.711 | 0.024 | 0.524 | 0.005 | 0.003 |
| R=100 W=1 | head-log-nocache | 2 | 0.197 [0.192–0.202] | 0.167 | 1.48 | 0.040 | 0.576 | 0.006 | 0.006 |
| R=100 W=16 | head-fallback | 2 | 0.734 [0.709–0.759] | 0.367 | 2.45 | 0.695 | 0.522 | 0.016 | 0.065 |
| R=100 W=16 | head-log+cache | 2 | 0.068 | 0.045 | 0.936 | 0.024 | 0.505 | 173 | 0.002 |
| R=100 W=16 | head-log-nocache | 2 | 0.212 [0.210–0.215] | 0.106 | 1.76 | 0.047 | 0.582 | 48.0 | 0.002 |
| R=500 W=1 | head-fallback | 2 | 0.411 | 0.312 | 2.46 | 0.451 | 0.566 | 0.008 | 0.102 |
| R=500 W=1 | head-log+cache | 2 | 0.041 [0.040–0.041] | 0.040 | 0.767 | 0.017 | 0.605 | 0.006 | 0.004 |
| R=500 W=1 | head-log-nocache | 2 | 0.098 [0.093–0.103] | 0.092 | 1.16 | 0.024 | 0.610 | 0.005 | 0.004 |
| R=500 W=16 | head-fallback | 2 | 0.396 [0.391–0.401] | 0.198 | 2.41 | 0.410 | 0.518 | 1.24 | 0.033 |
| R=500 W=16 | head-log+cache | 2 | 0.027 | 0.023 | 0.794 | 0.009 | 0.514 | 166 | 0.003 |
| R=500 W=16 | head-log-nocache | 2 | 0.107 [0.105–0.110] | 0.062 | 1.54 | 0.025 | 0.580 | 90.6 | 0.003 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | head-fallback | 2 | 1.85 | 4.48 | 1.00 | 8.49 | 0.009 | 9.04 | 11.0 |
| R=10 W=1 | head-log+cache | 2 | 0.130 | 0.216 | 1.00 | 13.7 | 0.007 | 3.03 | 8.00 |
| R=10 W=1 | head-log-nocache | 2 | 0.914 | 1.19 | 1.00 | 16.9 | 0.006 | 8.18 | 11.0 |
| R=10 W=16 | head-fallback | 2 | 1.85 | 4.36 | 0.999 | 8.15 | 0.010 | 9.02 | 11.0 |
| R=10 W=16 | head-log+cache | 2 | 0.136 | 0.234 | 1.000 | 14.4 | 0.010 | 3.32 | 9.00 |
| R=10 W=16 | head-log-nocache | 2 | 0.915 | 1.24 | 1.00 | 18.6 | 0.009 | 8.29 | 13.0 |
| R=100 W=1 | head-fallback | 2 | 1.11 | 5.88 | 1.00 | 15.2 | 9.41 | 20.0 | 20.0 |
| R=100 W=1 | head-log+cache | 2 | 0.091 | 0.386 | 1.00 | 61.9 | 0.010 | 5.79 | 17.0 |
| R=100 W=1 | head-log-nocache | 2 | 0.555 | 2.53 | 1.00 | 69.5 | 5.78 | 20.0 | 20.0 |
| R=100 W=16 | head-fallback | 2 | 1.11 | 5.83 | 1.00 | 15.3 | 9.32 | 20.0 | 20.0 |
| R=100 W=16 | head-log+cache | 2 | 0.088 | 0.313 | 1.00 | 227 | 4.38 | 20.0 | 20.0 |
| R=100 W=16 | head-log-nocache | 2 | 0.551 | 1.51 | 1.000 | 90.1 | 8.30 | 20.0 | 20.0 |
| R=500 W=1 | head-fallback | 2 | 0.502 | 3.28 | 1.00 | 17.5 | 35.2 | 20.0 | 20.0 |
| R=500 W=1 | head-log+cache | 2 | 0.071 | 0.944 | 1.00 | 197 | 4.52 | 18.8 | 20.0 |
| R=500 W=1 | head-log-nocache | 2 | 0.245 | 1.62 | 1.00 | 96.2 | 32.6 | 20.0 | 20.0 |
| R=500 W=16 | head-fallback | 2 | 0.501 | 3.11 | 1.000 | 17.9 | 35.0 | 20.0 | 20.0 |
| R=500 W=16 | head-log+cache | 2 | 0.036 | 0.224 | 1.000 | 254 | 50.8 | 20.0 | 20.0 |
| R=500 W=16 | head-log-nocache | 2 | 0.226 | 0.508 | 1.000 | 123 | 32.1 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | waiting on NOTIFY lock | idle in txn | listener CPU ms/s | listeners |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | head-fallback | 2 | 69, 69 | 13.7 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=10 W=1 | head-log+cache | 2 | 120, 118 | 12.9 | 0.000 | 0.000 | 0.000 | 3.12 | 1.00 |
| R=10 W=1 | head-log-nocache | 2 | 109, 108 | 13.2 | 0.000 | 0.000 | 0.000 | 2.12 | 1.00 |
| R=10 W=16 | head-fallback | 2 | 69, 69 | 13.6 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=10 W=16 | head-log+cache | 2 | 119, 120 | 12.9 | 0.002 | 0.000 | 0.000 | 3.38 | 1.00 |
| R=10 W=16 | head-log-nocache | 2 | 108, 108 | 13.4 | 0.001 | 0.000 | 0.000 | 2.12 | 1.00 |
| R=100 W=1 | head-fallback | 2 | 69, 69 | 15.2 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=100 W=1 | head-log+cache | 2 | 108, 109 | 18.4 | 0.000 | 0.000 | 0.000 | 0.875 | 1.00 |
| R=100 W=1 | head-log-nocache | 2 | 96, 99 | 17.4 | 0.000 | 0.000 | 0.000 | 0.625 | 1.00 |
| R=100 W=16 | head-fallback | 2 | 70, 71 | 15.3 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=100 W=16 | head-log+cache | 2 | 120, 121 | 16.3 | 11.9 | 0.000 | 0.000 | 2.62 | 1.00 |
| R=100 W=16 | head-log-nocache | 2 | 110, 111 | 15.5 | 3.94 | 0.002 | 0.000 | 2.88 | 1.00 |
| R=500 W=1 | head-fallback | 2 | 69, 68 | 16.3 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=500 W=1 | head-log+cache | 2 | 119, 118 | 25.4 | 0.000 | 0.000 | 0.000 | 0.375 | 1.00 |
| R=500 W=1 | head-log-nocache | 2 | 105, 106 | 21.7 | 0.000 | 0.000 | 0.000 | 0.500 | 1.00 |
| R=500 W=16 | head-fallback | 2 | 72, 72 | 16.5 | 0.081 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=500 W=16 | head-log+cache | 2 | 122, 121 | 19.2 | 8.67 | 0.000 | 0.000 | 2.00 | 1.00 |
| R=500 W=16 | head-log-nocache | 2 | 119, 119 | 15.3 | 9.32 | 0.000 | 0.000 | 3.62 | 1.00 |

Wait profile (mean active backends per sample, top states):

- (10, 1, 'head-fallback'): other@cpu 1.92, other@Client:ClientRead 0.13, commit@cpu 0.02, save@cpu 0.02, commit@IO:WALSync 0.02, txn@Client:ClientRead 0.01
- (10, 1, 'head-log+cache'): log-read@cpu 0.26, log-read@Client:ClientRead 0.07, save@cpu 0.06, commit@IO:WALSync 0.04, other@cpu 0.03, other@Client:ClientRead 0.02
- (10, 1, 'head-log-nocache'): log-read@cpu 0.62, log-read@Client:ClientRead 0.15, save@cpu 0.04, commit@IO:WALSync 0.03, other@cpu 0.01, log-read@Timeout:SpinDelay 0.01
- (10, 16, 'head-fallback'): other@cpu 1.84, other@Client:ClientRead 0.11, commit@Client:ClientRead 0.02, save@cpu 0.02, commit@cpu 0.02, commit@IO:WALSync 0.02
- (10, 16, 'head-log+cache'): log-read@cpu 0.31, save@cpu 0.08, log-read@Client:ClientRead 0.07, commit@IO:WALSync 0.05, other@cpu 0.03, other@Client:ClientRead 0.02
- (10, 16, 'head-log-nocache'): log-read@cpu 0.66, log-read@Client:ClientRead 0.15, save@cpu 0.04, commit@IO:WALSync 0.04, log-write@cpu 0.01, other@cpu 0.01
- (100, 1, 'head-fallback'): other@cpu 2.59, other@Client:ClientRead 0.15, save@cpu 0.06, commit@cpu 0.04, commit@Client:ClientRead 0.03, commit@IO:WALSync 0.02
- (100, 1, 'head-log+cache'): log-read@cpu 0.33, log-read@Client:ClientRead 0.10, save@cpu 0.04, commit@IO:WALSync 0.04, log-write@cpu 0.01, other@cpu 0.01
- (100, 1, 'head-log-nocache'): log-read@cpu 1.10, log-read@Client:ClientRead 0.19, save@cpu 0.02, commit@IO:WALSync 0.01, log-write@cpu 0.01, other@cpu 0.01
- (100, 16, 'head-fallback'): other@cpu 2.52, other@Client:ClientRead 0.17, save@cpu 0.06, commit@cpu 0.03, commit@IO:WALSync 0.03, commit@Client:ClientRead 0.03
- (100, 16, 'head-log+cache'): save-lock@Lock:advisory 11.86, log-read@cpu 0.69, other@cpu 0.04, log-read@Client:ClientRead 0.04, save@cpu 0.03, commit@IO:WALSync 0.02
- (100, 16, 'head-log-nocache'): save-lock@Lock:advisory 3.94, log-read@cpu 0.91, log-read@Client:ClientRead 0.18, save@cpu 0.11, commit@IO:WALSync 0.09, other@cpu 0.04
- (500, 1, 'head-fallback'): other@cpu 2.85, other@Client:ClientRead 0.15, save@cpu 0.04, commit@cpu 0.03, commit@Client:ClientRead 0.02, commit@IO:WALSync 0.01
- (500, 1, 'head-log+cache'): log-read@cpu 0.81, log-read@Client:ClientRead 0.03, commit@IO:WALSync 0.01, other@cpu 0.01, save@cpu 0.00, log-write@cpu 0.00
- (500, 1, 'head-log-nocache'): log-read@cpu 1.06, log-read@Client:ClientRead 0.18, other@cpu 0.02, commit@IO:WALSync 0.01, save@cpu 0.01, other@Client:ClientRead 0.01
- (500, 16, 'head-fallback'): other@cpu 2.59, other@Client:ClientRead 0.14, save@cpu 0.10, save-lock@Lock:advisory 0.08, commit@IO:WALSync 0.06, commit@Client:ClientRead 0.04
- (500, 16, 'head-log+cache'): save-lock@Lock:advisory 8.67, log-read@cpu 0.71, log-read@Client:ClientRead 0.04, other@cpu 0.02, commit@IO:WALSync 0.01, other@Client:ClientRead 0.01
- (500, 16, 'head-log-nocache'): save-lock@Lock:advisory 9.32, log-read@cpu 0.85, save@cpu 0.14, log-read@Client:ClientRead 0.13, commit@IO:WALSync 0.09, other@cpu 0.05
