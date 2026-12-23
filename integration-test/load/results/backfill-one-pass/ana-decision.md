| history | workers | fallback hold ms/req (both feeds) | log+cache hold ms/req | feed | fallback read ms | init ms (measured) | saved per horizon ms | after the fact | trigger (probe) | its estimate | its net, steady | trigger before (20·f̂) |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 10,000 | 1 | 3.80 | 0.11 | completions | 4.64 | 344 | 320 | does not pay | not logged | 258 | 300 † | – |
| 10,000 | 1 | 3.80 | 0.11 | open | 3.92 | 53 | 263 | pays | logged | 98 | 266 |  |
| 10,000 | 5 | 3.65 | 0.15 | completions | 5.84 | 355 | 2045 | pays | logged | 268 | 2032 | – |
| 10,000 | 5 | 3.65 | 0.15 | open | 3.27 | 55 | 1110 | pays | logged | 82 | 1133 |  |
| 10,000 | 20 | 2.28 | 0.09 | completions | 14.57 | 371 | 20858 | pays | logged | 433 | 20659 | – |
| 10,000 | 20 | 2.28 | 0.09 | open | 3.56 | 52 | 4991 | pays | logged | 109 | 4990 |  |
| 10,000 | 50 | 1.98 | 0.00 | completions | 6.55 | 419 | 23574 | pays | logged | 373 | 23159 | – |
| 10,000 | 50 | 1.98 | 0.00 | open | 3.44 | 67 | 12372 | pays | logged | 114 | 12114 |  |
| 50,000 | 1 | 3.97 | 0.10 | completions | 4.42 | 1366 | 305 | does not pay | not logged | 1313 | 261 | – |
| 50,000 | 1 | 3.97 | 0.10 | open | 2.78 | 176 | 181 | pays | not logged | 178 | 150 |  |
| 50,000 | 5 | 3.67 | 0.19 | completions | 4.65 | 1560 | 1602 | pays | not logged | 1303 | 1255 | – |
| 50,000 | 5 | 3.67 | 0.19 | open | 2.79 | 204 | 923 | pays | logged | 281 | 959 |  |
| 50,000 | 20 | 2.31 | 0.07 | completions | 7.34 | 1493 | 10471 | pays | logged | 1675 | 9761 | – |
| 50,000 | 20 | 2.31 | 0.07 | open | 2.83 | 165 | 3964 | pays | logged | 272 | 3914 |  |
| 50,000 | 50 | 1.93 | 0.00 | completions | 6.47 | 1462 | 23304 | pays | logged | 1314 | 22395 | – |
| 50,000 | 50 | 1.93 | 0.00 | open | 2.73 | 192 | 9816 | pays | logged | 306 | 9537 |  |
| 100,000 | 1 | 4.21 | 0.10 | completions | 4.25 | 3199 | 292 | does not pay | not logged | 2491 | 264 | – |
| 100,000 | 1 | 4.21 | 0.10 | open | 2.77 | 326 | 180 | does not pay | not logged | 346 | 154 |  |
| 100,000 | 5 | 3.53 | 0.17 | completions | 3.63 | 2677 | 1242 | does not pay | not logged | 2409 | 1187 | – |
| 100,000 | 5 | 3.53 | 0.17 | open | 3.35 | 322 | 1133 | pays | logged | 399 | 1110 |  |
| 100,000 | 20 | 2.39 | 0.07 | completions | 10.63 | 2778 | 15212 | pays | logged | 2896 | 11331 | – |
| 100,000 | 20 | 2.39 | 0.07 | open | 2.65 | 464 | 3700 | pays | logged | 527 | 3648 |  |
| 100,000 | 50 | 1.69 | 0.00 | completions | 3.33 | 2395 | 12000 | pays | logged | 2369 | 11155 | – |
| 100,000 | 50 | 1.69 | 0.00 | open | 2.22 | 280 | 7980 | pays | logged | 355 | 7715 |  |

Trigger agrees with the after-the-fact comparison in 22 of 24 feed-cells.
† the trigger's net, projected to steady state, passes its estimate: it would log the instance once its counts settle.

| history | workers | probes | probe ms, summed | probe ms per instance | init ms of the logs it made |
|---|---|---|---|---|---|
| 10,000 | 1 | 4 | 167 | 42 | 196 |
| 10,000 | 5 | 4 | 178 | 44 | 700 |
| 10,000 | 20 | 4 | 277 | 69 | 1084 |
| 10,000 | 50 | 4 | 306 | 77 | 974 |
| 50,000 | 1 | 4 | 787 | 197 | 0 |
| 50,000 | 5 | 4 | 829 | 207 | 561 |
| 50,000 | 20 | 4 | 1132 | 283 | 3894 |
| 50,000 | 50 | 4 | 1028 | 257 | 3241 |
| 100,000 | 1 | 4 | 1326 | 331 | 0 |
| 100,000 | 5 | 4 | 1067 | 267 | 798 |
| 100,000 | 20 | 4 | 1516 | 379 | 6845 |
| 100,000 | 50 | 4 | 1903 | 476 | 5447 |
