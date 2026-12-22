## Baseline: log disabled

| fact type | W | saves/s | PG CPU ms/save | lat p50 | p95 | p99 |
|---|---|---|---|---|---|---|
| post | 1 | 403 ±46 | 1.42 ±0.13 | 2.3 ±0.3 | 3.7 ±0.5 | 4.7 ±0.4 |
| post | 16 | 432 ±24 | 2.03 ±0.11 | 37.0 ±2.1 | 43.1 ±2.0 | 47.9 ±1.9 |
| deletion | 1 | 410 ±89 | 1.48 ±0.25 | 2.4 ±0.5 | 3.7 ±0.8 | 4.7 ±0.6 |
| deletion | 16 | 422 ±44 | 2.11 ±0.21 | 37.9 ±4.2 | 44.3 ±3.2 | 50.2 ±1.4 |
| comment | 1 | 22 ±1 | 43.70 ±2.03 | 45.7 ±1.7 | 55.2 ±5.0 | 60.0 ±4.6 |
| comment | 16 | 18 ±0 | 56.11 ±0.62 | 881.3 ±16.8 | 984.3 ±9.7 | 1005.4 ±10.3 |
| title | 1 | 23 ±2 | 41.22 ±2.60 | 43.4 ±1.9 | 52.8 ±8.8 | 54.9 ±10.3 |
| title | 16 | 25 ±2 | 38.88 ±3.63 | 644.2 ±62.6 | 760.3 ±68.6 | 800.9 ±70.2 |

## Overhead over the disabled log, W=1 (relevant types in bold)

| shapes | k | type | Δ PG CPU ms/save | Δ lat mean | Δ p99 | afterSave ms | lookup | factId | inverse | reserve+insert+resolve | remove | JS other | lookup rows | inverse q | appended |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 0 | post | 0.06 ±0.22 | 0.1 ±0.6 | 0.5 ±1.0 | 0.16 ±0.05 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 | 0.00 ±0.00 | 0.16 ±0.05 | 0 | 0.00 | 0.000 |
| none | 0 | deletion | 0.03 ±0.07 | 0.2 ±0.1 | 0.5 ±0.1 | 0.16 ±0.01 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 | 0.00 ±0.00 | 0.16 ±0.01 | 0 | 0.00 | 0.000 |
| none | 0 | comment | -0.28 ±1.30 | -0.0 ±1.4 | 2.8 ±3.0 | 0.32 ±0.03 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 | 0.00 ±0.00 | 0.32 ±0.03 | 0 | 0.00 | 0.000 |
| none | 0 | title | 0.52 ±2.76 | 0.9 ±3.3 | 3.0 ±8.2 | 0.41 ±0.08 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 | 0.00 ±0.00 | 0.41 ±0.08 | 0 | 0.00 | 0.000 |
| all three | 1 | **post** | 0.32 ±0.26 | 0.9 ±0.7 | 1.7 ±1.2 | 0.83 ±0.23 | 0.12 ±0.04 | 0.00 ±0.00 | 0.37 ±0.11 | 0.00 | 0.00 ±0.00 | 0.34 ±0.08 | 0 | 2.00 | 0.007 |
| all three | 1 | **deletion** | 0.25 ±0.19 | 0.7 ±0.5 | 1.8 ±0.8 | 0.82 ±0.17 | 0.11 ±0.02 | 0.00 ±0.00 | 0.38 ±0.07 | 0.00 | 0.01 ±0.01 | 0.32 ±0.06 | 0 | 2.00 | 0.009 |
| all three | 1 | **comment** | -0.82 ±1.66 | -0.3 ±2.2 | 0.1 ±11.8 | 1.05 ±0.18 | 0.22 ±0.06 | 0.00 ±0.00 | 0.35 ±0.06 | 0.00 | 0.00 ±0.00 | 0.48 ±0.06 | 0 | 1.00 | 0.000 |
| all three | 1 | title | 0.24 ±2.13 | 0.6 ±2.5 | 5.7 ±11.6 | 0.42 ±0.04 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 | 0.00 ±0.00 | 0.42 ±0.04 | 0 | 0.00 | 0.000 |
| all three | all | **post** | 1.15 ±0.07 | 2.0 ±0.2 | 3.6 ±0.2 | 2.22 ±0.07 | 0.18 ±0.00 | 0.12 ±0.01 | 0.30 ±0.00 | 0.00 | 0.00 ±0.00 | 1.62 ±0.05 | 2 | 2.00 | 2.000 |
| all three | all | **deletion** | 1.98 ±0.12 | 3.6 ±0.1 | 6.7 ±0.3 | 3.50 ±0.03 | 0.21 ±0.00 | 0.15 ±0.00 | 0.39 ±0.01 | 0.00 | 0.97 ±0.01 | 1.77 ±0.01 | 2 | 2.00 | 1.000 |
| all three | all | **comment** | 4.95 ±2.23 | 6.5 ±2.9 | 10.7 ±8.0 | 3.32 ±0.41 | 0.38 ±0.04 | 0.27 ±0.04 | 0.36 ±0.04 | 0.00 | 0.00 ±0.00 | 2.31 ±0.29 | 1 | 1.00 | 0.881 |
| all three | all | title | 1.30 ±1.31 | 0.6 ±1.5 | -0.2 ±2.3 | 0.30 ±0.01 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 ±0.00 | 0.00 | 0.00 ±0.00 | 0.30 ±0.01 | 0 | 0.00 | 0.000 |

## Overhead by writer count (relevant types, k = 10)

| shape | type | W | saves/s off | saves/s log | Δ PG CPU ms/save | lat p50 off → log | p99 off → log | afterSave ms |
|---|---|---|---|---|---|---|---|---|

## Postgres time per save by statement category (exec + plan, ms; plan share), W=1, k=10

| shape | type | lookup | factid | inverse | reserve | insert | resolve | remove | inverse calls |
|---|---|---|---|---|---|---|---|---|---|

Model of the log's Postgres CPU per save: pss(exec+plan) + β·statements, β = 0.192 ms per statement, rmse 0.30 ms over 12 post/deletion segments at W=1.

## Shape-level write cost and threshold

| shape | relevant type | method | Δ CPU/save, log on, 0 instances | Δ CPU/save at k=1 | shape part c_S [lo, hi] | Δ CPU/save at k=all | per hit (k=all − k=1) | per hit, append statements only (model) |
|---|---|---|---|---|---|---|---|---|

Reads per relevant write a shape's logged instances must serve together (ρ_S = c_S / CPU saved per read, 0.48 [0.42, 0.56] ms):

| shape | relevant type | c_S ms | ρ_S [lo, hi] | afterSave wall per relevant save, ms |
|---|---|---|---|---|
Traceback (most recent call last):
  File "/home/user/jinaga-server/integration-test/load/analyze-writecost.py", line 243, in <module>
    slope = sum(n * y for n, y, _ in tax) / sxx
            ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~^~~~~
ZeroDivisionError: float division by zero
