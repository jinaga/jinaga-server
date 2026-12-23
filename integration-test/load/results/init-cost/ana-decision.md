| history | workers | fallback hold ms/req (both feeds) | log+cache hold ms/req | feed | fallback read ms | init ms (measured) | saved per horizon ms | after the fact | trigger (probe) | its estimate | its net, steady | trigger before (20·f̂) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 100 | 1 | 4.04 | 0.12 | completions | 9.43 | 21 | 664 | pays | logged | 22 | 665 | – |
| 100 | 1 | 4.04 | 0.12 | open | 5.22 | 8 | 356 | pays | logged | 9 | 360 |  |
| 100 | 5 | 3.41 | 0.16 | completions | 11.31 | 20 | 4007 | pays | logged | 24 | 4028 | 4/4 logged (both feeds) |
| 100 | 5 | 3.41 | 0.16 | open | 5.12 | 8 | 1773 | pays | logged | 9 | 1803 |  |
| 100 | 20 | 2.38 | 0.09 | completions | 13.22 | 21 | 18907 | pays | logged | 20 | 18880 | – |
| 100 | 20 | 2.38 | 0.09 | open | 5.96 | 8 | 8439 | pays | logged | 11 | 8436 |  |
| 100 | 50 | 2.25 | 0.00 | completions | 16.52 | 23 | 59466 | pays | logged | 28 | 59118 | – |
| 100 | 50 | 2.25 | 0.00 | open | 9.93 | 9 | 35718 | pays | logged | 16 | 35445 |  |
| 1,000 | 1 | 3.86 | 0.11 | completions | 9.48 | 64 | 668 | pays | logged | 61 | 670 | – |
| 1,000 | 1 | 3.86 | 0.11 | open | 4.88 | 16 | 332 | pays | logged | 20 | 335 |  |
| 1,000 | 5 | 3.36 | 0.18 | completions | 6.75 | 59 | 2361 | pays | logged | 59 | 2388 | 4/4 logged (both feeds) |
| 1,000 | 5 | 3.36 | 0.18 | open | 4.53 | 15 | 1555 | pays | logged | 23 | 1587 |  |
| 1,000 | 20 | 2.55 | 0.09 | completions | 10.18 | 63 | 14512 | pays | logged | 59 | 14485 | – |
| 1,000 | 20 | 2.55 | 0.09 | open | 7.44 | 20 | 10568 | pays | logged | 23 | 10580 |  |
| 1,000 | 50 | 1.83 | 0.00 | completions | 6.41 | 59 | 23052 | pays | logged | 56 | 22693 | – |
| 1,000 | 50 | 1.83 | 0.00 | open | 7.56 | 16 | 27204 | pays | logged | 24 | 26918 |  |
| 10,000 | 1 | 3.64 | 0.12 | completions | 4.31 | 361 | 296 | does not pay | not logged | 327 | 259 | – |
| 10,000 | 1 | 3.64 | 0.12 | open | 4.66 | 58 | 314 | pays | logged | 77 | 311 |  |
| 10,000 | 5 | 3.32 | 0.17 | completions | 7.32 | 332 | 2568 | pays | logged | 347 | 2513 | 4/4 logged (both feeds) |
| 10,000 | 5 | 3.32 | 0.17 | open | 3.94 | 53 | 1345 | pays | logged | 99 | 1369 |  |
| 10,000 | 20 | 2.74 | 0.09 | completions | 6.90 | 434 | 9803 | pays | logged | 421 | 9688 | – |
| 10,000 | 20 | 2.74 | 0.09 | open | 4.10 | 68 | 5765 | pays | logged | 83 | 5745 |  |
| 10,000 | 50 | 1.98 | 0.00 | completions | 5.73 | 383 | 20640 | pays | logged | 375 | 20202 | – |
| 10,000 | 50 | 1.98 | 0.00 | open | 3.60 | 57 | 12948 | pays | logged | 69 | 12678 |  |
| 50,000 | 1 | 3.73 | 0.11 | completions | 4.04 | 2657 | 277 | does not pay | not logged | 2576 | 252 | – |
| 50,000 | 1 | 3.73 | 0.11 | open | 2.52 | 202 | 161 | does not pay | not logged | 240 | 150 |  |
| 50,000 | 5 | 3.34 | 0.16 | completions | 3.56 | 2728 | 1217 | does not pay | not logged | 2369 | 1107 | 4/4 logged (both feeds) |
| 50,000 | 5 | 3.34 | 0.16 | open | 3.76 | 240 | 1283 | pays | logged | 264 | 1295 |  |
| 50,000 | 20 | 2.41 | 0.08 | completions | 3.49 | 2364 | 4896 | pays | not logged | 3311 | 4083 † | – |
| 50,000 | 20 | 2.41 | 0.08 | open | 3.38 | 230 | 4731 | pays | logged | 215 | 4735 |  |
| 50,000 | 50 | 1.96 | 0.00 | completions | 3.54 | 2253 | 12738 | pays | logged | 2251 | 12012 | – |
| 50,000 | 50 | 1.96 | 0.00 | open | 2.47 | 205 | 8880 | pays | logged | 273 | 8595 |  |

Trigger agrees with the after-the-fact comparison in 31 of 32 feed-cells.
† the trigger's net, projected to steady state, passes its estimate: it would log the instance once its counts settle.

| history | workers | probes | probe ms, summed | probe ms per instance | init ms of the logs it made |
|---|---|---|---|---|---|
| 100 | 1 | 4 | 12 | 3 | 62 |
| 100 | 5 | 4 | 15 | 4 | 67 |
| 100 | 20 | 4 | 18 | 4 | 62 |
| 100 | 50 | 4 | 20 | 5 | 88 |
| 1,000 | 1 | 4 | 40 | 10 | 162 |
| 1,000 | 5 | 4 | 40 | 10 | 164 |
| 1,000 | 20 | 4 | 48 | 12 | 164 |
| 1,000 | 50 | 4 | 49 | 12 | 159 |
| 10,000 | 1 | 4 | 172 | 43 | 154 |
| 10,000 | 5 | 4 | 174 | 44 | 892 |
| 10,000 | 20 | 4 | 220 | 55 | 1009 |
| 10,000 | 50 | 4 | 199 | 50 | 889 |
| 50,000 | 1 | 4 | 856 | 214 | 0 |
| 50,000 | 5 | 4 | 726 | 181 | 527 |
| 50,000 | 20 | 4 | 1201 | 300 | 430 |
| 50,000 | 50 | 4 | 880 | 220 | 5047 |

**probe (this change)**

| R | W | reads/s | logs ready | inits | init ms total | PG CPU ms/read |
|---|---|---|---|---|---|---|
| 10 | 1 | 7,602 | 13 | 13 | 993.5 | 0.1206 |
| 10 | 16 | 8,000 | 13 | 13 | 1032.4 | 0.1179 |
| 100 | 1 | 10,264 | 66 | 66 | 15828.1 | 0.0743 |
| 100 | 16 | 9,580 | 66 | 66 | 17975.6 | 0.1138 |
| 500 | 1 | 15,758 | 114 | 114 | 44879.5 | 0.0491 |
| 500 | 16 | 18,543 | 114 | 114 | 50596.2 | 0.0613 |

**20·f̂ (6a4566e)**

| R | W | reads/s | logs ready | inits | init ms total | PG CPU ms/read |
|---|---|---|---|---|---|---|
| 10 | 1 | 8,130 | 13 | 13 | 671.8 | 0.1164 |
| 10 | 16 | 7,839 | 13 | 13 | 722.8 | 0.1194 |
| 100 | 1 | 11,034 | 66 | 66 | 6291.2 | 0.069 |
| 100 | 16 | 9,787 | 66 | 66 | 8102.4 | 0.1119 |
| 500 | 1 | 14,098 | 114 | 114 | 25551.3 | 0.0523 |
| 500 | 16 | 18,242 | 114 | 114 | 29563.1 | 0.0613 |
