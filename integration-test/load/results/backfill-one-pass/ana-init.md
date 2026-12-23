## Refit (one statement), all 210 inits, weighted by 1/cost

connection ms ≈ 4.15 + 0.0209·N + 1.098·T; rounded 4 + 0.021·N + 1.1·T

- append_ms ≈ 1.196 + 0.01713 (terms: 1, N)
- snapshot_ms ≈ 0.3945 + 1.384 (terms: 1, T)
- snapshot_ms ≈ 0.7314 + 1.103 + 0.002278 (terms: 1, T, N)

## Estimates against the measured connection ms

| estimate | inits | load | median error | worst | within 2× |
|---|---|---|---|---|---|
| before: 6 + 0.023·N + 1.1·T·(⌊N/10⁴⌋+1) | paged | idle | ×1.13 | ×23.64 (under, seed post 6 postComments) | 99% |
| before: 6 + 0.023·N + 1.1·T·(⌊N/10⁴⌋+1) | paged | read load | ×1.15 | ×3.56 (under, seed site 112 sitePosts) | 98% |
| before, applied to one-statement inits | one statement | idle | ×1.19 | ×2.34 (over, queue-done 100000 completions) | 97% |
| before, applied to one-statement inits | one statement | read load | ×1.27 | ×5.82 (under, seed site 22 siteLivePosts deletions) | 93% |
| after: 4 + 0.021·N + 1.1·T | one statement | idle | ×1.08 | ×2.18 (under, seed site 22 sitePosts) | 99% |
| after: 4 + 0.021·N + 1.1·T | one statement | read load | ×1.10 | ×7.57 (under, seed site 22 siteLivePosts deletions) | 96% |

## Per case, means of 3 (paged → one statement)

| case | load | tuples | statements | connection ms | snapshot ms | append ms | count ms | estimate after | ratio |
|---|---|---|---|---|---|---|---|---|---|
| post 1000 postComments | idle | 1000 | 1 → 1 | 30.6 → 28.5 | 8.7 → 8.4 | 19.1 → 17.6 | 3.1 | 28 | 1.00 |
| post 1000 postComments | load | 1000 | 1 → 1 | 34.3 → 31.2 | 12.6 → 9.8 | 17.6 → 17.8 | 3.6 | 29 | 0.93 |
| post 10000 postComments | idle | 10000 | 2 → 1 | 230.5 → 213.4 | 44.9 → 40.3 | 182.8 → 170.2 | 12.4 | 228 | 1.07 |
| post 10000 postComments | load | 10000 | 2 → 1 | 237.7 → 229.2 | 50.1 → 49.0 | 184.3 → 178.0 | 16.8 | 232 | 1.01 |
| queue-done 100 completions | idle | 100 | 1 → 1 | 10.8 → 9.8 | 4.7 → 4.3 | 3.5 → 3.3 | 2.1 | 8 | 0.86 |
| queue-done 100 completions | load | 100 | 1 → 1 | 14.4 → 9.9 | 8.9 → 4.8 | 2.8 → 2.8 | 2.8 | 9 | 0.93 |
| queue-done 1000 completions | idle | 1000 | 1 → 1 | 40.4 → 31.5 | 17.7 → 13.2 | 19.8 → 15.7 | 7.3 | 33 | 1.05 |
| queue-done 1000 completions | load | 1000 | 1 → 1 | 42.5 → 34.8 | 18.4 → 14.6 | 19.8 → 17.0 | 9.8 | 36 | 1.03 |
| queue-done 10000 completions | idle | 10000 | 2 → 1 | 267.7 → 225.0 | 112.8 → 72.5 | 151.8 → 149.6 | 34.2 | 252 | 1.12 |
| queue-done 10000 completions | load | 10000 | 2 → 1 | 278.4 → 267.6 | 121.0 → 95.1 | 154.3 → 169.8 | 45.9 | 264 | 0.99 |
| queue-done 50000 completions | idle | 50000 | 6 → 1 | 2,002.1 → 1,129.3 | 1,120.8 → 278.8 | 878.3 → 847.4 | 134.5 | 1,202 | 1.06 |
| queue-done 50000 completions | load | 50000 | 6 → 1 | 2,240.2 → 1,231.0 | 1,318.9 → 325.4 | 917.2 → 903.3 | 171.8 | 1,243 | 1.01 |
| queue-done 100000 completions | idle | 100000 | 11 → 1 | 5,501.8 → 2,347.5 | 3,736.0 → 565.1 | 1,762.4 → 1,778.3 | 254.4 | 2,384 | 1.02 |
| queue-done 100000 completions | load | 100000 | 11 → 1 | 5,987.1 → 2,462.9 | 4,148.6 → 624.2 | 1,833.9 → 1,836.4 | 319.8 | 2,456 | 1.00 |
| queue-done 100 open | idle | 0 | 1 → 1 | 6.6 → 5.9 | 3.6 → 3.9 | 0.0 → 0.0 | 2.2 | 6 | 1.09 |
| queue-done 100 open | load | 0 | 1 → 1 | 7.0 → 7.0 | 4.9 → 4.7 | 0.0 → 0.0 | 5.0 | 9 | 1.35 |
| queue-done 1000 open | idle | 0 | 1 → 1 | 13.5 → 13.1 | 10.9 → 10.4 | 0.0 → 0.0 | 8.0 | 13 | 0.98 |
| queue-done 1000 open | load | 0 | 1 → 1 | 14.5 → 13.9 | 11.3 → 11.7 | 0.0 → 0.0 | 12.5 | 18 | 1.27 |
| queue-done 10000 open | idle | 0 | 1 → 1 | 48.9 → 46.0 | 46.0 → 41.7 | 0.0 → 0.0 | 35.8 | 43 | 0.94 |
| queue-done 10000 open | load | 0 | 1 → 1 | 67.0 → 78.6 | 63.2 → 73.8 | 0.0 → 0.0 | 42.3 | 50 | 0.64 |
| queue-done 50000 open | idle | 0 | 1 → 1 | 184.7 → 166.9 | 181.7 → 164.2 | 0.0 → 0.0 | 124.1 | 141 | 0.84 |
| queue-done 50000 open | load | 0 | 1 → 1 | 217.1 → 188.1 | 212.3 → 184.3 | 0.0 → 0.0 | 151.8 | 171 | 0.91 |
| queue-done 100000 open | idle | 0 | 1 → 1 | 293.9 → 273.5 | 290.9 → 270.2 | 0.0 → 0.0 | 243.1 | 271 | 0.99 |
| queue-done 100000 open | load | 0 | 1 → 1 | 350.9 → 356.4 | 346.9 → 351.1 | 0.0 → 0.0 | 303.5 | 338 | 0.95 |
| queue-open 1000 completions | idle | 0 | 1 → 1 | 11.9 → 10.4 | 9.1 → 7.8 | 0.0 → 0.0 | 5.5 | 10 | 0.97 |
| queue-open 1000 completions | load | 0 | 1 → 1 | 11.5 → 11.8 | 9.4 → 9.1 | 0.0 → 0.0 | 8.1 | 13 | 1.09 |
| queue-open 10000 completions | idle | 0 | 1 → 1 | 35.4 → 36.0 | 31.5 → 33.4 | 0.0 → 0.0 | 25.1 | 32 | 0.88 |
| queue-open 10000 completions | load | 0 | 1 → 1 | 48.7 → 52.1 | 43.8 → 49.7 | 0.0 → 0.0 | 34.8 | 42 | 0.81 |
| queue-open 50000 completions | idle | 0 | 1 → 1 | 113.8 → 106.5 | 110.1 → 103.4 | 0.0 → 0.0 | 80.0 | 92 | 0.86 |
| queue-open 50000 completions | load | 0 | 1 → 1 | 127.2 → 136.5 | 123.3 → 133.6 | 0.0 → 0.0 | 107.3 | 122 | 0.89 |
| queue-open 1000 open | idle | 1000 | 1 → 1 | 32.0 → 35.6 | 10.3 → 14.4 | 18.9 → 18.6 | 5.7 | 31 | 0.88 |
| queue-open 1000 open | load | 1000 | 1 → 1 | 44.2 → 48.6 | 17.0 → 16.3 | 22.2 → 29.1 | 7.9 | 34 | 0.69 |
| queue-open 10000 open | idle | 10000 | 2 → 1 | 231.7 → 225.1 | 54.8 → 51.1 | 173.2 → 170.8 | 21.8 | 238 | 1.06 |
| queue-open 10000 open | load | 10000 | 2 → 1 | 242.1 → 241.7 | 63.7 → 59.6 | 174.3 → 177.5 | 36.1 | 254 | 1.05 |
| queue-open 50000 open | idle | 50000 | 6 → 1 | 1,546.4 → 1,147.7 | 567.8 → 184.5 | 975.6 → 960.4 | 90.4 | 1,153 | 1.01 |
| queue-open 50000 open | load | 50000 | 6 → 1 | 1,686.7 → 1,296.3 | 647.4 → 211.5 | 1,036.5 → 1,081.2 | 118.3 | 1,184 | 0.91 |
| seed post 6 postComments | idle | 6 | 1 → 1 | 63.6 → 5.0 | 3.7 → 1.8 | 1.9 → 1.3 | 0.9 | 5 | 1.03 |
| seed post 6 postComments | load | 6 | 1 → 1 | 8.6 → 5.8 | 3.4 → 1.7 | 1.9 → 1.3 | 1.2 | 5 | 0.94 |
| seed post 26 postComments | idle | 26 | 1 → 1 | 6.3 → 6.2 | 2.5 → 2.0 | 1.7 → 1.7 | 0.9 | 6 | 0.90 |
| seed post 26 postComments | load | 26 | 1 → 1 | 10.4 → 8.4 | 3.6 → 2.1 | 3.3 → 3.4 | 1.6 | 6 | 0.75 |
| seed site 22 siteLivePosts deletions | idle | 3 | 1 → 1 | 6.0 → 7.4 | 2.6 → 3.1 | 1.3 → 1.9 | 1.2 | 5 | 0.73 |
| seed site 22 siteLivePosts deletions | load | 3 | 1 → 1 | 10.7 → 25.2 | 4.4 → 4.4 | 2.8 → 2.7 | 2.9 | 7 | 0.29 |
| seed site 112 siteLivePosts deletions | idle | 10 | 1 → 1 | 7.7 → 7.5 | 3.8 → 3.5 | 1.5 → 1.6 | 2.0 | 6 | 0.85 |
| seed site 112 siteLivePosts deletions | load | 10 | 1 → 1 | 10.9 → 9.2 | 4.4 → 5.5 | 1.7 → 1.8 | 3.1 | 8 | 0.82 |
| seed site 3228 siteLivePosts deletions | idle | 311 | 1 → 1 | 25.9 → 26.1 | 16.5 → 16.6 | 7.0 → 7.1 | 9.0 | 20 | 0.78 |
| seed site 3228 siteLivePosts deletions | load | 311 | 1 → 1 | 35.8 → 31.4 | 27.2 → 19.8 | 5.8 → 8.2 | 14.8 | 27 | 0.85 |
| seed site 22 siteLivePosts live | idle | 19 | 1 → 1 | 6.2 → 6.6 | 2.7 → 2.6 | 1.5 → 1.7 | 1.3 | 6 | 0.88 |
| seed site 22 siteLivePosts live | load | 19 | 1 → 1 | 6.1 → 9.0 | 2.4 → 3.5 | 1.7 → 1.9 | 2.7 | 7 | 0.83 |
| seed site 112 siteLivePosts live | idle | 102 | 1 → 1 | 12.2 → 11.2 | 4.8 → 4.4 | 4.5 → 4.0 | 2.2 | 9 | 0.77 |
| seed site 112 siteLivePosts live | load | 102 | 1 → 1 | 10.6 → 22.9 | 3.7 → 3.8 | 2.9 → 14.6 | 1.7 | 8 | 0.35 |
| seed site 3228 siteLivePosts live | idle | 2917 | 1 → 1 | 71.9 → 72.8 | 20.4 → 19.2 | 48.8 → 50.6 | 9.8 | 76 | 1.04 |
| seed site 3228 siteLivePosts live | load | 2917 | 1 → 1 | 77.4 → 89.4 | 25.4 → 23.1 | 48.7 → 64.1 | 15.1 | 82 | 0.92 |
| seed site 22 sitePosts | idle | 22 | 1 → 1 | 8.9 → 9.2 | 3.4 → 3.4 | 2.9 → 2.8 | 1.1 | 6 | 0.62 |
| seed site 22 sitePosts | load | 22 | 1 → 1 | 7.8 → 7.3 | 3.2 → 3.9 | 2.1 → 1.4 | 2.1 | 7 | 0.94 |
| seed site 112 sitePosts | idle | 112 | 1 → 1 | 9.3 → 8.5 | 3.2 → 3.0 | 3.5 → 3.4 | 1.3 | 8 | 0.92 |
| seed site 112 sitePosts | load | 112 | 1 → 1 | 19.2 → 12.1 | 4.3 → 3.7 | 4.2 → 5.2 | 1.6 | 8 | 0.67 |
| seed site 3228 sitePosts | idle | 3228 | 1 → 1 | 71.1 → 71.0 | 15.1 → 14.1 | 53.4 → 54.1 | 4.8 | 77 | 1.09 |
| seed site 3228 sitePosts | load | 3228 | 1 → 1 | 70.4 → 79.1 | 14.8 → 15.4 | 53.0 → 61.3 | 6.8 | 79 | 1.00 |
| site 10000 siteLivePosts deletions | idle | 977 | 1 → 1 | 55.9 → 52.3 | 37.1 → 35.1 | 15.8 → 14.6 | 21.8 | 49 | 0.93 |
| site 10000 siteLivePosts deletions | load | 977 | 1 → 1 | 64.0 → 73.5 | 45.1 → 55.4 | 15.3 → 15.9 | 35.7 | 64 | 0.87 |
| site 50000 siteLivePosts deletions | idle | 4967 | 1 → 1 | 233.7 → 196.0 | 159.2 → 121.6 | 71.5 → 71.5 | 84.8 | 202 | 1.03 |
| site 50000 siteLivePosts deletions | load | 4967 | 1 → 1 | 226.2 → 226.4 | 148.1 → 153.0 | 74.6 → 71.5 | 116.8 | 237 | 1.05 |
| site 10000 siteLivePosts live | idle | 9023 | 1 → 1 | 210.6 → 204.1 | 53.3 → 46.7 | 154.3 → 154.6 | 25.0 | 221 | 1.08 |
| site 10000 siteLivePosts live | load | 9023 | 1 → 1 | 233.2 → 256.9 | 68.0 → 68.7 | 161.8 → 184.9 | 31.2 | 228 | 0.89 |
| site 50000 siteLivePosts live | idle | 45033 | 5 → 1 | 1,448.7 → 1,065.8 | 557.7 → 181.9 | 887.7 → 881.3 | 96.7 | 1,056 | 0.99 |
| site 50000 siteLivePosts live | load | 45033 | 5 → 1 | 1,622.6 → 1,163.5 | 655.4 → 229.4 | 935.1 → 931.6 | 121.2 | 1,083 | 0.93 |
| site 10000 sitePosts | idle | 10000 | 2 → 1 | 220.8 → 217.7 | 43.7 → 42.3 | 174.1 → 172.5 | 13.5 | 229 | 1.05 |
| site 10000 sitePosts | load | 10000 | 2 → 1 | 249.3 → 229.3 | 54.3 → 48.1 | 190.8 → 176.9 | 19.8 | 236 | 1.03 |
| site 50000 sitePosts | idle | 50000 | 6 → 1 | 1,406.7 → 1,106.6 | 441.7 → 133.9 | 961.8 → 969.8 | 49.3 | 1,108 | 1.00 |
| site 50000 sitePosts | load | 50000 | 6 → 1 | 1,526.8 → 1,200.2 | 492.1 → 156.5 | 1,032.3 → 1,039.6 | 57.6 | 1,117 | 0.93 |
