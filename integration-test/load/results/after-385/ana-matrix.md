## matrix

| cell | mechanism | reps | reads/s | read p50 | read p99 | writes/s | write p50 | write p99 | reads/write | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | head-fallback | 2 | 1,790 | 4.20 | 23.8 | 16.8 | 8.39 | 23.4 | 106 | – |
| R=10 W=1 | head-log+cache | 2 | 13,912 [13,271–14,552] | 0.069 [0.066–0.072] | 4.72 | 53.5 [50.9–56.2] | 17.8 [16.9–18.7] | 41.9 | 260 | 8.00 |
| R=10 W=1 | head-log-nocache | 2 | 5,684 [5,529–5,840] | 1.09 [1.06–1.12] | 6.11 | 45.9 | 20.7 [20.5–21.0] | 49.2 | 124 | 8.00 |
| R=10 W=1 | pre385-fallback | 2 | 1,698 | 4.41 | 25.7 | 16.0 [15.8–16.2] | 10.3 | 115 | 106 | – |
| R=10 W=1 | pre385-log+cache | 2 | 13,607 | 0.065 [0.064–0.067] | 5.06 | 31.4 | 23.5 | 92.4 | 434 | 8.00 |
| R=10 W=16 | head-fallback | 2 | 1,680 | 4.53 | 25.3 | 16.8 | 8.79 | 23.7 | 100 | – |
| R=10 W=16 | head-log+cache | 2 | 10,829 | 0.093 [0.092–0.094] | 5.81 | 108 | 22.1 [21.6–22.5] | 66.8 | 100.0 | 8.00 |
| R=10 W=16 | head-log-nocache | 2 | 5,776 [5,544–6,008] | 1.07 [1.02–1.12] | 5.85 | 57.7 [55.4–60.0] | 20.0 [19.3–20.8] | 48.2 | 100 | 8.00 |
| R=10 W=16 | pre385-fallback | 2 | 1,725 [1,704–1,746] | 4.40 [4.31–4.48] | 24.3 | 17.2 [17.0–17.4] | 10.5 [10.3–10.7] | 123 | 100 | – |
| R=10 W=16 | pre385-log+cache | 2 | 12,688 [12,446–12,929] | 0.054 [0.052–0.056] | 6.46 | 60.8 | 260 | 491 | 209 | 8.00 |
| R=100 W=1 | head-fallback | 2 | 2,666 [2,543–2,790] | 36.0 [34.4–37.6] | 71.0 | 25.6 [24.7–26.6] | 28.2 [27.3–29.0] | 57.4 | 104 | – |
| R=100 W=1 | head-log+cache | 2 | 15,169 | 2.90 | 10.7 | 17.9 [17.7–18.1] | 54.0 [53.1–54.8] | 114 | 846 | 44.0 |
| R=100 W=1 | head-log-nocache | 2 | 8,222 [8,090–8,355] | 10.0 [9.9–10.2] | 23.9 | 19.0 [17.9–20.1] | 51.6 [48.3–54.9] | 98.8 | 434 | 44.0 |
| R=100 W=1 | pre385-fallback | 2 | 2,414 [2,294–2,534] | 39.7 [37.7–41.7] | 78.6 | 18.9 [18.1–19.8] | 33.4 [31.8–34.9] | 163 | 127 | – |
| R=100 W=1 | pre385-log+cache | 2 | 13,874 [13,024–14,725] | 3.18 [2.99–3.37] | 11.6 | 13.5 [12.7–14.2] | 72.0 [68.2–75.8] | 150 | 1,028 | 44.0 |
| R=100 W=16 | head-fallback | 2 | 2,566 [2,522–2,610] | 37.3 [36.8–37.7] | 74.5 | 25.6 [25.2–26.1] | 28.2 [27.8–28.7] | 57.4 | 100 | – |
| R=100 W=16 | head-log+cache | 2 | 17,562 [17,063–18,061] | 1.74 [1.68–1.80] | 25.8 | 95.2 [92.4–98.0] | 171 [166–175] | 237 | 184 | 44.0 |
| R=100 W=16 | head-log-nocache | 2 | 7,908 [7,744–8,071] | 10.8 [10.6–11.0] | 24.5 | 79.1 [77.5–80.7] | 58.6 [57.9–59.2] | 113 | 100.0 | 44.0 |
| R=100 W=16 | pre385-fallback | 2 | 2,418 [2,249–2,586] | 39.8 [37.2–42.3] | 80.4 | 24.2 [22.5–25.9] | 83.4 [81.7–85.1] | 299 | 99.9 | – |
| R=100 W=16 | pre385-log+cache | 2 | 21,124 [20,828–21,419] | 1.27 [1.23–1.31] | 26.7 | 38.0 | 419 [414–425] | 692 | 555 | 44.0 |
| R=500 W=1 | head-fallback | 2 | 4,897 [4,636–5,158] | 101 [96–106] | 158 | 16.0 [15.1–16.9] | 61.8 [58.0–65.6] | 102 | 307 | – |
| R=500 W=1 | head-log+cache | 2 | 26,718 [26,080–27,356] | 8.77 [8.55–9.00] | 30.8 | 7.80 [7.62–7.97] | 130 [127–133] | 202 | 3,425 | 100 |
| R=500 W=1 | head-log-nocache | 2 | 14,235 [12,964–15,506] | 33.4 [30.5–36.4] | 55.6 | 13.7 [12.8–14.6] | 73.5 [69.1–77.9] | 122 | 1,039 | 100 |
| R=500 W=1 | pre385-fallback | 2 | 4,812 [4,724–4,900] | 103 [101–105] | 161 | 11.1 [10.8–11.3] | 71.5 [69.6–73.5] | 191 | 434 | – |
| R=500 W=1 | pre385-log+cache | 2 | 27,323 [26,009–28,637] | 8.53 [8.10–8.96] | 29.7 | 6.79 [6.45–7.12] | 142 [134–149] | 232 | 4,026 | 100 |
| R=500 W=16 | head-fallback | 2 | 5,340 [5,282–5,398] | 92.9 | 143 | 53.4 [52.8–54.0] | 56.2 [55.4–57.0] | 95.3 | 100 | – |
| R=500 W=16 | head-log+cache | 2 | 41,638 | 3.45 | 68.5 | 68.6 | 235 | 319 | 607 | 100 |
| R=500 W=16 | head-log-nocache | 2 | 12,766 | 38.3 | 63.7 | 125 | 128 | 185 | 102 | 100 |
| R=500 W=16 | pre385-fallback | 2 | 3,965 [3,703–4,228] | 126 [117–135] | 181 | 37.0 [33.8–40.1] | 440 [407–473] | 780 | 108 | – |
| R=500 W=16 | pre385-log+cache | 2 | 44,573 [43,862–45,284] | 2.91 [2.85–2.98] | 88.1 | 28.7 [28.2–29.3] | 556 [544–568] | 832 | 1,551 | 100 |

| cell | mechanism | reps | PG CPU ms/read | PG CPU ms/(read+100·write) | PG CPU s/s | read exec ms/read | save stmt ms/write | lock wait ms/write | commit ms/write |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | head-fallback | 2 | 1.51 | 0.779 | 2.70 | 1.38 | 0.436 | 0.009 | 0.106 |
| R=10 W=1 | head-log+cache | 2 | 0.085 [0.081–0.088] | 0.061 | 1.17 | 0.037 | 0.452 | 0.005 | 0.002 |
| R=10 W=1 | head-log-nocache | 2 | 0.337 [0.330–0.345] | 0.187 | 1.92 | 0.068 | 0.526 | 0.005 | 0.003 |
| R=10 W=1 | pre385-fallback | 2 | 1.64 [1.62–1.66] | 0.844 | 2.79 | 1.46 | 14.3 | 0.008 | 0.118 |
| R=10 W=1 | pre385-log+cache | 2 | 0.100 | 0.081 | 1.35 | 0.035 | 12.2 | 0.005 | 0.002 |
| R=10 W=16 | head-fallback | 2 | 1.60 | 0.800 | 2.69 | 1.48 | 0.400 | 0.145 | 0.107 |
| R=10 W=16 | head-log+cache | 2 | 0.121 | 0.061 | 1.31 | 0.051 | 0.473 | 3.23 | 0.002 |
| R=10 W=16 | head-log-nocache | 2 | 0.331 [0.317–0.345] | 0.165 | 1.91 | 0.068 | 0.488 | 0.588 | 0.002 |
| R=10 W=16 | pre385-fallback | 2 | 1.61 [1.59–1.62] | 0.803 | 2.77 | 1.40 | 12.6 | 4.59 | 0.093 |
| R=10 W=16 | pre385-log+cache | 2 | 0.126 [0.124–0.127] | 0.085 | 1.59 | 0.038 | 10.8 | 231 | 0.002 |
| R=100 W=1 | head-fallback | 2 | 1.06 [1.03–1.09] | 0.542 | 2.83 | 1.16 | 0.486 | 0.008 | 0.076 |
| R=100 W=1 | head-log+cache | 2 | 0.073 | 0.066 | 1.11 | 0.033 | 0.554 | 0.005 | 0.003 |
| R=100 W=1 | head-log-nocache | 2 | 0.225 [0.222–0.228] | 0.183 | 1.85 | 0.055 | 0.621 | 0.006 | 0.004 |
| R=100 W=1 | pre385-fallback | 2 | 1.22 [1.15–1.29] | 0.683 | 2.93 | 1.25 | 22.9 | 0.006 | 0.095 |
| R=100 W=1 | pre385-log+cache | 2 | 0.088 [0.083–0.093] | 0.080 | 1.22 | 0.034 | 14.7 | 0.005 | 0.003 |
| R=100 W=16 | head-fallback | 2 | 1.07 [1.05–1.09] | 0.535 | 2.75 | 1.15 | 0.439 | 0.551 | 0.075 |
| R=100 W=16 | head-log+cache | 2 | 0.071 [0.070–0.072] | 0.046 | 1.25 | 0.029 | 0.535 | 116 | 0.003 |
| R=100 W=16 | head-log-nocache | 2 | 0.241 [0.237–0.244] | 0.120 | 1.90 | 0.058 | 0.522 | 8.73 | 0.002 |
| R=100 W=16 | pre385-fallback | 2 | 1.20 [1.14–1.26] | 0.598 | 2.88 | 1.16 | 21.6 | 41.1 | 0.066 |
| R=100 W=16 | pre385-log+cache | 2 | 0.071 | 0.060 | 1.49 | 0.021 | 17.4 | 351 | 0.002 |
| R=500 W=1 | head-fallback | 2 | 0.554 [0.538–0.571] | 0.418 | 2.71 | 0.586 | 0.550 | 0.007 | 0.101 |
| R=500 W=1 | head-log+cache | 2 | 0.040 [0.040–0.041] | 0.039 | 1.08 | 0.019 | 0.610 | 0.006 | 0.004 |
| R=500 W=1 | head-log-nocache | 2 | 0.121 [0.113–0.129] | 0.110 | 1.71 | 0.031 | 0.638 | 0.007 | 0.004 |
| R=500 W=1 | pre385-fallback | 2 | 0.592 [0.581–0.604] | 0.482 | 2.85 | 0.610 | 30.6 | 0.006 | 0.156 |
| R=500 W=1 | pre385-log+cache | 2 | 0.042 [0.041–0.043] | 0.041 | 1.14 | 0.018 | 20.9 | 0.008 | 0.004 |
| R=500 W=16 | head-fallback | 2 | 0.501 | 0.251 | 2.68 | 0.492 | 0.426 | 1.15 | 0.036 |
| R=500 W=16 | head-log+cache | 2 | 0.026 | 0.023 | 1.10 | 0.011 | 0.516 | 123 | 0.002 |
| R=500 W=16 | head-log-nocache | 2 | 0.142 | 0.072 | 1.81 | 0.031 | 0.530 | 65.4 | 0.002 |
| R=500 W=16 | pre385-fallback | 2 | 0.655 [0.610–0.700] | 0.340 | 2.59 | 0.396 | 22.9 | 352 | 0.033 |
| R=500 W=16 | pre385-log+cache | 2 | 0.031 [0.030–0.031] | 0.029 | 1.36 | 0.008 | 22.4 | 414 | 0.003 |

| cell | mechanism | reps | read co/read | read hold ms/read | write co/save | write hold ms/save | pool wait ms/save | conns held mean | conns held max |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | head-fallback | 2 | 2.00 | 5.37 | 1.00 | 9.23 | 0.015 | 9.78 | 11.0 |
| R=10 W=1 | head-log+cache | 2 | 0.141 | 0.272 | 1.00 | 18.6 | 0.008 | 4.77 | 11.0 |
| R=10 W=1 | head-log-nocache | 2 | 1.00 | 1.33 | 1.00 | 21.7 | 0.010 | 8.52 | 11.0 |
| R=10 W=1 | pre385-fallback | 2 | 2.00 | 5.67 | 1.00 | 23.7 | 0.015 | 10.0 | 11.0 |
| R=10 W=1 | pre385-log+cache | 2 | 0.129 | 0.263 | 1.00 | 31.8 | 0.010 | 4.57 | 11.0 |
| R=10 W=16 | head-fallback | 2 | 2.00 | 5.72 | 1.00 | 9.53 | 0.013 | 9.76 | 12.0 |
| R=10 W=16 | head-log+cache | 2 | 0.169 | 0.384 | 1.000 | 23.6 | 0.015 | 6.71 | 18.5 |
| R=10 W=16 | head-log-nocache | 2 | 1.00 | 1.31 | 1.00 | 20.8 | 0.013 | 8.73 | 16.5 |
| R=10 W=16 | pre385-fallback | 2 | 2.00 | 5.57 | 1.00 | 25.5 | 0.017 | 10.0 | 14.0 |
| R=10 W=16 | pre385-log+cache | 2 | 0.140 | 0.267 | 1.04 | 262 | 0.417 | 19.3 | 20.0 |
| R=100 W=1 | head-fallback | 2 | 1.39 | 7.36 | 1.00 | 15.2 | 13.6 | 20.0 | 20.0 |
| R=100 W=1 | head-log+cache | 2 | 0.134 | 0.484 | 1.00 | 55.6 | 0.015 | 8.34 | 20.0 |
| R=100 W=1 | head-log-nocache | 2 | 0.685 | 2.32 | 1.00 | 45.8 | 6.91 | 20.0 | 20.0 |
| R=100 W=1 | pre385-fallback | 2 | 1.39 | 7.99 | 1.00 | 38.2 | 14.5 | 20.0 | 20.0 |
| R=100 W=1 | pre385-log+cache | 2 | 0.135 | 0.511 | 1.00 | 74.2 | 0.015 | 8.05 | 20.0 |
| R=100 W=16 | head-fallback | 2 | 1.38 | 7.63 | 1.00 | 15.4 | 13.5 | 20.0 | 20.0 |
| R=100 W=16 | head-log+cache | 2 | 0.097 | 0.298 | 1.00 | 155 | 12.9 | 20.0 | 20.0 |
| R=100 W=16 | head-log-nocache | 2 | 0.681 | 2.02 | 1.00 | 50.8 | 8.30 | 20.0 | 20.0 |
| R=100 W=16 | pre385-fallback | 2 | 1.37 | 7.52 | 0.998 | 77.7 | 14.6 | 20.0 | 20.0 |
| R=100 W=16 | pre385-log+cache | 2 | 0.080 | 0.214 | 1.01 | 405 | 14.1 | 20.0 | 20.0 |
| R=500 W=1 | head-fallback | 2 | 0.764 | 4.04 | 1.00 | 15.1 | 47.5 | 20.0 | 20.0 |
| R=500 W=1 | head-log+cache | 2 | 0.077 | 0.710 | 1.00 | 116 | 11.8 | 19.9 | 20.0 |
| R=500 W=1 | head-log-nocache | 2 | 0.365 | 1.37 | 0.999 | 46.8 | 26.4 | 20.0 | 20.0 |
| R=500 W=1 | pre385-fallback | 2 | 0.746 | 4.05 | 1.00 | 45.1 | 44.9 | 20.0 | 20.0 |
| R=500 W=1 | pre385-log+cache | 2 | 0.077 | 0.694 | 1.00 | 137 | 10.7 | 19.8 | 20.0 |
| R=500 W=16 | head-fallback | 2 | 0.742 | 3.59 | 1.000 | 15.0 | 41.7 | 20.0 | 20.0 |
| R=500 W=16 | head-log+cache | 2 | 0.042 | 0.178 | 1.00 | 183 | 49.7 | 20.0 | 20.0 |
| R=500 W=16 | head-log-nocache | 2 | 0.350 | 0.658 | 1.00 | 92.6 | 35.3 | 19.9 | 20.0 |
| R=500 W=16 | pre385-fallback | 2 | 0.739 | 1.51 | 0.999 | 381 | 54.3 | 20.0 | 20.0 |
| R=500 W=16 | pre385-log+cache | 2 | 0.035 | 0.132 | 1.01 | 490 | 65.3 | 20.0 | 20.0 |

| cell | mechanism | reps | gen CPU % | loop p99 ms | waiting on save lock | waiting on NOTIFY lock | idle in txn | listener CPU ms/s | listeners |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | head-fallback | 2 | 38/38, 38/38 | 15.1 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=10 W=1 | head-log+cache | 2 | 96/94, 94/93 | 15.4 | 0.000 | 0.000 | 0.000 | 7.00 | 2.00 |
| R=10 W=1 | head-log-nocache | 2 | 68/66, 69/67 | 15.5 | 0.000 | 0.000 | 0.000 | 7.00 | 2.00 |
| R=10 W=1 | pre385-fallback | 2 | 38/37, 38/37 | 15.4 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=10 W=1 | pre385-log+cache | 2 | 89/91, 89/91 | 16.2 | 0.000 | 0.000 | 0.000 | 6.00 | 2.00 |
| R=10 W=16 | head-fallback | 2 | 40/39, 39/39 | 15.2 | 0.005 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=10 W=16 | head-log+cache | 2 | 94/93, 92/92 | 16.0 | 0.349 | 0.003 | 0.000 | 13.0 | 2.00 |
| R=10 W=16 | head-log-nocache | 2 | 68/69, 69/69 | 15.1 | 0.031 | 0.003 | 0.000 | 7.50 | 2.00 |
| R=10 W=16 | pre385-fallback | 2 | 39/39, 38/39 | 15.3 | 0.081 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=10 W=16 | pre385-log+cache | 2 | 87/87, 85/88 | 16.3 | 14.0 | 0.003 | 0.000 | 6.50 | 2.00 |
| R=100 W=1 | head-fallback | 2 | 40/37, 40/39 | 18.0 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=100 W=1 | head-log+cache | 2 | 90/87, 89/88 | 18.8 | 0.000 | 0.000 | 0.000 | 2.75 | 2.00 |
| R=100 W=1 | head-log-nocache | 2 | 72/68, 77/65 | 18.5 | 0.000 | 0.000 | 0.000 | 3.38 | 2.00 |
| R=100 W=1 | pre385-fallback | 2 | 38/38, 39/36 | 19.7 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=100 W=1 | pre385-log+cache | 2 | 88/85, 86/84 | 20.0 | 0.000 | 0.000 | 0.000 | 2.75 | 2.00 |
| R=100 W=16 | head-fallback | 2 | 39/39, 40/39 | 18.2 | 0.021 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=100 W=16 | head-log+cache | 2 | 93/95, 93/93 | 17.2 | 10.9 | 0.000 | 0.000 | 12.0 | 2.00 |
| R=100 W=16 | head-log-nocache | 2 | 71/71, 71/72 | 17.5 | 0.692 | 0.000 | 0.000 | 9.25 | 2.00 |
| R=100 W=16 | pre385-fallback | 2 | 38/38, 39/39 | 18.6 | 1.01 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=100 W=16 | pre385-log+cache | 2 | 89/90, 90/92 | 18.1 | 13.4 | 0.000 | 0.000 | 5.25 | 2.00 |
| R=500 W=1 | head-fallback | 2 | 42/41, 43/41 | 18.9 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=500 W=1 | head-log+cache | 2 | 104/83, 105/85 | 26.2 | 0.000 | 0.000 | 0.000 | 1.50 | 2.00 |
| R=500 W=1 | head-log-nocache | 2 | 86/64, 82/67 | 19.3 | 0.000 | 0.000 | 0.000 | 2.50 | 2.00 |
| R=500 W=1 | pre385-fallback | 2 | 43/40, 41/38 | 19.4 | 0.000 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=500 W=1 | pre385-log+cache | 2 | 98/82, 103/84 | 26.3 | 0.000 | 0.000 | 0.000 | 1.50 | 2.00 |
| R=500 W=16 | head-fallback | 2 | 46/45, 45/45 | 18.4 | 0.083 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=500 W=16 | head-log+cache | 2 | 98/98, 98/99 | 19.4 | 8.42 | 0.000 | 0.000 | 8.50 | 2.00 |
| R=500 W=16 | head-log-nocache | 2 | 73/74, 73/72 | 16.6 | 8.12 | 0.005 | 0.000 | 12.2 | 2.00 |
| R=500 W=16 | pre385-fallback | 2 | 41/40, 40/39 | 15.9 | 12.8 | 0.000 | 0.000 | 0.000 | 0.000 |
| R=500 W=16 | pre385-log+cache | 2 | 94/93, 94/94 | 20.2 | 11.9 | 0.000 | 0.000 | 4.50 | 2.00 |

Wait profile (mean active backends per sample, top states):

- (10, 1, 'head-fallback'): other@cpu 2.64, other@Client:ClientRead 0.11, commit@Client:ClientRead 0.02, commit@cpu 0.02, save@cpu 0.01, commit@IO:WALSync 0.01
- (10, 1, 'head-log+cache'): log-read@cpu 0.74, log-read@Client:ClientRead 0.09, save@cpu 0.04, commit@IO:WALSync 0.04, other@cpu 0.01, other@Client:ClientRead 0.01
- (10, 1, 'head-log-nocache'): log-read@cpu 1.03, log-read@Client:ClientRead 0.23, commit@IO:WALSync 0.03, save@cpu 0.03, other@cpu 0.01, commit@cpu 0.00
- (10, 1, 'pre385-fallback'): other@cpu 2.56, save@cpu 0.23, other@Client:ClientRead 0.11, commit@Client:ClientRead 0.03, commit@cpu 0.02, txn@cpu 0.01
- (10, 1, 'pre385-log+cache'): log-read@cpu 0.62, save@cpu 0.39, log-read@Client:ClientRead 0.10, commit@IO:WALSync 0.02, other@cpu 0.01, other@Client:ClientRead 0.00
- (10, 16, 'head-fallback'): other@cpu 2.57, other@Client:ClientRead 0.14, commit@Client:ClientRead 0.02, commit@cpu 0.02, commit@IO:WALSync 0.02, save@cpu 0.01
- (10, 16, 'head-log+cache'): log-read@cpu 0.74, save-lock@Lock:advisory 0.35, log-read@Client:ClientRead 0.11, commit@IO:WALSync 0.09, save@cpu 0.09, other@cpu 0.04
- (10, 16, 'head-log-nocache'): log-read@cpu 0.98, log-read@Client:ClientRead 0.20, save@cpu 0.06, commit@IO:WALSync 0.04, save-lock@Lock:advisory 0.03, other@cpu 0.02
- (10, 16, 'pre385-fallback'): other@cpu 2.50, save@cpu 0.23, other@Client:ClientRead 0.16, save-lock@Lock:advisory 0.08, commit@Client:ClientRead 0.03, commit@cpu 0.02
- (10, 16, 'pre385-log+cache'): save-lock@Lock:advisory 13.97, save@cpu 0.69, log-read@cpu 0.58, log-read@Client:ClientRead 0.11, commit@IO:WALSync 0.06, other@cpu 0.03
- (100, 1, 'head-fallback'): other@cpu 3.32, other@Client:ClientRead 0.20, commit@cpu 0.04, commit@Client:ClientRead 0.04, save@cpu 0.03, commit@IO:WALSync 0.02
- (100, 1, 'head-log+cache'): log-read@cpu 0.74, log-read@Client:ClientRead 0.14, save@cpu 0.03, commit@IO:WALSync 0.02, other@cpu 0.01, log-write@cpu 0.00
- (100, 1, 'head-log-nocache'): log-read@cpu 1.06, log-read@Client:ClientRead 0.23, commit@IO:WALSync 0.02, save@cpu 0.02, other@cpu 0.00, save-lock@cpu 0.00
- (100, 1, 'pre385-fallback'): other@cpu 3.03, save@cpu 0.43, other@Client:ClientRead 0.19, commit@cpu 0.03, commit@Client:ClientRead 0.02, commit@IO:WALSync 0.02
- (100, 1, 'pre385-log+cache'): log-read@cpu 0.65, save@cpu 0.21, log-read@Client:ClientRead 0.10, commit@IO:WALSync 0.01, other@Client:ClientRead 0.01, commit@cpu 0.01
- (100, 16, 'head-fallback'): other@cpu 3.05, other@Client:ClientRead 0.19, save@cpu 0.04, commit@Client:ClientRead 0.04, commit@IO:WALSync 0.03, commit@cpu 0.02
- (100, 16, 'head-log+cache'): save-lock@Lock:advisory 10.95, log-read@cpu 0.70, save@cpu 0.10, commit@IO:WALSync 0.08, log-read@Client:ClientRead 0.07, other@cpu 0.06
- (100, 16, 'head-log-nocache'): log-read@cpu 0.97, save-lock@Lock:advisory 0.69, log-read@Client:ClientRead 0.23, save@cpu 0.09, commit@IO:WALSync 0.06, other@cpu 0.03
- (100, 16, 'pre385-fallback'): other@cpu 2.88, save-lock@Lock:advisory 1.01, save@cpu 0.52, other@Client:ClientRead 0.18, commit@Client:ClientRead 0.04, commit@IO:WALSync 0.02
- (100, 16, 'pre385-log+cache'): save-lock@Lock:advisory 13.39, save@cpu 0.68, log-read@cpu 0.56, log-read@Client:ClientRead 0.08, commit@IO:WALSync 0.03, other@cpu 0.02
- (500, 1, 'head-fallback'): other@cpu 3.08, other@Client:ClientRead 0.16, save@cpu 0.03, commit@cpu 0.02, commit@Client:ClientRead 0.02, commit@IO:WALSync 0.01
- (500, 1, 'head-log+cache'): log-read@cpu 0.70, log-read@Client:ClientRead 0.08, save@cpu 0.01, commit@IO:WALSync 0.01, log-write@cpu 0.00, save-lock@cpu 0.00
- (500, 1, 'head-log-nocache'): log-read@cpu 0.96, log-read@Client:ClientRead 0.22, commit@IO:WALSync 0.02, save@cpu 0.02, other@cpu 0.01, log-write@cpu 0.00
- (500, 1, 'pre385-fallback'): other@cpu 3.07, save@cpu 0.33, other@Client:ClientRead 0.17, commit@cpu 0.02, commit@Client:ClientRead 0.02, txn@Client:ClientRead 0.01
- (500, 1, 'pre385-log+cache'): log-read@cpu 0.63, save@cpu 0.13, log-read@Client:ClientRead 0.08, commit@IO:WALSync 0.00, other@cpu 0.00, other@Timeout:VacuumDelay 0.00
- (500, 16, 'head-fallback'): other@cpu 2.68, other@Client:ClientRead 0.18, save@cpu 0.08, save-lock@Lock:advisory 0.08, commit@Client:ClientRead 0.05, commit@IO:WALSync 0.03
- (500, 16, 'head-log+cache'): save-lock@Lock:advisory 8.42, log-read@cpu 0.63, log-read@Client:ClientRead 0.07, commit@IO:WALSync 0.05, save@cpu 0.05, other@cpu 0.03
- (500, 16, 'head-log-nocache'): save-lock@Lock:advisory 8.12, log-read@cpu 0.93, log-read@Client:ClientRead 0.17, save@cpu 0.14, commit@IO:WALSync 0.12, other@cpu 0.05
- (500, 16, 'pre385-fallback'): save-lock@Lock:advisory 12.80, other@cpu 1.60, save@cpu 0.88, other@Client:ClientRead 0.10, commit@Client:ClientRead 0.02, commit@IO:WALSync 0.02
- (500, 16, 'pre385-log+cache'): save-lock@Lock:advisory 11.91, save@cpu 0.64, log-read@cpu 0.50, log-read@Client:ClientRead 0.06, commit@IO:WALSync 0.02, other@cpu 0.01
