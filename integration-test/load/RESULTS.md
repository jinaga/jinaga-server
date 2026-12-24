# Feed log vs Postgres fallback: results

Measured 2026-12-21 on branch `claude/lucid-euler-834q9k` (feed log of commit
58fcd21 plus init-cost counters). One container, 4 vCPU and 15.7 GB, shared by
PostgreSQL 16.15 and the Node load generator. Seed: 100,082 blog facts
(~119 MB database, fits in `shared_buffers`). Every run starts from the
restored seed; 15 s warm-up, 60 s measured. Raw rows are in `results/`;
`python3 analyze.py` regenerates every table below and `results/summary.json`.

## Conclusions

> **Deployment assumption (2026-12-22).** jinaga-server assumes one process
> per database: the replicator's Docker image wraps the Postgres image, and
> that is the intended deployment. The code that let several processes share
> one database (a `NOTIFY` on every save, a listening connection with a
> heartbeat, the `feed_log_shape` table, cross-process cache invalidation) is
> removed; see [One process per database](#one-process-per-database-2026-12-22).
> Sections below that measure or describe several processes are kept as the
> record of what was measured, and are marked where they no longer apply.

> **Stale (before #385).** Write latency, write throughput and the read rates of loaded cells in this file were measured with the save statement that scanned `fact` under the save lock; jinaga-server#385 replaced it. Read cost per read (the sweep) and the log's own write overhead still stand. See [After #385](#after-385-2026-12-22).

**Crash recovery, in short (2026-12-24).** A feed log now survives a crash
between a save's commit and its log calls: a durable mark, a rerun at
startup of every fact above it, and fences on the save lock, as jinaga-spec
proves in `FeedLogRecovery.lean`. The save path costs nothing measurable;
the log's write p50 fell 18–27% because the generation map replaced two
per-save statements. The mark trails `max(fact_id)` by 5–42 facts at
90–530 writes/s, a server serves 16–40 ms after it starts, and reruns cost
about 0.2 ms per fact. See [Crash recovery](#crash-recovery-2026-12-24).

**After #385, in short.** A comment or title save costs 2 ms of Postgres CPU
instead of 41–44 and takes 3 ms instead of 45; under 16 writers and 500
readers the fallback's write p50 fell from 440 to 56 ms and its reads per
second rose 35%. The log adds what it did before (0.2–0.4 ms per relevant
save, 0.5–1.0 per hit), so it pays in CPU at about 1.7 reads per landing
write and in connection time at about 0.5. The write slowdown with the
watermark cache is the writers' own event loop, saturated by readers the
cache made free, holding the save lock between round trips; not `NOTIFY`
and not the heartbeat (0.1 ms of CPU per notification per listening process,
one connection per process).

**Save lock in one round trip (2026-12-23).** A save now takes the save lock
and inserts in one call that is its own transaction, so the lock is never
held while the backend waits for Node. With 16 writers and 500 cached readers
in the writers' process, writes per second rose from 65 to 168 and write p50
fell from 247 to 99 ms against bf85d4c; on the fallback, 212 → 437 writes/s
and 75 → 36 ms. See [Save lock in one round
trip](#save-lock-in-one-round-trip-2026-12-23).

**Completions feed empty read (2026-12-23).** A caught-up read of a queue's
completions feed no longer walks the queue's history: at 50,000 items it
costs 21 buffers and 1.6 ms of connection hold instead of 350,268 and 107 ms,
the same as the open feed, because the store now reads a feed whose bound is
past its first edge newest first when the bookmark is near the head. A
worker's poll holds connections about 6 ms at every history (102 ms before at
50,000). The log still pays for queue completions in connection count where
the watermark cache answers, but at about **r ≥ 0.4–0.7 w** (was 0.04–0.12),
and only once its reads repay an init that still grows with the history. See
[Completions feed empty read](#completions-feed-empty-read-2026-12-23).

**Backfill in one pass (2026-12-23).** A feed log's backfill reads the feed
in one statement inside its snapshot instead of one per 10,000 rows, which
re-walked the whole history each time for a feed bounded past its first
join. A 100,000-item queue's completions init takes 2.3 s of connection time
instead of 5.5 (its snapshot 0.57 s instead of 3.7), with the same tuples in
the same order and the same peak memory. The trigger's estimate is now 4 +
0.021·N + 1.1·T ms, and a queue's completions log pays from about 1.2, 5.6
and 11 five-minute workers at 10,000, 50,000 and 100,000 items (was 1.5, 11
and 28). See [Backfill in one pass](#backfill-in-one-pass-2026-12-23).

**Superseded in part (2026-12-22):** the read-rate window recommended below is
replaced by a trigger on the observed connection time of each instance's
reads, and a logged instance answers a caught-up read with no database
connection. See [Long-poll workers and a cost-based
trigger](#long-poll-workers-and-a-cost-based-trigger).


1. **Per read, the log is cheaper at every rate measured (0.1 to 50 reads/s per
   instance).** It saves 0.42–0.56 ms of Postgres CPU per read on ~50-tuple
   feed instances (0.81 ms at 0.1/s, where background CPU inflates both), and
   0.99 ms on ~360-tuple instances. Postgres CPU per read is measured from
   `/proc` over the whole cluster and includes the write path at 1 write per
   100 reads, the log's append and inverse work included. Read latency is also
   lower at every rate: p50 0.7–1.7 ms against 1.7–4.0 ms, p99 2.4–5.5 against
   5.1–8.8. **No read-cost or read-latency crossover exists in this range.**
2. **The crossover is therefore an amortization threshold.** An init costs
   5.6–6.9 ms of Postgres CPU per feed instance at ~50 tuples (13.4 ms at ~360),
   so a log repays its init after **N\* ≈ 13 reads** (means 10.7–15.1 across
   rates 0.5–50/s; range over repetitions 9–20; 13.6 at the larger history,
   because init cost and per-read saving both grow with history).
3. **Recommended thresholds: `initReads` 30 per `windowMs` 60 000 (0.5 reads/s
   per feed instance), `evictReads` 8 (0.13 reads/s).** Initializing at about
   twice the upper bound of N\* means an instance whose demand persists one
   more window repays its init within that window. The 30:8 gap (≈4×) is the
   hysteresis: for a Poisson reader at exactly the init rate, P(fewer than 8
   reads in a 60 s window) ≈ 5×10⁻⁷, so a log does not flap. Eviction can be lax
   because a logged instance below the init rate still reads cheaper than the
   fallback; what it costs is storage (~0.5 KB per tuple) and writes into it.
   Validated in demand mode (`demand-validate` runs): feed instances read at
   ≥1/s were logged, at ≤0.25/s none, at 0.5/s some (26 of 48 feed instances
   ready in both repetitions). Demand counts per *feed*, so a two-feed
   specification read at 1/s puts 0.5/s on each feed.
4. **The cost that does not amortize is the write path; it is now measured
   per shape (see [Write cost per shape](#write-cost-per-shape)).** A logged
   shape adds 1.0–1.2 ms of Postgres CPU to every save of a fact type its
   inverses pin (3.8 ms for a deletion under `siteLivePosts`), whichever
   instance it lands in; a save that lands in a logged instance adds ~3 ms
   more; and every logged instance adds ~0.3 µs to every save of every type.
   Logging a shape pays when its logged instances together serve about 2
   reads per relevant write (8 per deletion), and an instance pays when it
   serves about 6 reads per write that lands in it. **After write-path fixes
   1 and 2 the shape term is 0.24–0.41 ms (under 1 read per relevant write)
   and the per-instance tax is gone; see
   [After write-path fixes 1 and 2](#after-write-path-fixes-1-and-2). After
   fix 3, a hit costs 0.5–0.9 ms instead of ~3 and an instance pays at about
   1.4 reads per write that lands in it; see
   [Append in one transaction](#append-in-one-transaction).**
5. **Under load (R × W matrix) the log serves 2.4–3.2× the reads at 3–4× lower
   p50**, with 25–45× fewer buffer hits per read, and Postgres CPU per read
   drops 3× at matched write ratio (R=10, W=16: 1.41 → 0.46 ms). The faster
   reads demand 3× the writes at 100:1, and the slower write path cannot
   supply them: the 100:1 ratio holds for the log only at R=10/W=16. In the
   cells where fallback writers keep up, its write p50 is 9–414 ms; the log's
   write p50 is 37–644 ms across the matrix. Throughput for the log is a lower bound: its generator ran at
   90–113% of one core.

## Rate sweep and break-even

Open-loop Poisson readers at one rate per run; 2–12 instances per shape
(sitePosts, siteLivePosts with two feeds, postComments), sized to keep about
20 reads/s per shape; sites nearest 100 posts (`rate5-h1000`: nearest 1000).
`log-forced` pins every instance before warm-up; its init cost is the
Postgres CPU over the pinning (`log_pin_pg_cpu_s`) divided by the inits.
Break-even reads = init CPU / CPU saved per read; [lo, hi] combine the
extremes of the repetitions.


| mech | run label | reps | PG CPU ms/read | PG exec ms/read | read p50 | read p99 | write p50 | write p99 |
|---|---|---|---|---|---|---|---|---|
| fallback | rate0.1 | 2 | 1.82 ±0.028 | 0.565 ±0.021 | 4.04 ±0.021 | 8.82 ±0.24 | 5.24 ±0.23 | 10.8 ±0.46 |
| fallback | rate0.5 | 2 | 1.54 ±0.018 | 0.539 ±0.015 | 2.79 ±0.0075 | 6.89 ±0.16 | 26.6 ±19 | 72.6 ±0.32 |
| fallback | rate1 | 2 | 1.41 ±0.011 | 0.478 ±0.02 | 2.52 ±0.093 | 6.63 ±0.11 | 5.64 ±0.13 | 73.5 ±9.9 |
| fallback | rate2 | 2 | 1.27 ±0.0018 | 0.462 ±1.1e-05 | 2.16 ±0.037 | 6.15 ±0.44 | 6.28 ±1.3 | 76.9 ±3.5 |
| fallback | rate5 | 2 | 1.31 ±0.0072 | 0.45 ±0.015 | 2.28 ±0.055 | 6.12 ±0.093 | 5.12 ±0.2 | 66.3 ±0.61 |
| fallback | rate10 | 2 | 1.27 ±0.049 | 0.423 ±0.0042 | 2.29 ±0.11 | 6.84 ±0.63 | 4.57 ±0.14 | 69.9 ±0.97 |
| fallback | rate20 | 2 | 1.13 ±0.04 | 0.422 ±0.007 | 1.83 ±0.097 | 5.45 ±0.053 | 5.95 ±1 | 62.7 ±2.2 |
| fallback | rate50 | 2 | 1.06 ±0.0036 | 0.419 ±0.007 | 1.67 ±0.009 | 5.09 ±0.087 | 4.68 ±0.042 | 68.4 ±0.85 |
| fallback | rate5-h1000 | 2 | 1.86 ±0.059 | 1.04 ±0.045 | 2.27 ±0.032 | 10.3 ±0.094 | 8.28 ±3.4 | 70 ±6 |
| log-forced | rate0.1 | 2 | 1.01 ±0 | 0.142 ±0.0042 | 1.67 ±0.042 | 5.47 ±0.61 | 22.5 ±1.9 | 23.3 ±1.5 |
| log-forced | rate0.5 | 2 | 0.985 ±0.076 | 0.274 ±0.059 | 1.47 ±0.02 | 3.51 ±0.26 | 20 ±0.088 | 72.9 ±9 |
| log-forced | rate1 | 2 | 0.902 ±0.0051 | 0.297 ±0.0074 | 1.24 ±0.01 | 3.29 ±0.49 | 22.7 ±4.9 | 83.5 ±0.6 |
| log-forced | rate2 | 2 | 0.794 ±0.012 | 0.276 ±0.014 | 0.993 ±0.0075 | 2.67 ±0.31 | 20.9 ±2.8 | 73.4 ±3.3 |
| log-forced | rate5 | 2 | 0.88 ±0.063 | 0.304 ±0.051 | 1.16 ±0.023 | 3.25 ±0.072 | 35.6 ±17 | 79.1 ±6.8 |
| log-forced | rate10 | 2 | 0.812 ±0.028 | 0.263 ±0.015 | 1.07 ±0.028 | 2.8 ±0.16 | 17 ±0.38 | 76.2 ±11 |
| log-forced | rate20 | 2 | 0.692 ±0.03 | 0.232 ±0.026 | 0.841 ±0.014 | 2.63 ±0.074 | 16.8 ±0.31 | 70.3 ±3 |
| log-forced | rate50 | 2 | 0.645 ±0.022 | 0.24 ±0.012 | 0.722 ±0.015 | 2.44 ±0.062 | 15.9 ±0.31 | 71.4 ±0.54 |
| log-forced | rate5-h1000 | 2 | 0.878 ±0.03 | 0.32 ±0.024 | 1.14 ±0.04 | 3.37 ±0.44 | 20.1 ±0.14 | 77.9 ±4.8 |

### Init and break-even

| run label | inits | backfilled | init PG CPU ms/feed | init wall ms/feed | saved ms/read | break-even reads [lo, hi] |
|---|---|---|---|---|---|---|
| rate0.1 | 48 | 2466 | 5.62 | 12.6 | 0.810 | 6.9 [6.7, 7.2] |
| rate0.5 | 48 | 2466 | 5.94 | 13.3 | 0.556 | 10.7 [9.0, 13.1] |
| rate1 | 48 | 2466 | 6.25 | 13.5 | 0.506 | 12.4 [11.2, 13.6] |
| rate2 | 40 | 2154 | 6.12 | 14.0 | 0.478 | 12.8 [12.2, 13.4] |
| rate5 | 16 | 912 | 5.94 | 15.1 | 0.427 | 13.9 [11.3, 17.5] |
| rate10 | 8 | 441 | 6.88 | 19.7 | 0.455 | 15.1 [11.8, 19.8] |
| rate20 | 8 | 441 | 5.62 | 15.6 | 0.436 | 12.9 [9.9, 17.1] |
| rate50 | 8 | 441 | 6.25 | 16.0 | 0.417 | 15.0 [11.3, 19.1] |
| rate5-h1000 | 16 | 5778 | 13.44 | 24.0 | 0.987 | 13.6 [12.2, 15.3] |

"PG exec" is `pg_stat_statements` execution time, which includes lock waits;
it agrees in direction. Write p99 is ~70 ms in both mechanisms, so the tail is
not specific to the log; the log moves the median.

## Matrix: R closed-loop readers × W writers

> **Stale (before #385).** The fallback's write p50 and writes/s here, and both mechanisms' reads/s where writers queued, are superseded. See [After #385](#after-385-2026-12-22).

100 feed instances cycling the three shapes, readers assigned by Zipf(1.0),
no think time, 2% churn to new clients that read from an empty bookmark.
`log` is demand mode with the thresholds above; every instance that had a
reader was initialized during warm-up (`log fallback reads` = 0 in every
window). Means of 2 repetitions; ± is half the range.


| mech | R | W | reps | reads/s | ratio | read p50 | p95 | p99 | write p50 | write p99 | PG CPU ms/read | gen CPU % | ev-loop p99 | log reads | fallback reads | ready |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| fallback | 10 | 1 | 2 | 1856 ±73 | 100 ±0.05 | 4.36 ±0.21 | 12.6 ±0.25 | 20.3 ±0.54 | 9.4 ±0.31 | 99 ±1.7 | 1.36 ±0.073 | 62.5 ±1.8 | 14.2 ±0.11 | – | – | – |
| fallback | 10 | 4 | 2 | 1804 ±63 | 100 ±0.05 | 4.45 ±0.17 | 13 ±0.33 | 21.2 ±0.8 | 12.2 ±0.9 | 137 ±12 | 1.39 ±0.064 | 63.1 ±0.8 | 14.3 ±0.18 | – | – | – |
| fallback | 10 | 16 | 2 | 1795 ±60 | 100 ±0.05 | 4.41 ±0.16 | 13.3 ±0.26 | 21.8 ±0.83 | 13.1 ±0.2 | 145 ±13 | 1.41 ±0.056 | 62.2 ±0.95 | 14.3 ±0.005 | – | – | – |
| fallback | 50 | 1 | 2 | 1942 ±17 | 100 ±0 | 24.2 ±0.12 | 40.3 ±0.68 | 50.8 ±1.1 | 25.6 ±0.3 | 139 ±0.85 | 1.35 ±5e-05 | 55 ±0.9 | 16.2 ±0.075 | – | – | – |
| fallback | 50 | 4 | 2 | 2116 ±1.9e+02 | 100 ±0.15 | 22.3 ±2 | 38.7 ±2.8 | 49.5 ±3.8 | 44.4 ±0.32 | 223 ±31 | 1.27 ±0.12 | 56 ±0.65 | 16 ±0.17 | – | – | – |
| fallback | 50 | 16 | 2 | 2098 ±10 | 100 ±0.1 | 22.3 ±0.072 | 39.2 ±0.35 | 50.6 ±0.7 | 66.2 ±1.1 | 308 ±10 | 1.3 ±0.0037 | 56.2 ±0.35 | 16 ±0.065 | – | – | – |
| fallback | 100 | 1 | 2 | 2662 ±98 | 142 ±2.8 | 36.5 ±1.3 | 52.9 ±1.8 | 62.6 ±2.2 | 32.6 ±0.11 | 141 ±5.1 | 0.953 ±0.043 | 59.3 ±0.7 | 16 ±0.12 | – | – | – |
| fallback | 100 | 4 | 2 | 2606 ±45 | 100 ±0.25 | 37.1 ±0.73 | 55.3 ±0.76 | 67.3 ±1 | 136 ±3.4 | 369 ±9.1 | 1.06 ±0.015 | 61.2 ±1 | 16 ±0.045 | – | – | – |
| fallback | 100 | 16 | 2 | 2676 ±48 | 99.8 ±0.15 | 36.4 ±0.71 | 53.2 ±1 | 63.8 ±1.2 | 179 ±14 | 523 ±13 | 1.01 ±0.022 | 61.6 ±1 | 16.1 ±0.03 | – | – | – |
| fallback | 250 | 1 | 2 | 3463 ±1.2e+02 | 246 ±5 | 71.4 ±2.4 | 92.7 ±3 | 104 ±3.1 | 51.6 ±1.6 | 149 ±0.15 | 0.722 ±0.012 | 57.5 ±0.05 | 16.2 ±0.17 | – | – | – |
| fallback | 250 | 4 | 2 | 3853 ±3.2e+02 | 149 ±1.9 | 64.3 ±5.2 | 87.1 ±7.8 | 100 ±8.1 | 144 ±12 | 361 ±41 | 0.723 ±0.055 | 59.1 ±0.7 | 16.6 ±0.45 | – | – | – |
| fallback | 250 | 16 | 2 | 3274 ±1e+02 | 100 ±0.4 | 76.2 ±2.5 | 98.5 ±1 | 111 ±1.2 | 414 ±25 | 742 ±6 | 0.799 ±0.021 | 58.8 ±0.05 | 15.5 ±0.32 | – | – | – |
| fallback | 500 | 1 | 2 | 5009 ±6.7e+02 | 424 ±5.5 | 101 ±14 | 125 ±15 | 137 ±15 | 70.3 ±8.2 | 161 ±14 | 0.495 ±0.081 | 58.1 ±0.15 | 17.2 ±0.26 | – | – | – |
| fallback | 500 | 4 | 2 | 5112 ±1.2e+02 | 240 ±3.3 | 97.6 ±2.2 | 125 ±2.3 | 141 ±3.9 | 183 ±4.3 | 403 ±3.2 | 0.536 ±0.019 | 60.2 ±1 | 18.6 ±0.04 | – | – | – |
| fallback | 500 | 16 | 2 | 4344 ±29 | 140 ±3.2 | 115 ±0.44 | 141 ±1.7 | 153 ±2.1 | 511 ±5.6 | 873 ±14 | 0.586 ±0.0081 | 59.5 ±0.75 | 15.9 ±0.025 | – | – | – |
| log | 10 | 1 | 2 | 5874 ±5.6e+02 | 264 ±7.4 | 1.07 ±0.11 | 3.42 ±0.15 | 5.33 ±0.22 | 37.3 ±3.3 | 116 ±3.6 | 0.328 ±0.028 | 102 ±1.5 | 14.3 ±0.13 | 3.217e+05 ±3.1e+04 | 0 ±0 | 13 ±0 |
| log | 10 | 4 | 2 | 4796 ±2.2e+02 | 125 ±2 | 1.26 ±0.072 | 4.09 ±0.092 | 6.55 ±0.056 | 99 ±3.8 | 254 ±0.6 | 0.431 ±0.017 | 94.7 ±1.5 | 15.3 ±0.1 | 2.634e+05 ±1.2e+04 | 0 ±0 | 13 ±0 |
| log | 10 | 16 | 2 | 4496 ±3e+02 | 98.2 ±0.25 | 1.56 ±0.065 | 4.63 ±0.094 | 7.15 ±0.083 | 279 ±12 | 531 ±2.4 | 0.461 ±0.032 | 94.6 ±2.4 | 14.9 ±0.2 | 2.467e+05 ±1.6e+04 | 0 ±0 | 13 ±0 |
| log | 50 | 1 | 2 | 5466 ±1.6e+02 | 741 ±2.9 | 6.17 ±0.23 | 11 ±0.23 | 14.1 ±0.22 | 137 ±3.9 | 216 ±2.6 | 0.274 ±0.0053 | 92.5 ±0.55 | 17.7 ±0.05 | 2.271e+05 ±6.5e+03 | 0 ±0 | 44 ±0 |
| log | 50 | 4 | 2 | 6329 ±3.4e+02 | 259 ±3.6 | 5.64 ±0.35 | 11.4 ±0.32 | 14.9 ±0.26 | 154 ±7.3 | 327 ±22 | 0.293 ±0.01 | 106 ±1.7 | 17.4 ±0.035 | 2.618e+05 ±1.4e+04 | 0 ±0 | 44 ±0 |
| log | 50 | 16 | 2 | 5314 ±4.4e+02 | 128 ±6.6 | 8.5 ±0.71 | 15 ±0.94 | 18.7 ±1.1 | 382 ±14 | 659 ±24 | 0.376 ±0.028 | 101 ±2.4 | 15.9 ±0.28 | 2.194e+05 ±1.8e+04 | 0 ±0 | 44 ±0 |
| log | 100 | 1 | 2 | 6603 ±75 | 1.22e+03 ±18 | 12 ±0.099 | 18.5 ±0.3 | 22.2 ±0.5 | 192 ±1.2 | 273 ±6.2 | 0.221 ±0.0019 | 89.9 ±0.85 | 18.1 ±0.07 | 2.208e+05 ±2.8e+03 | 0 ±0 | 66 ±0 |
| log | 100 | 4 | 2 | 8479 ±8e+02 | 407 ±8.3 | 9.75 ±0.98 | 16.4 ±1.3 | 20.3 ±1.4 | 185 ±14 | 367 ±24 | 0.229 ±0.02 | 104 ±1.3 | 17.5 ±0.56 | 2.798e+05 ±2.6e+04 | 0 ±0 | 66 ±0 |
| log | 100 | 16 | 2 | 7308 ±5.5e+02 | 210 ±8.4 | 12.9 ±0.95 | 20.4 ±1.2 | 24.7 ±1.2 | 454 ±16 | 768 ±17 | 0.281 ±0.02 | 98.8 ±0.05 | 15.5 ±0.36 | 2.413e+05 ±1.8e+04 | 0 ±0 | 66 ±0 |
| log | 250 | 1 | 2 | 8359 ±1.9e+02 | 2.46e+03 ±40 | 26.3 ±0.55 | 35.9 ±1 | 41.2 ±0.66 | 320 ±9.8 | 445 ±14 | 0.156 ±0.003 | 94.7 ±0.9 | 19.8 ±0.36 | 1.898e+05 ±3.7e+03 | 0 ±0 | 100 ±0 |
| log | 250 | 4 | 2 | 9346 ±3e+02 | 686 ±2.8 | 23.9 ±0.86 | 34.6 ±0.75 | 40.6 ±1 | 303 ±12 | 490 ±18 | 0.175 ±0.0053 | 105 ±0.2 | 19.1 ±0.5 | 2.092e+05 ±6.8e+03 | 0 ±0 | 100 ±0 |
| log | 250 | 16 | 2 | 9167 ±3.7e+02 | 320 ±1.6 | 26.2 ±1.3 | 36.3 ±0.87 | 43.9 ±0.38 | 552 ±28 | 929 ±26 | 0.208 ±0.0062 | 107 ±0.75 | 17.2 ±0.095 | 2.006e+05 ±8.6e+03 | 0 ±0 | 100 ±0 |
| log | 500 | 1 | 2 | 1.057e+04 ±2.4e+02 | 4.63e+03 ±5.7 | 43.1 ±1.1 | 56.4 ±0.39 | 64.9 ±0.42 | 483 ±13 | 637 ±13 | 0.109 ±0.0012 | 101 ±0.3 | 22.9 ±0.065 | 1.545e+05 ±3.7e+03 | 0 ±0 | 114 ±0 |
| log | 500 | 4 | 2 | 1.185e+04 ±7.1e+02 | 1.18e+03 ±0.95 | 38.5 ±2.6 | 53.2 ±2.9 | 62.2 ±1.6 | 431 ±25 | 620 ±33 | 0.118 ±0.0042 | 106 ±0 | 22.1 ±0.57 | 1.724e+05 ±1e+04 | 0 ±0 | 114 ±0 |
| log | 500 | 16 | 2 | 1.291e+04 ±48 | 524 ±8 | 36.7 ±0.027 | 52.6 ±0.25 | 62.3 ±0.11 | 644 ±17 | 1.06e+03 ±21 | 0.138 ±0.0011 | 113 ±0.35 | 18.8 ±0.01 | 1.814e+05 ±3.7e+02 | 0 ±0 | 114 ±0 |

Further per-cell values (`results/summary.json`): buffer hits per read
fallback 395–1168, log 8–48; log tables 4.9–9.6 MB holding 9.0k–18.0k
backfilled tuples (13–114 inits, all in warm-up); init wall time under load
88 ms (R=10) to 330 ms (R=500) per instance, against 13–20 ms idle.

### Where the 100:1 ratio broke

- Fallback: holds to R=50 at W=1 and to R=100 at W≥4; at R=250 only W=16; at
  R=500 never (140 at W=16). Writers queue behind readers for the pool (20)
  and serialize on the save lock.
- Log: holds only at R=10/W=16 (98); 125–4630 elsewhere. Reads are 3× faster
  and each save is slower, so writers fall behind sooner. Cells with ratio >
  100 under-count write CPU per read and overstate read throughput relative
  to a true 100:1 workload; compare CPU per read at matched ratio.

### Generator saturation control

Four cells were rerun as two harness processes (R/2, W/2, pool 10 each, so
the same 20 connections; labels `probe-2proc-*`):

| cell | 1 process reads/s | 2 processes reads/s | change |
|---|---|---|---|
| log R=100 W=4 | 8479 | 9136 | +8% |
| log R=250 W=16 | 9167 | 10572 | +15% |
| fallback R=100 W=4 | 2606 | 3223 | +24% |
| fallback R=250 W=16 | 3274 | 3295 | +1% |

The fallback was never generator-bound (gen CPU 55–63%); its +24% is within
the spread between instance sets drawn by different seeds. The log gains
8–15%, so its matrix throughput is understated by about that much. The
binding limit is the container: Postgres used 2.2–2.7 cores and the
generator up to 1.3.

## Confounders and limits

- **Shared CPU.** Postgres and the generator share 4 vCPU. Closed-loop
  throughput is the container's capacity, not Postgres's; latency at higher R
  is mostly queueing (Little's law: R / throughput).
- **Warm cache.** The database fits in `shared_buffers`; blocks read from disk
  are ~0. A store larger than memory would raise the fallback's per-read cost
  (it touches 25–45× more buffers) more than the log's.
- **Single-process demand.** Demand is counted per process. N replicator
  processes each see 1/N of an instance's reads, so the effective threshold is
  N × `initReads`.
- **CPU accounting.** `/proc` CPU ticks are 10 ms, so a pin of 8 instances
  (~50 ms) carries ±20% quantization; the sweep's low-rate runs (≈4 reads/s
  total at 0.1/s) are dominated by background CPU, which is why both curves
  fall with rate.
- **Two repetitions.** Spreads are half-ranges of two runs, not confidence
  intervals.
- **History.** Two sizes measured (~50 and ~360 tuples per feed instance). The
  break-even count did not move between them; larger histories were not tested.
- **Write path.** Isolated in [Write cost per shape](#write-cost-per-shape),
  without readers. Under read load the log's write latency rose further (p50
  16–36 ms) than the isolated cost explains (+2–8 ms); a likely cause is that
  a save with the log takes 5–7 pooled connections in sequence instead of
  one, each queued behind readers. Measured since: see
  [Pool use by a logged save](#pool-use-by-a-logged-save).

## Write cost per shape

> **Stale (before #385).** Fallback save cost per fact type is superseded (a comment or title save now costs ~2 ms of Postgres CPU, not ~45–60). The log's overheads were remeasured and are unchanged within the spread. See [After #385](#after-385-2026-12-22).

Measured 2026-12-21 with `writecost.ts` (`run-writecost.sh`): no readers,
W closed-loop writers saving one fact type at a time, 2 s warm-up and 10 s
measured per segment, every process from the restored seed. Configurations:
log disabled; log enabled with no instance; each shape alone and all three
together with k ∈ {1, 10, 100, all} instances logged (every feed of the shape;
k = 1000 too for `postComments`; "all" is 300 sites or 20,000 posts); W ∈ {1,
4, 16}; 2 repetitions. Write targets are uniform over the population (a site
for a post, a post for a comment or title, a live post for a deletion), so a
fraction k/N of the relevant saves lands in a logged instance.

Instrumentation: `FeedLogController.stats().write` (new) times each part of
`afterSave` and counts its statements: the logged-instance lookup, the
fact-id query, the inverse queries per shape, and the remove, reserve, insert
and resolve transactions. Timers run inside `afterSave` only, so nothing runs
with the log disabled. Postgres CPU per save is `/proc` over the cluster net of
its idle rate; `pg_stat_statements` (with `track_planning` on for the load
database) gives exec and plan time by statement category.
`python3 analyze-writecost.py` regenerates every table here and
`results/writecost-summary.json`. Raw rows: `results/writecost.csv`,
`results/writecost-statements.csv`.

Relevant types (the pin types of a shape's inverses): `sitePosts` → post;
`siteLivePosts` → post and deletion (both feeds); `postComments` → comment.
Title saves are relevant to none.

### Findings

1. **The cost has three parts, and only one is per shape.**
   - *Per shape, per relevant save* (c_S): the fact-id query (~0.55 ms wall,
     shared by all shapes a save touches) and one inverse query per relevant
     inverse (0.75 ms wall each; 1.8 ms each for the two deletion inverses of
     `siteLivePosts`). Flat in k from 1 to 300 (inverse 0.73–0.88 ms for
     posts). **c_S = 1.00 [0.80, 1.20] ms of Postgres CPU per post for
     `sitePosts`, 1.21 [1.04, 1.39] per post and 3.79 [3.54, 4.04] per
     deletion for `siteLivePosts`, 0.96 [0.65, 1.26] per comment for
     `postComments`.**
   - *Per hit*: a relevant save that lands in a logged instance runs reserve,
     insert and resolve, three transactions of ~16 statements: **2.8–3.4 ms of
     Postgres CPU per hit** (both estimates agree: k=all − k=1 by `/proc`, and
     the append statements alone by the model below), +4.3–4.8 ms wall.
   - *Per logged instance, on every save*: the lookup has no index on
     `fact_types`, so it scans every instance row and returns every instance of
     the relevant shapes. **0.31 µs of Postgres CPU per logged feed instance
     per save of any type** (irrelevant post/deletion saves, up to 20,000
     instances); for relevant saves it also ships and maps those rows: 34 ms
     lookup + 15 ms JavaScript per comment at 20,000 logged `postComments`.
2. **Planning dominates.** The inverse and fact-id statements spend 87–96% of
   their Postgres time planning (each runs as an unnamed statement): for a
   deletion under `siteLivePosts`, 2.33 ms of which 96% is plan. Execution is
   0.03–0.06 ms.
3. **Shapes add.** All three logged together cost, per post at k=1, 1.70 ms
   against 2.27 for the sum of each alone less the shared lookup; the
   difference is the fact-id query, which runs once per save however many
   shapes. The inverse parts add exactly (1.49 ms wall against 0.73 + 0.79).
4. **Latency.** At W=1 a relevant save gains its `afterSave` wall time: +1.7
   to +1.8 ms per post (p50 2.8 → 5.2 ms at k=10), +4.4 to +4.8 ms per
   deletion, plus ~4.5 ms per hit. At W ≥ 4 it disappears into the queue for
   the save lock: `afterSave` runs after commit, outside the lock, and post
   throughput at k=10 rose (425 → 472–506 saves/s at W=4) while p50 held or
   fell. Postgres CPU per save does not depend on W (post 1.07–1.44 ms at
   k=10 for W 1–16).
5. **Fact types with two or more predecessors cost ~50 ms to save with the log
   off** (comment 50.7, title 48.5 ms of Postgres CPU; post 1.65). The insert
   CTE's plan sequentially scans `fact` twice when it has more than one edge
   row (auto_explain). This is independent of the log and grows with the
   fact table; it also makes `/proc` deltas for comment and title saves
   unusable (±2–6 ms noise, and a smaller table in log runs, which save fewer
   posts before those segments). Comment costs therefore come from the model.

Model, for comment saves: Δ CPU per save = `pg_stat_statements` exec + plan of
the log's statements + β × the log's statement count. Fitted on the 72
post/deletion segments at W=1: **β = 0.138 ms per statement, rmse 0.28 ms**.
β is what each statement costs outside pss: parse, analyze, protocol,
transaction bookkeeping.

### Breakdown, W=1 (relevant saves; means of 2 reps, wall ms per save unless noted)

| shapes | k | type | Δ PG CPU ms | afterSave | lookup | fact ids | inverse | reserve+insert+resolve | remove | JS | lookup rows |
|---|---|---|---|---|---|---|---|---|---|---|---|
| none | 0 | post | 0.08 | 0.27 | 0.27 | – | – | – | – | 0.01 | 0 |
| sitePosts | 1 | post | 1.08 | 1.69 | 0.32 | 0.52 | 0.73 | 0.01 | – | 0.10 | 1 |
| sitePosts | all (300) | post | 4.15 | 7.68 | 0.99 | 0.68 | 0.88 | 4.76 | – | 0.36 | 300 |
| siteLivePosts | 1 | post | 1.29 | 1.81 | 0.34 | 0.55 | 0.79 | 0.01 | – | 0.11 | 1 |
| siteLivePosts | 1 | deletion | 4.00 | 4.78 | 0.37 | 0.59 | 3.62 | 0.01 | – | 0.19 | 2 |
| siteLivePosts | all (300) | deletion | 8.09 | 13.53 | 1.93 | 0.75 | 3.72 | 4.69 | 1.58 | 0.87 | 601 |
| postComments | 1 | comment | 0.96 (model) | 2.27 | 0.48 | 0.70 | 0.90 | – | – | 0.19 | 1 |
| postComments | all (20k) | comment | 30.5 ±5.9 | 60.0 | 33.9 | 2.72 | 2.37 | 5.98 | – | 15.1 | 19,983 |
| all three | 1 | post | 1.70 | 2.56 | 0.33 | 0.53 | 1.49 | 0.02 | – | 0.18 | 2 |
| all three | all | post | 14.9 | 19.7 | 10.5 | 0.74 | 1.84 | 5.87 | – | 0.74 | 601 |

Irrelevant saves pay the lookup only: 0.27 ms wall and 0.08–0.21 ms CPU with
no instance; post and deletion saves with 20,000 `postComments` instances
logged cost +6.1 and +6.5 ms CPU (lookup 6.4 ms), titles +7.7 ms wall.

### Cost versus k (W=1, Δ Postgres CPU ms per relevant save)

| shape, type | k=1 | 10 | 100 | all | appended per save at all |
|---|---|---|---|---|---|
| sitePosts, post | 1.08 ±0.20 | 1.44 ±0.03 | 2.35 ±0.13 | 4.15 ±0.12 | 1.00 |
| siteLivePosts, post | 1.29 ±0.17 | 1.22 ±0.06 | 2.03 ±0.37 | 4.03 ±0.01 | 1.00 |
| siteLivePosts, deletion | 4.00 ±0.25 | 3.50 ±0.50 | 5.44 ±0.54 | 8.09 ±0.27 | 1.00 |
| all three, post | 1.70 ±0.10 | 2.10 ±0.09 | 3.17 ±0.36 | 14.9 ±0.34 | 2.00 |

Growth with k is the hit fraction (k/300) times ~3 ms, plus the lookup. **The
cost is per shape in the sense the earlier finding meant**: a shape with one
logged instance already makes every relevant save pay c_S. It is not flat in
k: appends grow with the share of relevant writes that land in logged
instances, and the lookup with the number of logged instances.

### Thresholds

With s = CPU saved per read by a logged instance (0.48 [0.42, 0.56] ms, from
the rate sweep), init I ≈ 6 ms per feed instance, a ≈ 3 ms per hit and
τ ≈ 0.31 µs per logged instance per save:

- **Per shape.** Logging any instance of S pays when Σ over its logged
  instances of r_i × s > Σ over its relevant types of w_t × c_S,t, i.e. when
  the logged instances together serve **ρ_S = c_S / s reads per relevant
  write**:

  | shape | relevant type | c_S ms CPU | ρ_S reads per relevant write [lo, hi] | wall per relevant save (W=1) |
  |---|---|---|---|---|
  | sitePosts | post | 1.00 | 2.1 [1.4, 2.9] | 1.4 ms |
  | siteLivePosts | post | 1.21 | 2.5 [1.9, 3.3] | 1.5 ms |
  | siteLivePosts | deletion | 3.79 | 7.9 [6.3, 9.6] | 4.5 ms |
  | postComments | comment | 0.96 | 2.0 [1.2, 3.0] | 1.8 ms |

  [lo, hi] combines the extremes of c_S over repetitions (± the model's rmse
  for comments) with the range of s.
- **Per instance**, given its shape is logged: an instance pays when
  r_i × s > I / lifetime + w_i × a + τ × W_total, where w_i is the rate of
  relevant saves that land in it and W_total the rate of all saves: **r_i ≥
  0.5/s (the existing demand threshold) and r_i ≥ 6.3 [5.0, 8.1] × w_i and
  r_i ≥ W_total / 1,500**.

**Against the 100:1 workload.** Reads are 100× writes overall, so a shape
whose logged instances receive a fraction g of all reads and whose relevant
types are a fraction f of all writes pays when 100 g / f > ρ_S, i.e. g/f >
0.02 (posts, comments) or 0.08 (deletions under a negative shape). In the
matrix workload of this study (two thirds of reads on the site shapes, and
about half of all writes are posts or deletions of those sites) g/f ≈ 1: the
log pays by ~12–50× on CPU. Per instance, writes
followed readers, so r_i/w_i ≈ 100 ≫ 6.3. A shape fails the rule only when
its writes are spread over many instances and its reads concentrated on a few,
or when its write rate exceeds its read rate. The instance term matters only
at high write rates: at 1,000 saves/s an instance needs 0.67 reads/s, above
the demand threshold.

Uncertainty: c_S for posts is measured to ±0.2 ms (2 reps); comments rest on
the model (rmse 0.28 ms); s is from ~50-tuple instances and grows with
history (0.99 ms at ~360 tuples), which lowers ρ_S for larger instances; the
lookup tax is fitted through 16 points of which the largest (20,000 instances)
dominates; all on a warm cache with 4 shared vCPU.

### Recommended write-path fixes

Fixes 1 and 2 are implemented and remeasured in
[After write-path fixes 1 and 2](#after-write-path-fixes-1-and-2); fix 3 in
[Append in one transaction](#append-in-one-transaction).

1. **Prepare the inverse and fact-id statements** (named statements, as the
   read path's `feedStatements` mode already does). Planning is 87–96% of
   their Postgres time. Estimated effect: c_S per post 1.0 → ~0.5 ms, per
   deletion 3.8 → ~1.4 ms, so ρ_S ≈ 1 and ≈ 3.
2. **Look up instances by the givens the inverse produced, not by fact
   type.** Run the inverse first, then fetch only the matched instances by
   `instance_key` (indexed); skip the lookup entirely for a type no logged
   shape pins (an in-process set of logged shapes, or a GIN index on
   `fact_types`). Removes τ (6.4 ms per save at 20,000 instances) and the
   49 ms per relevant save at 20,000 `postComments` instances.
3. **Fold reserve, insert and resolve into one transaction or one function
   call.** ~16 statements × β ≈ 2.2 ms of the ~3 ms per hit is per-statement
   overhead; 4–5 statements would bring a hit to ~1 ms (a ≈ 1, instance ratio
   ≈ 2). The separate reservation transaction exists for concurrent appends
   (#158 §5). Holding the instance row across the insert changes the
   protocol and needs its own proof. *Correction (see [Append in one
   transaction](#append-in-one-transaction)): this paragraph first said the
   save lock already serializes saves, so the lock would cost little. It
   does not serialize appends: `afterSave` runs after the save has committed
   and released the advisory lock. The merged protocol is safe because of the
   instance row's lock, held to commit, and that lock serializes appends to
   one instance.*

With all three, the shape term becomes ~1 read per relevant write and the
instance term ~2 reads per landed write, and the binding threshold is again
the init's amortization.

## After write-path fixes 1 and 2

> **Stale (before #385).** Matrix write latencies and the comment figures from the per-statement model are superseded. See [After #385](#after-385-2026-12-22).

Measured 2026-12-21, same container, harness and method as above (write-cost
grid: 19 configurations × W ∈ {1, 4, 16} × 4 types, 2 reps, restored seed
before every process; matrix: R ∈ {10, 100, 500} × W ∈ {1, 16} × {fallback,
log}, 60 s after 15 s warm-up, 2 reps, `initReads` 30 / `windowMs` 60 000 /
`evictReads` 8). Raw rows: `results/after-fixes-1-2/`; the code before the
fixes (commit 2874141) was rerun on the matrix's log cells in the same session
with the new pool counters: `results/before-fixes-pool-probe/`.
`python3 analyze-writecost.py results/after-fixes-1-2` regenerates the
write-cost tables.

### What changed

1. **Named statements.** The inverse queries, the fact-id query and the new
   instance lookup are sent as named statements (`flog_<sha1 of the text>`),
   as the read path's feed statements are, and unnamed under
   `feedStatements: "unnamed"`. The SQL is unchanged. There is one name per
   (shape, inverse), plus the fact-id and lookup statements, so the number
   per connection is bounded by the logged shapes. PostgreSQL switched every
   inverse and fact-id statement to a cached generic plan: `pg_stat_statements`
   records 0 plans per save for them (before: one per call, 87–96% of their
   time). The lookup by `instance_key = ANY($1)` is still custom-planned on
   each call (~0.04 ms), because its generic plan's row estimate is worse.
2. **Only the instances an inverse names.** `afterSave` keeps an in-process
   set of logged shapes (a reference count per shape of its instances that
   are initializing or ready). A save whose types no logged shape's inverses
   pin sends no statement. Otherwise it runs those shapes' inverses first,
   computes the instance key of each returned row from its givens, and reads
   `feed_log_instance` by `instance_key` (the existing unique index) for those
   keys only; the fact-id query runs only when a row named a logged instance.
   No index was needed.

**Multi-process caveat (fixed in "Shared shape set and one connection per save" below).** The set is per process, so a save committed by
another process sharing the database is not appended to this process's logs
(before, every process found every log in `feed_log_instance`). A deployment
with the log enabled must save through one process until the set of logged
shapes is shared through the database.

**The backfill race still holds.** A shape enters the set synchronously in
`startInitialize`, before step 1's `INSERT` is sent, and leaves it only after
the instance's eviction has committed (or its initialization failed and its
row was evicted). A save that commits after the backfill snapshot reads the
set after that commit, hence after step 1 committed, hence after the shape
entered the set; it runs the shape's inverse and looks up the instance in a
statement that starts after step 1 committed, so it sees the row and appends.
The argument in `PostgresFeedLog.initialize` is updated. Evidence: the
integration test "backfills while writers save, with no tuple lost or
doubled" fails 3 of 3 runs when the shape is added to the set only once the
log is ready (a mutant), and passes with the shape added before step 1.

Tests: all eight tests in `integration-test/jinaga-test/feed-log.test.js`
(the seven that existed and one new) pass against PostgreSQL 16, in 5
consecutive runs. A new one, "reads only the logged instances a save's
inverses name, and none for a type no logged shape pins", logs four sites and
saves a post with its title into one: the lookup returns 1 row (before the
fix: 9, every non-evicted instance of the post and title types in the
database), and a save of a site sends no lookup (before: 1). `npm run build`
and `npm test` pass.

### Write cost, before → after (W=1, Postgres CPU per relevant save, means of 2 reps)

| shape | relevant type | c_S before | c_S after [lo, hi] | ρ_S before | ρ_S after [lo, hi] | afterSave wall per relevant save, before → after |
|---|---|---|---|---|---|---|
| sitePosts | post | 1.00 | 0.33 [0.27, 0.38] | 2.1 | 0.7 [0.5, 0.9] | 1.69 → 0.65 ms |
| siteLivePosts | post | 1.21 | 0.24 [0.19, 0.28] | 2.5 | 0.5 [0.3, 0.7] | 1.81 → 0.62 ms |
| siteLivePosts | deletion | 3.79 | 0.41 [0.40, 0.42] | 7.9 | 0.9 [0.7, 1.0] | 4.78 → 0.89 ms |
| postComments | comment (model) | 0.96 | 0.32 [0.07, 0.58] | 2.0 | 0.7 [0.1, 1.4] | 2.27 → 1.25 ms |

c_S is now Δ CPU at k=1 against the log disabled: with no logged instance an
enabled log sends nothing, so nothing is subtracted (before, the lookup every
save paid was subtracted and counted as a separate tax). The lookup is now
inside c_S. ρ_S = c_S / 0.48 [0.42, 0.56] ms saved per read; [lo, hi] combine
the repetitions' extremes with the range of s (comments: ± the model's rmse,
β = 0.113 ms per statement, rmse 0.25 ms, refitted on the 72 post/deletion
segments of these runs). Where the wall time went for a post at k=1: lookup
0.19 ms, inverse 0.32 ms (0.73 before), fact ids 0 (0.52 before, now only on
a hit), JavaScript 0.12 ms. In Postgres the inverse costs 0.043 ms per post
(0.378 before) and the two deletion inverses 0.084 ms (2.33 before).

**Per hit** (a relevant save landing in a logged instance; fix 3 not done):
2.2–3.5 ms of Postgres CPU by `/proc` (k=all − k=1), 2.4–3.0 by the
statement model; before 2.8–3.4. About 4–5 ms of wall at W=1.

**The per-instance term is gone.** Saves of a type no logged shape pins send
no statement: the fitted tax is 0.013 µs per logged feed instance per save
(before 0.31 µs), i.e. zero within noise; a post saved with 20,000
`postComments` instances logged costs +0.15–0.35 ms CPU over the disabled log
whatever the number of instances (before +6.1 ms), and `afterSave` takes 0.01
ms. For relevant saves the lookup reads only the named instance: at 20,000
logged `postComments` instances a comment's `afterSave` takes 6.05 ms (before
60.0), its lookup 0.50 ms (before 33.9; 0.38 ms at k=1) and its JavaScript
0.29 ms (before 15.1). What still grows with k is the share of saves that
land in a logged instance (appended per save k/N), times the per-hit cost:

| shape, type | k=1 | 10 | 100 | all | appended per save at all |
|---|---|---|---|---|---|
| sitePosts, post | 0.33 ±0.05 (1.08) | 0.44 ±0.25 (1.44) | 1.11 ±0.33 (2.35) | 2.54 ±0.41 (4.15) | 1.00 |
| siteLivePosts, post | 0.24 ±0.04 (1.29) | 0.54 ±0.06 (1.22) | 1.22 ±0.13 (2.03) | 3.40 ±0.01 (4.03) | 1.00 |
| siteLivePosts, deletion | 0.41 ±0.01 (4.00) | 0.59 ±0.04 (3.50) | 1.67 ±0.38 (5.44) | 3.87 ±0.00 (8.09) | 1.00 |
| all three, post | 0.50 ±0.12 (1.70) | 0.74 ±0.03 (2.10) | 1.72 ±0.50 (3.17) | 3.15 ±0.05 (14.9) | 2.00 |

Δ Postgres CPU ms per relevant save at W=1, after (before). Comment and
title saves cost ~45 ms with the log off (the two-predecessor insert plan,
finding 5 above), so their `/proc` deltas (±2–8 ms) remain unusable; comments
use the model.

**Writers.** At W ≥ 4 the cost still disappears into the save lock's queue:
at k=10, post throughput 452 → 427–462 saves/s at W=4 and 377 → 402–444 at
W=16, deletions 419 → 484 and 380 → 441. At W=1 a relevant save gains ~0.9–1.3
ms of p50 (2.4 → 3.3–3.6 ms; before +2.4 to +4.7 ms).

### End to end: the matrix

| cell | mech | reads/s | ratio | write p50 ms | write p99 ms | PG CPU ms/read | conns per save | pool wait ms per save | afterSave ms (conns, pool wait) |
|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | fallback | 1649 ±79 | 100 | 10.1 | 111 | 1.5 | 1.0 | 0.02 | – |
| R=10 W=1 | log, before | 5020 ±164 | 261 | 42.8 | 129 | 0.361 | 6.7 | 0.06 | 22.0 |
| R=10 W=1 | log, after | 5046 ±110 | 253 | 41.1 | 127 | 0.352 | 6.4 | 0.05 | 20.1 (5.4, 0.08) |
| R=10 W=16 | fallback | 1591 ±54 | 100 | 13.3 | 155 | 1.6 | 1.0 | 0.02 | – |
| R=10 W=16 | log, before | 4077 ±123 | 98.5 | 323 | 637 | 0.499 | 6.7 | 4.1 | 28.6 |
| R=10 W=16 | log, after | 4283 ±2 | 98.5 | 305 ±25 | 657 | 0.467 | 6.5 | 4.0 | 24.4 (5.5, 3.5) |
| R=100 W=1 | fallback | 2438 ±98 | 134 | 33.7 | 151 | 1.0 | 1.0 | 12.3 | – |
| R=100 W=1 | log, before | 6276 ±75 | 1190 | 196 | 310 | 0.223 | 6.6 | 42.4 | 120 |
| R=100 W=1 | log, after | 6235 ±292 | 1144 | 193 | 309 | 0.222 | 6.3 | 40.2 | 115 (5.3, 34.2) |
| R=100 W=16 | fallback | 2577 ±59 | 100 | 186 | 527 | 1.1 | 1.0 | 13.9 | – |
| R=100 W=16 | log, before | 6436 ±168 | 204 | 501 | 833 | 0.308 | 6.7 | 86.2 | 105 |
| R=100 W=16 | log, after | 6715 ±193 | 210 | 491 | 790 | 0.291 | 6.4 | 79.3 | 94.5 (5.4, 66.7) |
| R=500 W=1 | fallback | 4747 ±304 | 428 | 72.1 | 177 | 0.499 | 1.0 | 42.4 | – |
| R=500 W=1 | log, before | 10392 ±277 | 4551 | 481 | 634 | 0.109 | 6.6 | 243 | 320 |
| R=500 W=1 | log, after | 10387 ±249 | 4467 | 492 | 634 | 0.107 | 6.4 | 238 | 313 (5.4, 201) |
| R=500 W=16 | fallback | 4299 ±362 | 141 | 519 | 859 | 0.596 | 1.0 | 53.7 | – |
| R=500 W=16 | log, before | 12006 ±89 | 510 | 680 | 1083 | 0.144 | 6.6 | 246 | 264 |
| R=500 W=16 | log, after | 11420 ±146 | 499 | 709 | 1093 | 0.149 | 6.3 | 249 | 266 (5.3, 210) |

"Before" is commit 2874141 rerun in this session. Reads/s of the same cells
in the first session were 1–15% higher for both mechanisms, so the container
drifted between sessions; compare within this table. Means of 2 reps; ± is half the range where it matters.

**Fixes 1 and 2 do not change the matrix.** Write latency, write throughput,
read throughput and Postgres CPU per read of the log cells are within the
repetition spread of the code before them (write p50 −6% to +4%, reads/s −5%
to +5%). That is what the write-cost model predicts for this workload: only
~114 feed instances are logged, so the per-instance tax was ~0.04 ms, and
writes follow the readers, so nearly every save lands in a logged instance
and pays the per-hit append (three transactions) that fix 3 addresses, not the
per-shape term fixes 1 and 2 removed.

### Pool use by a logged save

The hypothesis holds, and it explains most of the loaded write latency at
R ≥ 100. Counting every `pool.connect` a writer's `save` makes (wrapped,
attributed through async context) and its wait:

- A fallback save checks out **1.0** connection; a logged save **6.3–6.7**
  (6.6–6.7 before the fixes; after, 5.3–5.5 of them in `afterSave`: inverse,
  lookup, fact ids, reserve, insert, resolve).
- With readers saturating the pool of 20, each checkout queues behind them.
  Pool wait per logged save: 0.05 ms at R=10/W=1, 4 ms at R=10/W=16, 40 ms at
  R=100/W=1, 79–86 ms at R=100/W=16, 238–249 ms at R=500 — 3.3–5.7× the
  fallback save's single wait (12–54 ms at R ≥ 100), 3.3–6.2× counting the
code before the fixes.
- In `afterSave`, pool wait is 0.4% of its wall at R=10/W=1, 14% at
  R=10/W=16, 30% at R=100/W=1, 71% at R=100/W=16 and 64–79% at R=500.
- At R=10 the pool is not the cause: `afterSave` takes 20–24 ms with almost no
  wait, against ~5 ms per hit idle. The generator ran at 99–102% of one core
  (event-loop p99 15 ms), and a hit is ~18 sequential round trips, each
  resumed by the busy event loop; that is the likely cause (inferred, not
  isolated).

So the remaining lever for write latency under read load is the number of
connections and round trips per logged save: fix 3 (one transaction for
reserve, insert and resolve), and running `afterSave` on one checked-out
connection (or on the save's own, after its commit) would take a logged save
from ~6.4 checkouts to 1–2.

### Revised rule

With s = 0.48 [0.42, 0.56] ms saved per read, I ≈ 6 ms per init, a ≈ 2.9
[2.2, 3.5] ms of CPU per hit and τ ≈ 0:

- **Per shape.** ρ_S = c_S / s: **0.7 reads per relevant post (sitePosts), 0.5
  per post and 0.9 per deletion (siteLivePosts), 0.7 per comment
  (postComments); every upper bound ≤ 1.4.** Under 100 reads per write the
  shape term is met whenever g/f > ~0.01, where g is the share of all reads
  its logged instances serve and f the share of all writes of its relevant
  types: one percent of the reads per percent of the writes.
- **Per instance** (shape logged): r_i ≥ 0.5/s (the demand threshold, 30 per
  60 s; evict below 8) **and r_i ≥ a/s × w_i ≈ 6 [4, 8] × w_i**, where w_i is
  the rate of relevant saves landing in it. The W_total / 1,500 term is gone.
- **Binding term.** The per-hit ratio is now the only write term that is not
  near 1, and it is unchanged by these fixes; the init's amortization (13
  reads) and the demand threshold bind for most instances. Fix 3 would bring
  a to ~1 ms and the instance ratio to ~2.

Uncertainty: 2 repetitions; c_S after is 0.2–0.4 ms, so `/proc` resolution
(±0.05 ms per save over ~3,000 saves) is now a visible fraction of it; the
comment figures rest on the model (rmse 0.25 ms, larger than c_S's spread);
s comes from ~50-tuple instances.

## Shared shape set and one connection per save

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); the shared shape set (item 1, the race argument for any number of processes, what stays per process, and the two-process runs) describes the `feed_log_shape` table, now replaced by a set in the process's memory. One connection per save (item 2) still holds.

> **Stale (before #385).** Matrix write latencies and pool waits are superseded. See [After #385](#after-385-2026-12-22).

Measured 2026-12-21/22, same container, harness and method as above, with the
code before this change (826d44f) rerun in the same session and interleaved
with it run by run (baseline, then this change, each from a restored seed).
Write-cost grid: fallback, log with no instance, and each shape alone and all
three together at k ∈ {1, 100, all}, W ∈ {1, 4, 16}, 2 reps. Matrix: R ∈ {10,
100, 500} × W ∈ {1, 16} × {fallback, log 826d44f, log after}, 60 s after 15 s
warm-up, 2 reps, `initReads` 30 / `windowMs` 60 000 / `evictReads` 8. Raw rows:
`results/shared-shapes/` (this change, and the fallback cells) and
`results/shared-shapes-baseline/` (826d44f). `campaign.sh` there is the exact
sequence; `cmp.py` and `wcw.py` print the matrix and the writer tables.

### What changed

1. **The set of logged shapes lives in the database.** A new table,
   `feed_log_shape`, holds one row per specification text with the number of
   its instances that are initializing or ready, in any process. Step 1 of an
   initialization counts its instance in the transaction that inserts the
   instance row; an eviction uncounts it in the transaction that marks the row
   evicted (one statement: a data-modifying CTE over the evicted rows). After a
   save commits, `afterSave` reads `SELECT specification FROM feed_log_shape
   WHERE instances > 0 AND fact_types && $1` (named, generic plan) and runs the
   inverses of the shapes it returns; a process that has never seen a shape
   parses it from its text. No process keeps a copy, so no copy can be stale.
   Cost: one statement per save, on a connection the save already holds.
   A save of a type no logged shape pins sends that statement and nothing else.
2. **One connection per save.** `ConnectionFactory.withTransactionThen` runs
   the save's transaction and then, after its commit and before releasing the
   connection, `afterSave` on the same connection: shape read, inverses, type
   and role loads, instance lookup, fact ids, and the removal and the reserve,
   insert and resolve transactions. Reserve, insert and resolve are still three
   transactions, in that order, so the concurrency tests' ordering arguments
   are unchanged. If the eviction that follows a failed append fails on that
   connection too, the store retries it on a pooled one after releasing the
   save's. A failure before the instances are known evicts every live instance
   whose `fact_types` overlap the saved types, in any process.

**The race argument, for any number of processes** (`PostgresFeedLog.initialize`).
A tuple comes to exist when the save holding its last fact commits. If that
commit precedes the backfill snapshot, the snapshot holds the tuple. If it
follows it, then the writer's shape read, which starts after the commit on the
save's own connection, starts after the snapshot, hence after step 1 committed
in whatever process ran it; a READ COMMITTED statement sees every commit that
precedes its start, so it finds the shape counted, runs its inverse, and its
later lookup finds the instance row. A shape's count drops only in the
transaction that evicts one of its instances, so it is positive while any
instance is initializing or ready. Increments and decrements are row updates
of the form `instances = instances ± n`, which re-read the latest version under
a concurrent update, so none is lost.

**What stays per process, and why that is safe.** Demand counting and read
routing. A process serves a page from a log only when the page's own statement
reads the instance row as `ready`, so an eviction by another process makes the
read fall back (a log bookmark falls back to the start). A process that finds
an instance already initialized elsewhere adopts it (`isReady`). Two processes
with different demand can evict and rebuild one another's logs: that costs
initializations, never a tuple.

### Tests

All ten tests in `integration-test/jinaga-test/feed-log.test.js` pass against
PostgreSQL 16 (database `feedlogtest` on the load cluster) in 5 consecutive
runs. Two are new:

- "appends a save committed by another process to this process's log": two
  `PostgresStore`s on two pools; the second saves a post before the first
  initializes a log of a shape not logged before, then a post with its title
  and the deletion of the first post. At 826d44f it fails: the log still holds
  the deleted post and lacks the new one. After: passes.
- "checks out one pooled connection for a save that lands in a log" (counting
  `pool.connect`): a post with its title appended to a log, and a deletion
  removing it. At 826d44f: 7 checkouts for the first save. After: 1 each.

Mutant: a per-process cache of the shape-set read (keyed by the saved types,
never refreshed) fails the multi-process test 3 of 3 runs. `npm run build` and
`npm test` pass. The rest of the integration suite gives the same results at
826d44f and after (5 suites fail at both in this container for environmental
reasons: content service, bookmark-prune migration, duplicates, read endpoint,
time projection).

### Write cost (no readers): unchanged within noise

| shape | relevant type | c_S 826d44f [lo, hi] | c_S after [lo, hi] | ρ_S after | per hit 826d44f → after | afterSave wall, k=1, 826d44f → after |
|---|---|---|---|---|---|---|
| sitePosts | post | 0.16 [−0.06, 0.37] | 0.20 [0.20, 0.21] | 0.4 | 1.86 → 1.75 | 0.63 → 0.65 ms |
| siteLivePosts | post | −0.07 [−0.11, −0.03] | 0.15 [0.13, 0.17] | 0.3 | 2.37 → 2.34 | 0.58 → 0.68 ms |
| siteLivePosts | deletion | 0.13 [−0.06, 0.31] | 0.39 [0.32, 0.45] | 0.8 | 3.05 → 2.95 | 0.81 → 0.95 ms |
| postComments | comment (model) | 0.25 [−0.01, 0.50] | 0.24 [−0.02, 0.51] | 0.5 | 2.56 → 2.50 | 1.14 → 1.22 ms |

ms of Postgres CPU per relevant save at W=1 (`/proc`; comments by the
statement model, β = 0.082 ms per statement). ρ_S = c_S / 0.48 ms saved per
read. The shape read adds a named statement with a cached generic plan: 0.002–0.027 ms
of execution in `pg_stat_statements`, 0 plans, about one statement's overhead
(β ≈ 0.08 ms) of CPU, and 0.13–0.44 ms of wall per save, to every save,
relevant or not, once the log is enabled. With the log enabled and nothing
logged, Δ Postgres CPU per save against the disabled log is −0.09 ±0.15 ms
(post) and −0.10 ±0.14 (deletion), i.e. not measurable; `afterSave` takes
0.15–0.42 ms of wall (before: 0.01–0.03).

**Still flat in k.** At k = 1, 100, all the lookup takes 0.13–0.25 ms for a
post and 0.24–0.44 ms for a comment, and the fitted tax on a save of an
irrelevant type is 0.006 µs per logged feed instance (11 points, up to 20,000
instances). What grows with k is still only the share of saves that land in
a logged instance, times the per hit cost (1.75–2.95 ms, unchanged).

**Writers.** `afterSave` checked out 2.0 (k=1) to 8.0 (siteLivePosts
deletion, k=all) connections per relevant save at 826d44f, and 0 after. At
W ∈ {4, 16} with no readers the pool is not contended, and throughput and p50
are within the repetitions' spread of 826d44f (e.g. all three shapes, k=100,
deletions at W=16: 422 → 519 saves/s, p50 36.9 → 30.5 ms; posts at k=all, W=16:
457 → 438 saves/s).

### End to end: the matrix

| cell | mech | reads/s | read p50 ms | ratio | writes/s | write p50 ms | write p99 ms | PG CPU ms/read | conns per save | pool wait ms per save | afterSave ms |
|---|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | fallback | 1746 ±59 | 4.7 | 100 | 17.5 | 9.9 | 107 | 1.4 | 1.0 | 0.02 | – |
| R=10 W=1 | log 826d44f | 5404 ±180 | 1.1 | 254 | 21.3 | 37.1 | 123 | 0.346 | 6.4 | 0.05 | 18.4 |
| R=10 W=1 | log after | 5439 ±78 | 1.1 | 260 | 20.9 | 37.6 | 120 | 0.339 | 1.0 | 0.01 | 19.1 |
| R=10 W=16 | fallback | 1784 ±17 | 4.5 | 100 | 17.8 | 11.8 | 133 | 1.4 | 1.0 | 0.02 | – |
| R=10 W=16 | log 826d44f | 4157 ±208 | 1.8 | 99.5 | 41.8 | 379 ±13 | 627 | 0.486 | 6.4 | 5.6 | 23.5 |
| R=10 W=16 | log after | 4138 ±127 | 1.8 | 99.5 | 41.6 | 327 ±29 | 682 | 0.490 | 1.0 | 0.68 | 21.7 |
| R=100 W=1 | fallback | 2514 ±210 | 38.9 | 139 | 18.1 | 33.2 | 146 | 1.0 | 1.0 | 12.1 | – |
| R=100 W=1 | log 826d44f | 6676 ±100 | 11.9 | 1155 | 5.8 | 180 ±4 | 286 | 0.213 | 6.3 | 37.7 | 107 |
| R=100 W=1 | log after | 6983 ±109 | 11.3 | 958 | 7.3 | 136 ±5 | 240 | 0.210 | 1.0 | 5.8 | 74.9 |
| R=100 W=16 | fallback | 2870 ±76 | 33.6 | 100 | 28.7 | 192 | 526 | 0.929 | 1.0 | 12.8 | – |
| R=100 W=16 | log 826d44f | 7665 ±585 | 12.3 | 218 | 35.2 | 453 ±35 | 771 | 0.260 | 6.4 | 69.7 | 82.7 |
| R=100 W=16 | log after | 7179 ±494 | 13.2 | 186 | 38.5 | 411 ±14 | 719 | 0.277 | 1.0 | 12.8 | 19.6 |
| R=500 W=1 | fallback | 5215 ±425 | 95.9 | 439 | 11.9 | 67.5 | 162 | 0.466 | 1.0 | 39.2 | – |
| R=500 W=1 | log 826d44f | 12178 ±1513 | 37.6 | 4476 | 2.7 | 420 ±44 | 601 | 0.095 | 6.4 | 207 | 274 |
| R=500 W=1 | log after | 11879 ±1345 | 38.7 | 2419 | 4.9 | 214 ±26 | 301 | 0.103 | 1.0 | 31.4 | 105 |
| R=500 W=16 | fallback | 4621 ±253 | 108 | 138 | 33.4 | 474 | 810 | 0.560 | 1.0 | 49.3 | – |
| R=500 W=16 | log 826d44f | 12518 ±532 | 37.8 | 513 | 24.4 | 666 ±14 | 1044 | 0.138 | 6.3 | 229 | 244 |
| R=500 W=16 | log after | 11456 ±70 | 43.2 | 399 | 28.7 | 557 ±17 | 869 | 0.155 | 1.0 | 41.6 | 30.2 |

Means of 2 reps, ± half the range where it matters.

- **Checkouts 6.3–6.4 → 1.0 per logged save, and the pool wait falls to the
  fallback's.** Pool wait per logged save: 37.7 → 5.8 ms at R=100/W=1, 69.7 →
  12.8 at R=100/W=16, 207 → 31.4 at R=500/W=1, 229 → 41.6 at R=500/W=16; the
  fallback's single wait in the same cells is 12.1, 12.8, 39.2, 49.3 ms.
- **Write latency under read load.** p50 −24% at R=100/W=1 (180 → 136 ms),
  −9% at R=100/W=16, −49% at R=500/W=1 (420 → 214 ms), −16% at R=500/W=16
  (666 → 557 ms); p99 −7% to −50%. Write throughput rose where writers had
  fallen behind (R=500/W=1: 2.7 → 4.9 writes/s, achieved ratio 4476 → 2419;
  R=500/W=16: 24.4 → 28.7). A logged save still takes 1.5–3× the fallback's
  p50 at R ≥ 100: at W=1 `afterSave` still takes 75–105 ms with no pool wait,
  i.e. ~18 sequential round trips resumed by an event loop at 91–103% of a
  core (inferred, as before, not isolated), and at W=16 the save lock's queue.
  At R=10 nothing moves: the pool was never the cause there.
- **Holding the connection longer costs readers little.** Reads/s, read p50
  and Postgres CPU per read are within the repetitions' spread in five cells.
  At R=500/W=16 reads/s are 8% lower (12,518 ±532 → 11,456 ±70) and read p50
  14% higher; that cell also completed 18% more writes (ratio 513 → 399), each
  of which costs Postgres CPU. Connection time held by `afterSave` did not
  grow: 28.7 writes/s × 30 ms ≈ 0.9 of the pool's 20 connections after,
  against 24.4 × (244 − 194 ms waiting) ≈ 1.2 before. So the likelier cause
  is the extra writes, but this is not isolated.

### Two processes sharing the database

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); two processes sharing a database is no longer a supported deployment. The rows are kept as measured.

Two harness processes, each with half the readers, half the writers and a
pool of 10 (20 in all, as in one process), the same instances and readers
(`--seed`) and distinct writes (`--write-seed`), both with the log in `auto`.
After each run `check-logs.ts` compared every `ready` log with the feed query.

| run | reads/s (sum) | ratio | write p50 ms (p1, p2) | conns per save | pool wait ms per save | PG CPU ms per client read | per store read | ready logs checked | mismatched |
|---|---|---|---|---|---|---|---|---|---|
| R=100 W=16, rep 1 | 5,230 | 139 | 418, 429 | 1.0 | 15.3, 16.0 | 0.388 | 0.566 | 44 (16,173 tuples) | 0 |
| R=100 W=16, rep 2 | 5,397 | 140 | 415, 421 | 1.0 | 15.2, 15.4 | 0.375 | 0.547 | 44 (16,269) | 0 |
| R=500 W=16, rep 1 | 10,769 | 337 | 508, 497 | 1.0 | 41.0, 42.3 | 0.186 | 0.521 | 100 (19,494) | 0 |
| R=500 W=16, rep 2 | 9,724 | 340 | 564, 545 | 1.0 | 46.5, 45.7 | 0.201 | 0.560 | 100 (19,345) | 0 |
| one process, R=100 W=16 | 7,179 | 186 | 411 | 1.0 | 12.8 | 0.277 | 0.503 | – | – |
| one process, R=500 W=16 | 11,456 | 399 | 557 | 1.0 | 41.6 | 0.155 | 0.669 | – | – |

- **Correct.** Every ready log matched the feed query after every run, 0 of
  288 instances mismatched. To show the check can fail, the same procedure ran
  with process 2 never building a log of its own (`--log-init-reads` 10⁹,
  R=100, W=4, 30 s): at 826d44f 42 of 44 logs mismatched (343 tuples missing,
  68 removed tuples still present: process 2's posts and deletions); after
  the change, 0 of 44.
- **Cost.** A save costs the same in either process: 1.0 checkout, pool wait
  15 ms (R=100) and 41–47 ms (R=500) against 12.8 and 41.6 in one process,
  write p50 −11% to +1% of one process at R=500 and +1% to +4% at R=100. Postgres
  CPU per *store* read is the same or lower. Per *client* read it is 36–40%
  higher at R=100 and 20–30% at R=500, and reads/s are 25% and 6–15% lower,
  because the in-flight coalescing is per process: the same instances read
  in two processes reach the store 0.69 (R=100) and 0.36 (R=500) times per
  client read, against 0.55 and 0.23 in one. That is the harness's coalescing,
  not the log.

### Revised rule

With s = 0.48 [0.42, 0.56] ms saved per read, I ≈ 6 ms per init, a ≈ 1.8–3.0
ms of CPU per hit:

- **Enabling the log** now costs every save one statement (≈ 0.1 ms CPU, i.e.
  ≈ 0.2 reads' worth, and 0.15–0.4 ms of wall), whatever is logged. Under
  100 reads per write that is 0.2% of the reads' saving; it is the price of
  appending saves from every process.
- **Per shape** unchanged: ρ_S = c_S / s = 0.3–0.8 reads per relevant save,
  every upper bound ≤ 1.2; the shape term is met when g/f > ~0.01.
- **Per instance** unchanged: r_i ≥ 0.5/s (30 per 60 s; evict below 8) and
  r_i ≥ a/s × w_i ≈ 4–6 × w_i.
- **Write latency.** A logged save no longer queues behind readers more than
  once: its pool wait equals the fallback save's. What remains is the per hit
  work (≈ 18 round trips, three transactions), which fix 3 addresses.
- **Deployment.** Any number of processes may share the database with the log
  enabled; the multi-process caveat above no longer applies. *(No longer
  applies: one process per database; see [One process per
  database](#one-process-per-database-2026-12-22).)*

Uncertainty: 2 repetitions; c_S is 0.15–0.4 ms, close to the `/proc`
resolution; the comment figures rest on the statement model; the two-process
runs share one 4-CPU container with Postgres, so a second Node process takes
CPU from Postgres as well as giving the generator more.

## Append in one transaction

> **Stale (before #385).** Matrix write latencies and writes/s are superseded; per-hit cost and c_S were remeasured and stand. See [After #385](#after-385-2026-12-22).

Measured 2026-12-22 (fix 3). The code before it, 8fec256, was rerun in this
session as the baseline for every compared cell. Write-cost grid: fallback,
log with no instance, each shape alone and all three together at k ∈ {1,
100, all}, W ∈ {1, 4, 16}, post, deletion and comment saves, 2 reps (titles,
relevant to no shape, were dropped). Hot instance: `--hot`, every post into
one logged instance, W ∈ {1, 4, 16}, 2 reps. Matrix: R ∈ {10, 100, 500} ×
W ∈ {1, 16} × {fallback, log 8fec256, log after}, 60 s after 15 s warm-up,
interleaved cell by cell, 2 reps, `initReads` 30 / `windowMs` 60 000 /
`evictReads` 8. Raw rows: `results/one-transaction/` and
`results/one-transaction-baseline/`; `campaign.sh` is the sequence, `ana.py`
prints the write-cost tables and `cmp.py` the matrix.

The container restarted during the campaign (on a host about 25% slower for
a single fallback writer), and two defects in the first version of this
change were found and fixed (below); every number here comes from runs after
the restart, of the committed code. The grid's baseline ran before the final
"after" grid rather than interleaved with it (07:39–09:38 and 09:44–10:42
UTC), the hot runs likewise; the matrix is interleaved.

### What changed

1. **The append is one transaction** (`PostgresFeedLog.append`), as
   jinaga-spec's `FeedLog.lean` states and `Proofs/FeedLog.lean` proves
   (`reach_dense`, `no_late_publication`, `caught`, `delivered`,
   `merged_refines`, `ordered_no_cycle`):

   ```
   BEGIN; SET LOCAL …                                          -- one round trip
   SELECT … FROM feed_log_instance WHERE instance_id = ANY(…) AND state <> 'evicted'
     ORDER BY instance_id FOR UPDATE                           -- held to COMMIT
   for each locked instance i with next_position ≠ W + 1: evict i, in this transaction
   one statement: fresh := tuples with no positioned row, each once;
     insert fresh[k] at W_i + 1 + k ON CONFLICT (instance_id, hashes)
       DO UPDATE SET position = EXCLUDED.position WHERE position IS NULL;
     W_i := W_i + |fresh|, next_position := W_i + 1
   COMMIT                                                      -- any error: ROLLBACK
   ```

   Positions are dense, 1 … W; a rollback leaves `W` where it was, so the next
   append reuses positions no reader was handed ("never reused once
   published"). A tombstone met by the insert takes the position and stays
   removed, so a backfill/writer race or a removal before the append no longer
   leaves a gap. The reservation book (`reservations.ts`) and the reserve and
   resolve transactions are gone; `pageOf` moved to `log-page.ts`.
   > **No longer applies (2026-12-22).** The switch below, its guard, the
   > `next_position` column, the reservation table and the eviction's
   > key-ordered tuple lock are removed: see [No upgrade path](#no-upgrade-path-2026-12-22).

2. **The switch.** The append is safe on an instance only when nothing is
   reserved above `W`, i.e. `next_position = W + 1` (jinaga-spec `idle_iff`,
   `merged_switch`, `inv158_reach`). A crash between #158's insert and
   resolve can leave committed rows above `W`; appending at `W + 1` then puts
   two rows at one position, and a full page can return one and move past
   the other. Under the lock, on every append (a three-transaction writer in
   another process may still reserve during an upgrade), an instance with
   `next_position ≠ W + 1` is evicted instead of appended to; a demand-driven
   log is rebuilt in a new generation. The append keeps `next_position = W + 1`
   so that such a writer reserves above its rows. Belt and braces: the
   position index is now unique, `ux_feed_log_tuple_position` on
   `(instance_id, position) WHERE position IS NOT NULL` (tombstones have no
   position), so any other route to a shared position is an error, which
   evicts, rather than a skipped tuple. `setup.sql` evicts any instance that
   holds a duplicate position before it builds the index.
3. **Lock order.** Every transaction that writes a log takes instance rows
   first, in `instance_id` order, then shape rows in `text_md5` order, then
   tuple rows in `(instance_id, hashes)` order. `remove()` now locks its
   instance rows before its tombstones; `evictWhere` locks its instance rows
   (`SELECT … ORDER BY instance_id FOR UPDATE`) before its `UPDATE`, its shape
   rows in order, and its tuple rows in key order before its `DELETE` (the
   last for a three-transaction writer during an upgrade, which takes no
   instance lock). Before, an eviction deleting tuples in scan order and a
   removal marking them in hash order deadlocked.
4. **The append's statements are planned with sequential scans, hash joins
   and merge joins off** (`SET LOCAL`, in the BEGIN round trip). They are
   named, as the rest of the write path's are, and a connection keeps the
   generic plan it first makes. Made while the log tables were nearly empty,
   that plan scanned them whole: the first version of this change spent 2–6
   ms per append in that statement instead of 0.15 (W=1 segments right after
   a large backfill; hot-instance segments as the log grew) until autovacuum's
   `ANALYZE` replaced the plan, and once 57 ms. `EXPLAIN` of the generic plan
   on empty tables: hash anti join over a sequential scan of
   `feed_log_tuple` without the settings, index probes of
   `ux_feed_log_tuple` and the instance key with them. Sent unnamed instead,
   an append paid 0.35 ms of planning and about 0.8 ms more wall. The
   write-cost harness now runs `ANALYZE` on the log tables after pinning, as
   autovacuum would on a running server.

**Correction.** "Recommended write-path fixes" said appends were already
serialized by the save lock. They are not: `afterSave` runs after the save
has committed and released the advisory lock. The merged protocol is safe
because of the instance row's lock, held to commit, and that lock serializes
appends to one instance (measured below).

### Tests

All fourteen tests in `integration-test/jinaga-test/feed-log.test.js` pass
against PostgreSQL 16 (database `feedlogtest`) in 5 consecutive runs; `npm
run build` and `npm test` pass. Four are new; each fails at 8fec256 (the same
file, run against 8fec256's build and schema):

| test | 8fec256 | after |
|---|---|---|
| keeps positions dense, 1 to W, through concurrent appends that share tuples (12 concurrent appends of 8 of 30 tuples) | fails: positions have gaps | passes |
| leaves no gap when an append rolls back (a tuple with no hashes violates NOT NULL) | fails: the next tuple at position 4, positions 2–3 a gap | passes: positions 1, 2 |
| does not append behind rows a stranded reservation left above the watermark (W = 0, committed reservation 1–101 with rows at 2–101, then 51 and 60 saves) | fails (W stays 0: the stranded reservation holds the log back) | passes |
| evicts and removes overlapping tuples concurrently without a deadlock (3 repetitions; a third connection holds the eviction's first heap tuple until both are queued, observed in `pg_stat_activity`; the evicting store has index scans off) | fails: `deadlock detected` in 3 of 3 | passes: 0 of 3, every run, the instance evicted |

The stranded-reservation test is the reviewers' counterexample (removed with
the upgrade path; see [No upgrade path](#no-upgrade-path-2026-12-22)). With item 2's
check removed and the non-unique position index restored it fails with one
tuple never delivered (a page boundary falls between two rows at one
position); with the check removed but the unique index kept it passes,
because the second colliding insert errors and evicts.

Mutant: the lock released before the insert (COMMIT and BEGIN after the
locking `SELECT`, so the insert runs outside it) fails the dense-positions
test 3 of 3 runs (and the reader-bookmark test once).

### Per hit: 15 statements → 4, CPU 2.2–3.2 → 0.5–0.9 ms

W = 1, k = all (every relevant save lands in a logged instance), means of 2
reps:

| shapes | type | append statements per hit | append wall ms per hit | Postgres CPU per hit, ms (/proc, k=all − k=1) [lo, hi after] | by statement model (β 0.08–0.14) | `afterSave` ms |
|---|---|---|---|---|---|---|
| sitePosts | post | 15 → 4 | 3.67 → 0.97 | 2.21 → 0.65 [0.49, 0.81] | 1.9–2.8 → 0.49–0.73 | 4.61 → 1.82 |
| siteLivePosts | post | 15 → 4 | 3.96 → 1.05 | 2.47 → 0.69 [0.45, 0.94] | 1.9–2.8 → 0.50–0.74 | 5.00 → 1.99 |
| siteLivePosts | deletion (append + removal) | 15 → 4 | 4.24 → 0.99 | 3.15 → 1.21 [0.93, 1.49] | 1.9–2.8 → 0.51–0.75 | 6.85 → 3.24 |
| postComments (20,000 instances) | comment | 15 → 4 | 5.05 → 2.17 | /proc unusable | 2.1–3.0 → 0.90–1.14 | 5.92 → 3.48 |
| all three | post (2 appends) | 8.5 → 2 | 2.46 → 0.77 | 1.52 → 0.50 [0.35, 0.64] | 1.2–1.7 → 0.40–0.52 | 6.36 → 2.72 |

Statement counts are round trips: BEGIN with its settings, the lock, the
insert, COMMIT. The statement model is `pg_stat_statements` exec + plan of the
append's statements plus β per statement, per appended tuple; its
`pg_stat_statements` part fell 0.68–0.88 → 0.17–0.19 ms (0.58 at 20,000
logged instances). Comment saves still cost ~60 ms with the log off (the
two-predecessor insert plan), so their `/proc` deltas are noise.

**Shape cost and flatness.** c_S (k = 1, against the disabled log): post
0.17 [0.12, 0.22] and 0.21 [0.19, 0.23], deletion 0.32 [0.30, 0.34] (8fec256
in this session: 0.23, 0.29, 0.35): unchanged within noise, as expected,
since at k = 1 almost no save lands. Δ CPU at k = 1 / 100 / all: post 0.17 /
0.43 / 0.82, deletion 0.32 / 0.78 / 1.53, i.e. c_S plus the hit fraction
(0, 0.33, 1) times the per-hit cost: flat per hit in k.

**Writers** (k = all, saves/s, 8fec256 → after; log off in brackets): posts
135 → 221 at W=1 (334), 417 → 511 at W=4 (470), 383 → 444 at W=16 (386);
deletions 100 → 168, 340 → 498, 340 → 464; p50 at W=16 40 → 35 ms (41). At
W ≥ 4 the logged save now keeps pace with the disabled log, because the save
lock, not the log, is the queue.

### Hot instance: one log, W writers

| shape | W | saves/s 8fec256 | after | save p50 ms | save p99 ms | append wall ms | Postgres CPU per save ms |
|---|---|---|---|---|---|---|---|
| sitePosts | 1 | 132 ±2 | 228 ±9 | 7.1 → 4.1 | 13.8 → 8.7 | 3.77 → 0.91 | 4.20 → 2.30 |
| sitePosts | 4 | 355 ±10 | 511 ±14 | 10.9 → 7.5 | 19.7 → 13.5 | 7.14 → 1.07 | 4.56 → 2.69 |
| sitePosts | 16 | 322 ±18 | 507 ±0 | 43.8 → 31.2 | 141 → 44 | 44.4 → 1.10 | 5.42 → 2.82 |
| siteLivePosts | 1 | 143 ±1 | 220 ±11 | 6.5 → 4.3 | 13.4 → 8.9 | 3.45 → 0.92 | 3.89 → 2.41 |
| siteLivePosts | 4 | 354 ±11 | 515 ±5 | 10.9 → 7.4 | 20.6 → 13.3 | 7.11 → 1.05 | 4.57 → 2.70 |
| siteLivePosts | 16 | 313 ±14 | 486 ±10 | 43.9 → 32.3 | 150 → 50 | 45.7 → 1.18 | 5.63 → 3.00 |

The merged protocol serializes appends to one instance on its row lock, held
across the insert and two client round trips (about 1 ms). It was already
serialized at 8fec256: reserve and resolve each lock the same row, and at
W=16 each waited 23–28 ms for it, so the append took 44 ms there and 1.1 ms
now. A hot instance now absorbs about 500 saves/s, the save lock's rate with
the log off; the instance lock is not the limit in this container.

One run in eight at W ≥ 4 convoyed (`results/one-transaction/hot-extra/`, a
verification run of the committed code before the campaign: siteLivePosts,
W=4 391 saves/s with appends at 5.4 ms, W=16 254 saves/s at 58.7 ms, against
515 and 486 in the other runs). Postgres-side time of the lock and insert
statements rose to 4.2 and 57.5 ms, with no planning, so the time was spent
waiting for the lock; the likely cause is a lock holder delayed between its
statements by the generator's event loop (inferred, not isolated). Sending
the lock, insert and COMMIT in one round trip would keep the lock inside the
server; not done.

### End to end: the matrix

| cell | mech | reads/s | read p50 | ratio | writes/s | write p50 ms | write p99 ms | PG CPU ms/read | pool wait ms per save | `afterSave` ms |
|---|---|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | fallback | 1600 ±29 | 5.0 | 100 | 16.0 | 10.6 | 114 | 1.5 | 0.02 | – |
| R=10 W=1 | log 8fec256 | 4876 ±72 | 1.2 | 248 | 19.6 | 43.5 | 128 | 0.357 | 0.01 | 22.3 |
| R=10 W=1 | log after | 4548 ±9 | 1.3 | 188 | 24.3 | 29.3 | 111 | 0.392 | 0.01 | 11.6 |
| R=10 W=16 | fallback | 1663 ±13 | 4.9 | 100 | 16.6 | 11.7 | 124 | 1.5 | 0.02 | – |
| R=10 W=16 | log 8fec256 | 4188 ±118 | 1.7 | 100 | 41.9 | 320 ±34 | 620 | 0.480 | 0.58 | 21.7 |
| R=10 W=16 | log after | 4293 ±8 | 1.7 | 97 | 44.3 | 281 ±30 | 549 | 0.459 | 0.54 | 10.5 |
| R=100 W=1 | fallback | 2485 ±47 | 38.8 | 131 | 19.0 | 33.0 | 136 | 1.0 | 12.0 | – |
| R=100 W=1 | log 8fec256 | 6258 ±234 | 12.8 | 954 | 6.6 | 153 ±10 | 249 | 0.222 | 6.2 | 86.3 |
| R=100 W=1 | log after | 5837 ±292 | 13.7 | 675 | 8.6 | 114 ±4 | 186 | 0.239 | 6.8 | 44.4 |
| R=100 W=16 | fallback | 2518 ±41 | 38.5 | 100 | 25.2 | 161 | 534 | 1.0 | 14.1 | – |
| R=100 W=16 | log 8fec256 | 6096 ±63 | 15.6 | 178 | 34.3 | 459 | 765 | 0.319 | 14.8 | 22.3 |
| R=100 W=16 | log after | 6615 ±384 | 14.4 | 177 | 37.3 | 426 | 691 | 0.294 | 13.7 | 10.6 |
| R=500 W=1 | fallback | 4628 ±308 | 108 | 423 | 10.9 | 75.7 | 171 | 0.495 | 43.7 | – |
| R=500 W=1 | log 8fec256 | 10477 ±6 | 43.4 | 2437 | 4.3 | 241 | 344 | 0.109 | 35.6 | 119 |
| R=500 W=1 | log after | 10788 ±67 | 42.2 | 1761 | 6.1 | 160 | 241 | 0.110 | 33.8 | 53.6 |
| R=500 W=16 | fallback | 4349 ±18 | 115 | 135 | 32.2 | 495 | 811 | 0.576 | 52.9 | – |
| R=500 W=16 | log 8fec256 | 11544 ±325 | 42.7 | 385 | 30.0 | 532 ±17 | 826 | 0.154 | 41.3 | 30.7 |
| R=500 W=16 | log after | 11009 ±316 | 44.6 | 383 | 28.7 | 551 ±24 | 879 | 0.155 | 43.5 | 15.8 |

Means of 2 reps, ± half the range where it matters.

- **`afterSave` halves in every cell** (22 → 12 ms at R=10/W=1, 86 → 44 at
  R=100/W=1, 119 → 54 at R=500/W=1; 22–31 → 11–16 at W=16): about 11 fewer
  round trips, each resumed by an event loop near a full core.
- **Write latency at W=1 falls 25–34%** (p50 43.5 → 29.3, 153 → 114, 241 →
  160 ms; p99 −13% to −30%), and writers keep closer to 100:1 (achieved ratio
  248 → 188, 954 → 675, 2437 → 1761). At W=16 write p50 moves −12%, −7% and
  +4%, within or near the spread: there the queue is the save lock.
- **Reads.** Reads/s and Postgres CPU per read are within the spread except
  R=10/W=1 and R=100/W=1, where reads/s fell 7% (4876 → 4548, 6258 → 5837
  ±292) and CPU per read rose 10% and 8%: those cells completed 24% and 30%
  more writes, each of which costs Postgres CPU. Not isolated.
- **Two processes sharing the database** (no longer a supported deployment;
  kept as measured) (R=100 and R=500, W=16, each process
  half the readers, writers and pool): after each run `check-logs.ts`
  compared every ready log with the feed query: **0 of 144 mismatched**
  (44 logs with 15,922 tuples; 100 with 19,329).

### Revised rule

With s = 0.48 [0.42, 0.56] ms saved per read, I ≈ 6 ms per init, and now
a ≈ 0.65 [0.45, 0.94] ms of Postgres CPU per hit (posts; 0.9–1.1 by the
model at 20,000 logged instances):

- **Enabling the log** unchanged: one statement per save (≈ 0.1 ms CPU).
- **Per shape** unchanged: ρ_S = c_S / s = 0.4 per post, 0.7 per deletion,
  every upper bound ≤ 0.8 in this session; met when g/f > ~0.01.
- **Per instance**, shape logged: r_i ≥ 0.5/s (30 per 60 s; evict below 8)
  **and r_i ≥ a/s × w_i ≈ 1.4 [0.8, 2.2] × w_i** (was 4–6). The store
  averages 100 reads per write, so the instance term binds only for an
  instance whose share of all writes is ~70 times its share of all reads;
  the init's amortization (≈ 13 reads) and the demand threshold bind
  everywhere else.
- **Hot instances.** Appends to one instance are serialized on its row lock
  for about 1 ms each; one instance absorbed ~500 saves/s here, the save
  lock's rate. Above that rate, a log stops being free for its writers, which
  wait for the lock in `afterSave` (after their save has committed).
- **Upgrades.** A log kept by the three-transaction protocol is evicted at
  its first append under this code if anything is reserved above its
  watermark, and is otherwise appended to in place.

Uncertainty: 2 repetitions; the per-hit `/proc` figures span ±0.2 ms between
repetitions; comment figures rest on the statement model (β 0.08–0.14); the
grid's baseline and after runs were not interleaved; one hot run in eight
convoyed; all on a warm cache with 4 shared vCPU.

## Long-poll workers and a cost-based trigger

Measured 2026-12-22, same container, at commit ac2f514 (the watermark cache
and the observed-cost trigger) unless a row says 4a6cda5. Raw rows:
`results/queue/bench.csv` (one read at a time), `results/queue-worker/runs.csv`
(workers through HTTP), `results/worker/runs.csv` (blog workers on streams,
partial). `python3 ana-queue.py` regenerates the queue tables.

A worker polls a subscription for work: it reads the feeds of a queue every
five minutes and holds the socket open, and an inverse makes the long poll
return when work arrives. Writes are rare, so nearly every read finds
nothing. The cost that matters is **database connections**: on the fallback
each of those empty reads checks out pooled connections and runs the feed
query; a log answers it from one range scan; and, with the watermark cache
added here, a logged instance answers it with no connection at all.

### The queue, and which fixes this branch has

The model is `queue.ts`: `Work.Item` under a `Work.Queue`, excluded by a
`Work.Item.Completion`:

```
(q: Work.Queue) { i: Work.Item [ i->queue: Work.Queue = q !E { c: Work.Item.Completion [ c->item: Work.Item = i ] } ] } => i
```

`buildFeeds` gives two feeds: **open** (items with the `!E`, the anti-join) and
**completions** (queue → item → completion, the excluding branch). Every item
is completed, so the open feed is empty while its history grows. The seed
(`queue-seed.sh`) adds 19 such queues of 100, 1,000, 10,000 and 50,000 items
to the blog seed (352k facts in all).

Present in this branch: jinaga-server #206 (bound a page by the bookmark's
largest fact id: dec369c, af98158) and #326 through #328 (answer an empty page
at the store's high-water mark: 657e715, 36b42a7, cbb3360). Not present:
jinaga.js #294 (deliver one witness per binding of an existential) is open and
not in the jinaga 7.0.0 the server builds against; it would not change this
queue, which has one completion per item. jinaga-spec #146 (when a replicator
may answer an empty page at its high-water mark) is open in the spec; the
server does so anyway (#326), and the log refuses to initialize an instance
whose givens are not stored, citing it.

### The hypothesis, tested: which empty read walks the history

The hypothesis was that an empty read of an all-excluded queue evaluates the
anti-join over the whole history. **It does not: the open feed's empty read is
bounded.** `EXPLAIN (ANALYZE, BUFFERS)` of a caught-up read (bookmark at the
high-water mark, 50,000 completed items): the #206 anchor
`e1.successor_fact_id >= $hwm` drives an index scan of the item edge that
finds nothing, 3 buffers, 0.06 ms; the anti-join never runs. **The read that
walks the history is the completions feed's.** Its anchor lands on the
completion edge, the last join in the pinned order (`join_collapse_limit = 1`),
so Postgres enumerates all 50,000 items of the queue and probes each for a
completion above the mark: 350,259 buffers, 109 ms. A reader from the empty
bookmark walks both feeds (open 167 ms, completions 192 ms per page), and a
new reader catching up on the completions feed through the fallback pages
500 times, each page walking the history again: 75 s at 50,000.

So the queue is the most expensive feed for the fallback, as supposed, but
through the feed of its exclusions, not the anti-join. A plan that starts
from the edges above the bookmark would bound it; that is a change to the
SQL, not made here.

Per read, sequential, no other load (`queue-bench.ts`, means of 2 reps;
connection-hold is the time a pooled connection is checked out):

| history | feed | read | fallback: checkouts / hold ms / buffers | log: checkouts / hold ms | log + cache |
|---|---|---|---|---|---|
| 100 | open | caught up, empty | 2 / 1.15 / 17 | 1 / 0.71 | 0 / 0 |
| 100 | completions | caught up, empty | 2 / 2.14 / 718 | 1 / 0.75 | 0 / 0 |
| 1,000 | open | caught up, empty | 2 / 1.08 / 17 | 1 / 0.52 | 0 / 0 |
| 1,000 | completions | caught up, empty | 2 / 4.92 / 7,023 | 1 / 0.68 | 0 / 0 |
| 10,000 | open | caught up, empty | 2 / 1.03 / 17 | 1 / 0.64 | 0 / 0 |
| 10,000 | completions | caught up, empty | 2 / 32.4 / 70,061 | 1 / 0.62 | 0 / 0 |
| 50,000 | open | caught up, empty | 2 / 1.23 / 17 | 1 / 0.51 | 0 / 0 |
| 50,000 | completions | caught up, empty | 2 / 108.8 / 350,268 | 1 / 0.54 | 0 / 0 |
| 50,000 | open | from the empty bookmark | 2 / 167 / 500,270 | 1 / 0.54 | – |
| 50,000 | completions | new reader, all pages | 1,002 / 74,690 | 501 / 921 | – |

Init cost grows with history (wall ms, the whole backfill; hold is the same
order): open 11 / 17 / 42 / 152 ms and completions 46 / 49 / 345 / 2,193 ms at
100 / 1k / 10k / 50k items. The completions init is 10–22× its caught-up
empty read (21.7, 10.0, 10.7, 20.2 at the four sizes); the open init is
10–120× its empty read, because that read is bounded and the backfill is not.

### Watermark cache

`src/feeds/feed-log/watermark-cache.ts`. Each process keeps, per logged
instance, the watermark and generation it last read from the database. A read
from a log bookmark of that generation at or past the watermark returns no
tuples and the same bookmark, with no connection.

- **Safety.** An entry is a watermark read from a committed snapshot, and
  within a generation the watermark only grows, so an entry is never above the
  true watermark. The cache answers only a position at or past it, and leaves
  the bookmark unchanged, so the next read starts from the same position: a
  stale entry can delay a tuple, never skip one.
- **Invalidation.** An append or an eviction in this process drops the
  instance's entry after its commit and before the save returns, so before
  this process's observers wake a reader. *(What follows, about other
  processes, the listener and its notifications, no longer applies: one
  process per database, and the cache is invalidated by this process's own
  commits only.)* One in another process sends
  `pg_notify('jinaga_feed_log.<schema>', ids)` in its transaction, delivered on
  commit to every process's listening connection (one per process, outside the
  pool, started with the first ready log). A read that raced an invalidation
  does not refill the cache: it offers what it read with a token taken before
  its statement, refused if the instance was invalidated since. Entries are
  kept only while the listener is up; when it drops, all go, and none is
  accepted until it listens again.
- **Liveness bound.** A tuple committed at time t past a reader's position is
  served by the reader's first read after t if this process wrote it, or after
  t + δ, δ the notification's delivery delay, if another did. Without the cache
  the bound is t.
- Cost on the write path: the append's statement carries the `pg_notify` (no
  extra statement); an eviction sends one more. `NOTIFY` serializes commits
  that notify on a global lock; the matrix below has 16 writers.

### Workers polling queues (`queue-worker.ts`)

Two queues of the given history, K = 5 workers on each, polling both feeds
every 5 minutes, compressed 150× (every 2 s), from caught-up bookmarks; a
producer adds items at 1/day, 1/h or 1/min per queue, and the first worker to
find one completes it. Server: `worker-server.ts` with a keystore (reads merge
in flight), pool 10. 30 s measured, 2 reps; "cost trigger" is mechanism `log`
with the new trigger after a 30 s settle (its horizon compressed by the same
150×). Per request (one GET of one feed's page); occupancy is connections held
by the pool, mean (Little's law: hold time / window) and peak:

| writes / queue | history | mechanism | checkouts / req | hold ms / req | occupancy mean / peak | Postgres CPU ms / req | statement ms / req | buffers / req |
|---|---|---|---|---|---|---|---|---|
| 1/h | 100 | fallback | 2.00 | 3.20 | 0.037 / 2 | 1.63 | 0.57 | 393 |
| 1/h | 100 | log | 1.00 | 1.17 | 0.019 / 2 | 0.90 | 0.10 | 8 |
| 1/h | 100 | log + cache | 0.115 | 0.14 | 0.007 / 1 | 0.34 | 0.04 | 6 |
| 1/h | 100 | cost trigger (+ cache) | 0.138 | 0.16 | 0.005 / 1 | 0.31 | 0.03 | 5 |
| 1/h | 1,000 | fallback | 2.00 | 5.61 | 0.063 / 2 | 4.00 | 2.89 | 3,683 |
| 1/h | 1,000 | log + cache | 0.115 | 0.14 | 0.007 / 1 | 0.39 | 0.05 | 16 |
| 1/h | 1,000 | cost trigger | 0.138 | 0.17 | 0.005 / 1 | 0.29 | 0.03 | 4 |
| 1/h | 10,000 | fallback | 2.00 | 19.1 | 0.202 / 2 | 17.3 | 16.2 | 36,339 |
| 1/h | 10,000 | log | 1.00 | 1.09 | 0.018 / 2 | 1.04 | 0.09 | 10 |
| 1/h | 10,000 | log + cache | 0.115 | 0.15 | 0.008 / 2 | 0.59 | 0.05 | 7 |
| 1/h | 10,000 | cost trigger | 0.138 | 0.17 | 0.005 / 2 | 0.40 | 0.03 | 4 |
| 1/h | 50,000 | fallback | 1.58 | 50.5 | 0.514 / 2–3 | 49.0 | 48.2 | 141,750 |
| 1/h | 50,000 | log | 1.00 | 1.06 | 0.018 / 2 | 0.84 | 0.09 | 10 |
| 1/h | 50,000 | log + cache | 0.115 | 0.15 | 0.008 / 1 | 0.70 | 0.05 | 7 |
| 1/h | 50,000 | cost trigger | 0.120 | 0.16 | 0.005 / 1–2 | 1.05 | 0.04 | 4 |
| 1/day | 10,000 | fallback | 2.00 | 19.8 | 0.191 / 2 | 17.7 | 16.7 | 35,039 |
| 1/day | 10,000 | log | 1.00 | 1.11 | 0.011 / 2 | 0.57 | 0.05 | 3 |
| 1/day | 10,000 | log + cache | **0** | **0** | **0 / 0** | 0.10 | 0 | 0 |
| 1/day | 10,000 | cost trigger | **0** | **0** | **0 / 0** | 0.33 | 0 | 0 |
| 1/day | 50,000 | fallback | 1.52 | 50.3 | 0.469 / 2 | 48.2 | 47.4 | 132,608 |
| 1/day | 50,000 | log | 1.00 | 1.14 | 0.011 / 1–2 | 0.60 | 0.05 | 4 |
| 1/day | 50,000 | log + cache | **0** | **0** | **0 / 0** | 0.15 | 0 | 0 |
| 1/day | 50,000 | cost trigger | **0** | **0** | **0 / 0** | 0.87 | 0 | 0 |
| 1/min | 10,000 | fallback | 1.95 | 19.7 | 0.403 / 3 | 19.5 | 17.5 | 39,132 |
| 1/min | 10,000 | log | 0.97 | 0.94 | 0.139 / 4–5 | 3.30 | 0.65 | 95 |
| 1/min | 10,000 | log + cache | 0.54 | 0.57 | 0.136 / 3–4 | 3.28 | 0.62 | 95 |
| 1/min | 10,000 | cost trigger | 0.52 | 0.55 | 0.126 / 4–5 | 3.06 | 0.57 | 83 |
| 1/min | 50,000 | fallback | 1.50 | 48.7 | 0.885 / 4 | 48.5 | 46.8 | 125,839 |
| 1/min | 50,000 | log | 0.99 | 0.99 | 0.156 / 3 | 3.71 | 0.68 | 101 |
| 1/min | 50,000 | log + cache | 0.53 | 0.62 | 0.155 / 3–4 | 3.72 | 0.72 | 100 |
| 1/min | 50,000 | cost trigger | 0.48 | 0.53 | 0.135 / 5 | 3.20 | 0.72 | 85 |

Postgres CPU per request includes the writes, which at 1/min dominate it on
every mechanism with a log (items, completions and their appends), and the
cost trigger's init during the settle shows in its 50,000 rows. Idle Postgres
CPU is 0.05% of a core. Fallback checkouts fall below 2 at 50,000 because the
workers' reads overlap for 50 ms and merge in flight. Poll latency p50 / p99:
fallback 89 / 190 ms at 50,000, log 2.9 / 5.1 ms, log + cache 1.9 / 4.8 ms.

**Per worker and hour**, at the real period (12 polls of 2 feeds = 24
requests), with writes 1/day: the fallback holds connections 24 × 50 = 1.2 s
and Postgres 1.2 s of CPU at 50,000 items (0.48 s at 10,000, 0.13 s at 1,000,
0.08 s at 100), in 48 checkouts. A log holds 26 ms in 24 checkouts. The cache
holds none. With writes 1/h, each item and its completion invalidate both
entries, and the reads that follow refill them: 0.12–0.14 checkouts per
request. At 1/min the cache still halves the log's checkouts.

### The trigger, by observed cost

`src/feeds/feed-log/demand.ts`. Per instance, every read is priced at the
connection time it took on the path that served it (the fallback's
`PostgresStore.feed` from after the log's decision to its rows; a log page;
zero from the cache), and adds to a decayed saving the difference from a
running estimate of the other path:

    fallback read costing f:  S += f − l̂        log read costing l:  S += f̂ − l
    net = S − W · hitCostMs          (W: decayed landing writes)

Initialize when net exceeds the instance's init cost: measured, once it has
been initialized; before that `max(initCostMs, initReadRatio · f̂)`, since a
backfill scans what a fallback read scans and writes the tuples besides; the
first log of a shape in a process must also repay the shape's write overhead
(`shapePays`). Evict when net < 0, or the shape's logs together stop repaying
it, or past `maxLogs` (least recently read first). Empty reads count fully: an
empty fallback read of the completions feed at 50,000 adds ~108 ms.

Defaults (`defaultTrigger`): horizon 6 h, `initCostMs` 10, `initReadRatio` 20,
`readSavingMs` 0.5 and `logReadMs` 0.8 (priors before an instance's reads are
seen), `hitCostMs` 1, `shapeCostMs` 0.3, `maxLogs` 10,000, `sweepMs` 60,000.
The 6 h horizon is what a single five-minute worker needs on a large queue:
its 72 polls repay the completions feed's init (≈ 20 × f) whenever f exceeds
about 1 ms; with a 1 h horizon (12 polls) it would never.

Checked:

- **Logs long-poll queues with rare writes and large histories.** In every
  queue-worker cell the cost trigger logged all four instances (2 queues × 2
  feeds), at every history and write rate. One worker per queue polling every
  5 minutes (`trigger-K1-p300` rows): all four logged at 100 and at 50,000
  items, then 0 checkouts per request.
- **Leaves rarely read instances alone.** One worker polling once an hour
  (`trigger-K1-p3600` rows, 150 s settle = 6 h compressed): nothing logged, at
  100 or at 50,000 items; the 50,000-item completions feed costs 56 ms per
  read, and 6 reads per horizon do not repay a 2.2 s init.
- **Its init estimate.** For the completions feed, 20 × f̂ was within 5% of the
  measured init at 50,000 (2,660 vs 2,654 ms). For the open feed it
  underestimates 3–4× at 50,000 (55 vs 188 ms), because that feed's empty read
  is bounded and its backfill is not, so the trigger logs the open feed
  somewhat early. Once initialized, the measured cost replaces the estimate.

Counts are per process. With several replicator processes each decides on
its own share of the reads; the logs and the cache's invalidation are shared
through the database. *(No longer applies: one process per database.)*

### Tests

- Unit (`test/feeds/feedLogDemandSpec.ts`, `npm test`): decay; pricing reads
  on each path; initialization and eviction derived from the formula; shape
  cost; page inference; a queue polled every five minutes by K workers, with
  the expectation computed from the decayed sum; an hourly reader left alone;
  the watermark cache's answers, invalidation, a racing read refused, the
  listener's epochs and pruning.
- Integration (`integration-test/jinaga-test/feed-log.test.js`, 17 tests, 5
  consecutive passes against PG 16), three new:
  1. *logs a queue that one worker polls, where it finds nothing, under the
     default trigger*: an HTTP server with `feedLog: { enabled: true }`, a
     3,000-item all-completed queue, one worker polling both feeds 40 times.
     **At 4a6cda5 it fails** (`readyInstances` 0: the read-rate window needs
     100 reads in 10 s); now it passes.
  2. *answers a caught-up worker's empty read with no database connection*:
     10 polls of both feeds from caught-up log bookmarks, counting
     `pool.connect`. **At 4a6cda5 it fails with 20 checkouts** (one per read);
     now 0.
  3. *never skips a tuple that another process appends behind a cached
     watermark* (removed with the cross-process code; one process per
     database): a reader with a warm cache and a writer on another pool; each
     of 5 items is found from the reader's bookmark, every empty answer leaves
     the bookmark unchanged, and the log ends equal to the fallback. At
     4a6cda5 it fails only on reading `stats().watermarkCache`, which does not
     exist there; with nothing cached, there is nothing to go stale, so this
     one guards the new mechanism rather than reproducing an old failure.
- The earlier long-poll test (two blog workers on streams, 20 writes) is
  replaced by the first: under the observed-cost trigger a 20-write run on a
  small positive feed does not repay its init, which is the intended verdict.

### Blog workers on streams (partial)

`worker.ts` on the blog model, before the scope moved to queues: 11 runs, one
rep, K ∈ {1, 2}, landing writes 1/min to 1/s per instance, `sitePosts`. Per
landing write the fallback and a forced log cost the same Postgres CPU within
noise (7–13 ms, mostly the save), and the log held pool connections 1.5–2.0 ms
per write against 3.4–5.5 ms. Each wake costs two store reads (the page, then
the empty page that ends the stream's cycle); the second is avoidable when the
page is short and no wake arrived during the cycle (not changed). Without a
keystore, the server merges nothing in flight; with one, K = 2 merged 39–50%.
The rest of that campaign was stopped in favour of the queue measurements.

### The reduced matrix, against 4a6cda5

> **Stale (before #385).** Remeasured; the write regression below is explained there (the writers' event loop, not NOTIFY). See [After #385](#after-385-2026-12-22).

`results/cost-trigger/matrix.sh` (and `cmp.py`): R closed-loop readers × W
writers at 100 reads per write, the blog seed, 40 s after 10 s warm-up, pool
20, 2 reps interleaved. The fallback and the read-rate window (30 / 60 s / 8)
were rerun at 4a6cda5 in the same session; "cost" is this checkout's default
trigger, with the watermark cache.

| R | W | mechanism | reads/s | read p50 ms | write p50 ms | writes/s | reads per write | PG CPU ms / read | generator CPU % | logs ready |
|---|---|---|---|---|---|---|---|---|---|---|
| 10 | 1 | fallback | 1,833 | 4.48 | 10 | 18.4 | 100 | 1.367 | 65 | – |
| 10 | 1 | window | 5,236 | 1.21 | 25 | 26.9 | 195 | 0.380 | 97 | 13 |
| 10 | 1 | cost | 8,844 | 0.33 | 20 | 32.3 | 274 | 0.133 | 113 | 13 |
| 10 | 16 | fallback | 1,625 | 5.04 | 14 | 16.2 | 100 | 1.510 | 66 | – |
| 10 | 16 | window | 4,198 | 1.79 | 326 | 42.1 | 100 | 0.487 | 94 | 13 |
| 10 | 16 | cost | 9,222 | 0.32 | 311 | 51.0 | 181 | 0.160 | 114 | 13 |
| 100 | 1 | fallback | 2,454 | 39.7 | 34 | 18.5 | 133 | 0.996 | 61 | – |
| 100 | 1 | window | 6,009 | 13.2 | 113 | 8.7 | 694 | 0.250 | 89 | 66 |
| 100 | 1 | cost | 11,106 | 4.22 | 86 | 11.4 | 971 | 0.081 | 107 | 66 |
| 100 | 16 | fallback | 2,692 | 36.2 | 137 | 26.9 | 100 | 1.018 | 65 | – |
| 100 | 16 | window | 6,947 | 13.8 | 389 | 40.6 | 171 | 0.296 | 96 | 66 |
| 100 | 16 | cost | 14,340 | 2.95 | 526 | 30.3 | 473 | 0.093 | 117 | 66 |
| 500 | 1 | fallback | 5,058 | 99.6 | 71 | 11.8 | 428 | 0.480 | 61 | – |
| 500 | 1 | window | 12,041 | 38.1 | 145 | 6.7 | 1,790 | 0.108 | 101 | 114 |
| 500 | 1 | cost | 18,318 | 14.0 | 225 | 4.4 | 4,126 | 0.048 | 119 | 114 |
| 500 | 16 | fallback | 4,684 | 107 | 454 | 35.1 | 134 | 0.537 | 63 | – |
| 500 | 16 | window | 13,191 | 37.3 | 486 | 32.7 | 404 | 0.142 | 110 | 114 |
| 500 | 16 | cost | 32,145 | 4.85 | 630 | 25.0 | 1,288 | 0.037 | 117 | 114 |

Ranges over the two reps are in `cmp.py`'s output; reads per second varied
by up to 10% between reps, write p50 by up to 15%.

- Both triggers logged the same instances in every cell (13, 66, 114): at
  these read rates the cost trigger reaches the same verdict.
- With the cache, readers that page until an empty page get the empty page
  without a connection, so the closed-loop readers spin faster: reads per
  second rise 1.5–2.4× over the window at 4a6cda5, read p50 falls 2.7–7.7×, and
  Postgres CPU per read falls 2.2–3.9×.
- **Writes got slower where readers are many**: write p50 rose from 389 to
  526 ms (R 100, W 16), 145 to 225 (R 500, W 1) and 486 to 630 (R 500, W 16),
  and writes per second fell 24–34% in those cells; at R 10 and at R 100 W 1
  they improved. The load generator, which runs readers and writers on one
  event loop, was at 107–120% of a core in every cost cell, against 89–110%
  for the window, so writes waited behind readers that no longer wait on
  Postgres. The ratio held at 100:1 in none of the cost cells. Not isolated
  from the cost of `NOTIFY`, whose commit-time lock serializes notifying
  transactions; the queue runs at 1 write per minute show no write-side
  change, but they have one writer.

### Revised rule

- **Log any feed instance whose fallback reads, empty ones included, cost
  more connection time over six hours than its init**, which the trigger
  estimates as 20 fallback reads before it has measured one. For a worker
  that polls every five minutes this is every instance whose empty read costs
  more than about 1.1 ms of connection time (72 polls × (f − 0.8) > 20 f);
  in the runs, both feeds of every queue measured, from 100 items of
  history up. An instance read once an hour
  is left alone at any history size measured.
- **Keep it while it saves anything** (net ≥ 0), up to `maxLogs`; an idle log
  costs only storage (about 0.5 KB per tuple).
- **Landing writes** cost about 1 ms of connection time each in a log; at the
  write rates of a queue (an item and its completion per unit of work) they
  do not change the verdict.
- **Connections.** On the fallback, a caught-up worker's poll of a queue costs
  4 checkouts (2 per feed) and, at 50,000 items of history, 110 ms of
  connection time; with a log, 2 checkouts and 1–2 ms; with a log and the
  watermark cache, none while no write has landed since its last read.
- **Deployment.** One process per database. Every connection the server
  uses is in its pool: the listening connection outside the pool, and its
  heartbeat, are removed (see [One process per
  database](#one-process-per-database-2026-12-22)). Demand is counted in the
  process.

### Not done

- The completions feed's empty read is not bounded by the bookmark on the
  fallback (above); a plan that starts from the edges above the mark would
  fix it for every reader, logged or not.
- The follow-up empty read a stream makes after each delivered page is still
  made.
- The blog worker campaign on streams was not finished (11 of 128 runs).
- Write latency under the cache with many closed-loop readers is not
  separated from the load generator's saturation or from `NOTIFY`.

## Correctness audit (2026-12-22)

An adversarial pass over the feed log and its watermark cache, after merging
`main` (jinaga-server#385, the set-wise predecessor lookup). Each candidate is
a bug (with its test and the commit that fixes it), not a bug (with the
argument), or a guard no test covered. Tests are in
`integration-test/jinaga-test/feed-log.test.js` unless named otherwise; the
cache's guards are unit-tested in `test/feeds/watermarkCacheSpec.ts`.

**The write numbers above are stale.** Every write-cost and matrix baseline in
this file was measured with the save statement that joined references to
`inserted_fact UNION ALL fact` and so scanned `fact` under the save lock.
#385 replaced it with an index probe. Correctness came first; they are
remeasured in [After #385](#after-385-2026-12-22).

### Bugs found and fixed

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); the first, second and fourth rows fixed the cross-process notifications, which are removed with the code they fixed. Their tests are removed too. The sweep's unhandled rejection (third row) and its test stand.

| Bug | Test (fails before, passes after) | Commit |
|---|---|---|
| A `NOTIFY` payload of 8000 bytes or more fails its transaction. An append landing in more than about 1500 logged instances rolled back; the eviction replacing it sent the same list and failed, as did its retry, so the logs stayed ready without the tuple and their readers never received it. `evictAll` (after a purge) failed the same way. Now a list past 7000 bytes is sent as `*`, and a listener drops its whole cache. | "appends a fact that lands in more instances than one notification can name" (before: the log read lacked the deletion the fallback returned); "evicts more logs at once than one notification can name" (before: `payload string too long`; also checks another process's cache lets go on `*`) | 528517e |
| A listening connection dropped silently (a NAT or load balancer idling it out) stays open at both ends. The cache kept answering a caught-up reader empty, and nothing else releases an entry, so a reader of a log another process appends to was stuck for good. Now a heartbeat every `heartbeatMs` (1 s) confirms delivery; the cache answers only within `maxSilenceMs` (5 s) of a confirmation, and an unanswered heartbeat drops the connection. | "stops answering from the watermark cache when its listener goes silent without closing" (a TCP proxy black-holes the listener; before: the item was never read) | 936446a |
| A sweep started by a read runs its evictions unawaited; one that failed was an unhandled rejection, which ends a Node process. | "survives an eviction that fails during a sweep" (before: jest reports the unhandled rejection) | 3d4cc32 |
| The migration that builds `ux_feed_log_tuple_position` evicts logs without notifying, so a running process could keep a cached watermark for a log that will never be appended again. It now notifies `*`. | None automated (it needs the unique index dropped on the shared schema); checked by hand: a listener on a fresh database receives `*` when `setup.sql` runs the block. | d61918a |

### Candidates

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); candidates 1, 5 and 8, and the multi-process parts of 9 and 10, are about the listener and notifications, which are removed.

1. **Listener reconnect.** Not a bug for a connection that closes: `fail`
   runs on `error` or `end`, calls `deaf()` (every entry dropped, no offer
   accepted), and `listening()` runs only once `LISTEN` has returned, which
   also bumps the epoch so a read begun before cannot refill. Notifications
   committed after `LISTEN` returns are delivered; a read begun after it sees
   in its snapshot whatever committed before. Covered by "reads from the
   database while its listener is down, and caches again once it listens"
   (kills removing `deaf()`). A connection that dies *without* closing was a
   bug (above).
2. **Eviction then re-initialization.** Not a bug. Nothing deletes a
   `feed_log_instance` row (only the eviction `UPDATE`s; the migration
   too), and re-initialization is `generation + 1` from `evicted` only, so a
   key's generations never repeat. An entry answers only a bookmark of its
   own generation. Covered by "carries a reader across eviction and
   re-initialization" (kills dropping the increment or the restart from 0)
   and the cache unit tests. Truncating the log tables by hand would restart
   generations at 1 and could make an old bookmark skip; that is an operator
   hazard, not a code path.
3. **Removal behind a reader's bookmark.** Not a bug. Contract (both
   paths): a page returns the tuples that match now and lie past the
   bookmark, and never retracts. A reader past a removed tuple keeps it; it
   learns of the removal from the excluding fact, which another feed of the
   same specification (`buildFeeds`' feed of the negating fact) delivers.
   The fallback's `NOT EXISTS` behaves the same: it hides the tuple only from
   readers not yet past it. A removal changes no watermark, so it needs no
   invalidation (documentation corrected). New test: "keeps a tuple removed
   when its removal commits between the inverse that found it and its
   append" exercises the tombstone path (kills letting the append un-remove
   it).
4. **Token race; out-of-order refills.** Not a bug: an offer is refused if
   its instance was invalidated after its token, and a same-generation offer
   never lowers an entry. Unit tests cover both, plus the epoch, `prune`'s
   floor and the generation check.
5. **Notify on every change.** Append (when `W` moves; nothing visible
   changes otherwise), and every eviction, which all go through
   `evictLocked`: forced, swept, over `maxLogs`, a failed or refused
   initialization, a failed `afterSave`, the legacy switch guard, and
   `evictAll` from purge and `purgeDescendants`. Removal: not needed (above).
   Marking ready and re-initializing send none, and need none: re-initializing
   starts only from `evicted`, every way into which notifies (now the
   migration too); an entry is only taken from a page whose row is `ready`;
   and a first initialization of a key has no prior row, so no process holds
   an entry for it. Covered: removing the append's notify fails "never skips a
   tuple that another process appends behind a cached watermark"; removing
   the eviction's fails "never skips a tuple after another process evicts a
   log behind a cached watermark" (new).
6. **Fact-id bookmark conversion under concurrent appends.** Not a bug.
   Fallback ids follow commit order, so any tuple a fallback page did not
   see carries a fact newer than its bookmark `b`. The watermark and the
   first position past `b` are read in one statement; every tuple past `b`
   sits at or after that position or is appended above that watermark, and
   the page that follows reads from there with its own watermark. So the
   `REPEATABLE READ` around the two statements is not needed for safety, which
   is why removing it fails nothing.
7. **Cost trigger.** Not a bug: init and eviction change only which path
   serves. A read racing an eviction is served a consistent page from its
   snapshot; its next read falls back from `""` (re-delivery, no skip) or
   restarts a new generation from 0. The same holds for an open stream and a
   `maxLogs` eviction. One availability bug (the sweep's unhandled
   rejection, above).
8. **"never skips a tuple that another process appends behind a cached
   watermark".** It exercises the race: with the append's `pg_notify`
   removed it fails (the item is never read); at 4a6cda5 it failed only for
   want of the cache's stats.
9. **The five suites.** All five pass at the branch base (557391f) and at
   head, run as `integration-test/run.sh` sets them up: on a fresh database
   with `setup.sql`, `grant.sql` and the `alt` schema, and with the files it
   copies into `jinaga-server/` (`setup.sql`, `repair-edge-order.sql`,
   `test/content`). Run outside docker they fail for the environment: their
   host is hard-coded `db`; content-service needs the copied vectors;
   postgres-duplicates, read-endpoint and time-projection save fixed hashes
   and fail on a database earlier runs left behind; feed-bookmark-prune
   alters `ck_edge_successor_after_predecessor` and fails (or waited on a
   lock, once) on a database a previous run left without it. None is caused
   or masked by the branch.
10. **#385 and the log.** Not a bug. The save statement resolves a stored
    predecessor in its own snapshot, after the save lock, so it sees a
    predecessor another save committed while it waited; the log's inverses
    run after the commit on the same connection and read the same edges and
    ancestors. A reference that resolves to nothing inserts no edge, which
    hides the tuple from the inverses and from the fallback alike. New test:
    "agrees with the fallback when a save's predecessors commit in another
    process while it waits for the save lock" (with the lookup disabled, the
    fallback itself loses the tuple and the test fails).

### Guards no test covers

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); the guards about the listener, its notification and its heartbeat are removed with them. The local invalidation after an eviction is now the only one, and "never skips a tuple after a log behind a cached watermark is evicted and rebuilt" reads the cache after an eviction.

- (Removed with the upgrade path.) The legacy switch guard (`next_position ≠ W + 1` evicts): removing it
  fails nothing, because `ux_feed_log_tuple_position` then rejects the
  append, and the failure evicts the instance.
- The page's `position <= watermark` bound: no committed state of the
  merged protocol has a row above `W`; only a stranded #158 reservation can.
- The check that an append inserted every fresh tuple: the instance lock
  rules out the case.
- The local invalidation after an eviction: the listener's copy of the
  notification masks it, and so does `status = "none"` for this process's
  own evictions; without it, a reader is delayed by at most the delivery of
  the notification, bounded by `maxSilenceMs`.
- The heartbeat's confirmation: without it the cache stops answering after
  `maxSilenceMs`, which costs reads, not tuples.
- The `REPEATABLE READ` of the conversion (candidate 6), the `LISTEN`
  acknowledgement before `listening()`, and the token taken before the
  read's statement: each guards a race no test drives deterministically.

## After #385 (2026-12-22)

jinaga-server#385 (merged into this branch at 2133418) replaced the save
statement's join of every predecessor and ancestor reference to
`inserted_fact UNION ALL fact` with a set-wise join to the batch and an index
probe of `fact` for the rest. The old join hash-joined the references to the
whole of `fact` whenever a fact had two or more references, so a save of a
comment or a title scanned `fact` twice under the save lock. Every write
number above was measured with it. This section remeasures, at 3b71ad3.

Raw rows and analyzer output: `results/after-385/`. `campaign.sh` there is
the whole sequence (one run at a time), `ana.py matrix|matrix1|split` prints
the matrix tables (`ana-*.md`), `analyze-writecost.py
results/after-385/writecost-head` (and `-pre385`) the write-cost tables,
`ana-queue.py results/after-385/queue-worker/runs.csv` the queue tables.
Since 2026-12-22 `campaign.sh`, `matrix.sh` and `split.sh` there run one
harness process only, and `heartbeat.sh` is deleted; the two-process rows
(`matrix/`, split's *apart*) and `heartbeat/` are as measured (see
[Load scripts after the removals](#load-scripts-after-the-removals-2026-12-22)).

**Baseline.** "pre-#385" is this checkout with #385's change to
`src/postgres/postgres-store.ts` reversed, in a separate worktree that is not
committed (`pre385.patch`: `git apply` it to 3b71ad3 to rebuild it). It
isolates #385 from the correctness fixes that came after it,
and was run interleaved with this checkout, cell by cell, in the same
session.

**Harness changes** (no change to `src/`). `run.ts` gained `--cache 0|1`
(the watermark cache, `setWatermarkCache`); counts every pool checkout with
its hold time, split into a writer's and everything else, and the mean and
peak connections held; `--sample-waits-ms`, which samples
`pg_stat_activity` of the load database every 100 ms by statement kind and
wait event (`--sample-idle-in-txn` adds backends idle in a transaction, i.e.
waiting for their client); the CPU of the listening backends from `/proc`;
`pg_stat_statements` sums for the save lock, the save statement, the
append and `COMMIT`; and `--ungated` (writers back to back, for the split
below). `heartbeat.ts` is new.

### Two processes, and what saturates

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); these runs used two processes on one database, no longer a supported deployment. The per-read and per-write figures are kept as measured; the cross-process costs in them (each process's listener, a `NOTIFY` per append) are removed from the code.

The matrix ran as two harness processes sharing the database (half the
readers, half the writers and a pool of 10 each; at W = 1 the single writer
is in process 1, which releases a write per 50 of its own reads), so the
100:1 ratio is kept overall. It did not take the generator off the critical
path for the log with the cache, and nothing can in a closed loop: a reader
whose empty page is answered from the cache costs Postgres nothing, so a
reader with no think time spins as fast as its event loop allows. Each
process ran at 85–105% of a core with the cache, 64–86% with the log
without it, and 37–46% on the fallback. So the generator's CPU is reported
per cell, and the cause of the write regression is separated by a direct
experiment (the split, below) rather than by unsaturating the generator.
The two-process figures coalesce fewer reads (in-flight coalescing is per
process), so they are compared with each other; the one-process rerun is
compared with the tables above.

### The reduced matrix (two processes)

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); measured with two processes on one database, as above; the log in these rows still notified on every append and its listener still heartbeated, which the code no longer does.

R closed-loop readers × W writers, 100 reads per write released, 40 s after
10 s warm-up, pool 10 per process, 2 reps interleaved. Medians, with the
range of the reps where it exceeds 2%. `log` is the default cost trigger;
`+cache` / `−cache` the watermark cache on or off (off, the log still
NOTIFYs on every append and its listener still heartbeats). "PG CPU per
read" is the whole cluster's CPU over both processes' reads, writes
included.

| cell | mechanism | reads/s | read p50 / p99 ms | writes/s | write p50 / p99 ms | reads per write | PG CPU ms / read | logs ready |
|---|---|---|---|---|---|---|---|---|
| R=10 W=1 | fallback | 1,790 | 4.20 / 23.8 | 16.8 | 8.4 / 23 | 106 | 1.51 | – |
| R=10 W=1 | fallback, pre-#385 | 1,698 | 4.41 / 25.7 | 16.0 | 10.3 / 115 | 106 | 1.64 | – |
| R=10 W=1 | log + cache | 13,912 [13,271–14,552] | 0.069 / 4.7 | 53.5 | 17.8 / 42 | 260 | 0.085 | 8 |
| R=10 W=1 | log + cache, pre-#385 | 13,607 | 0.065 / 5.1 | 31.4 | 23.5 / 92 | 434 | 0.100 | 8 |
| R=10 W=1 | log − cache | 5,684 | 1.09 / 6.1 | 45.9 | 20.7 / 49 | 124 | 0.337 | 8 |
| R=10 W=16 | fallback | 1,680 | 4.53 / 25.3 | 16.8 | 8.8 / 24 | 100 | 1.60 | – |
| R=10 W=16 | fallback, pre-#385 | 1,725 | 4.40 / 24.3 | 17.2 | 10.5 / 123 | 100 | 1.61 | – |
| R=10 W=16 | log + cache | 10,829 | 0.093 / 5.8 | 108 | 22.1 / 67 | 100 | 0.121 | 8 |
| R=10 W=16 | log + cache, pre-#385 | 12,688 | 0.054 / 6.5 | 60.8 | 260 / 491 | 209 | 0.126 | 8 |
| R=10 W=16 | log − cache | 5,776 | 1.07 / 5.9 | 57.7 | 20.0 / 48 | 100 | 0.331 | 8 |
| R=100 W=1 | fallback | 2,666 [2,543–2,790] | 36.0 / 71 | 25.6 | 28.2 / 57 | 104 | 1.06 | – |
| R=100 W=1 | fallback, pre-#385 | 2,414 [2,294–2,534] | 39.7 / 79 | 18.9 | 33.4 / 163 | 127 | 1.22 | – |
| R=100 W=1 | log + cache | 15,169 | 2.90 / 10.7 | 17.9 | 54.0 / 114 | 846 | 0.073 | 44 |
| R=100 W=1 | log + cache, pre-#385 | 13,874 [13,024–14,725] | 3.18 / 11.6 | 13.5 | 72.0 / 150 | 1,028 | 0.088 | 44 |
| R=100 W=1 | log − cache | 8,222 | 10.0 / 23.9 | 19.0 | 51.6 / 99 | 434 | 0.225 | 44 |
| R=100 W=16 | fallback | 2,566 | 37.3 / 74.5 | 25.6 | 28.2 / 57 | 100 | 1.07 | – |
| R=100 W=16 | fallback, pre-#385 | 2,418 [2,249–2,586] | 39.8 / 80 | 24.2 | 83.4 / 299 | 100 | 1.20 | – |
| R=100 W=16 | log + cache | 17,562 [17,063–18,061] | 1.74 / 25.8 | 95.2 | 171 / 237 | 184 | 0.071 | 44 |
| R=100 W=16 | log + cache, pre-#385 | 21,124 | 1.27 / 26.7 | 38.0 | 419 / 692 | 555 | 0.071 | 44 |
| R=100 W=16 | log − cache | 7,908 | 10.8 / 24.5 | 79.1 | 58.6 / 113 | 100 | 0.241 | 44 |
| R=500 W=1 | fallback | 4,897 [4,636–5,158] | 101 / 158 | 16.0 | 61.8 / 102 | 307 | 0.554 | – |
| R=500 W=1 | fallback, pre-#385 | 4,812 | 103 / 161 | 11.1 | 71.5 / 191 | 434 | 0.592 | – |
| R=500 W=1 | log + cache | 26,718 | 8.77 / 30.8 | 7.8 | 130 / 202 | 3,425 | 0.040 | 100 |
| R=500 W=1 | log + cache, pre-#385 | 27,323 | 8.53 / 29.7 | 6.8 | 142 / 232 | 4,026 | 0.042 | 100 |
| R=500 W=1 | log − cache | 14,235 [12,964–15,506] | 33.4 / 55.6 | 13.7 | 73.5 / 122 | 1,039 | 0.121 | 100 |
| R=500 W=16 | fallback | 5,340 | 92.9 / 143 | 53.4 | 56.2 / 95 | 100 | 0.501 | – |
| R=500 W=16 | fallback, pre-#385 | 3,965 [3,703–4,228] | 126 / 181 | 37.0 | 440 / 780 | 108 | 0.655 | – |
| R=500 W=16 | log + cache | 41,638 | 3.45 / 68.5 | 68.6 | 235 / 319 | 607 | 0.026 | 100 |
| R=500 W=16 | log + cache, pre-#385 | 44,573 | 2.91 / 88.1 | 28.7 | 556 / 832 | 1,551 | 0.031 | 100 |
| R=500 W=16 | log − cache | 12,766 | 38.3 / 63.7 | 125 | 128 / 185 | 102 | 0.142 | 100 |

Connections per request (sum of both processes' pools; "read" is every
checkout not made by a writer's save, so it includes inits):

| cell | mechanism | read checkouts / read | read hold ms / read | write hold ms / save | pool wait ms / save | lock wait ms / save | gen CPU % (p1/p2) |
|---|---|---|---|---|---|---|---|
| R=10 W=16 | fallback | 2.00 | 5.72 | 9.5 | 0.01 | 0.15 | 40/39 |
| R=10 W=16 | log + cache | 0.169 | 0.384 | 23.6 | 0.02 | 3.2 | 94/93 |
| R=10 W=16 | log − cache | 1.00 | 1.31 | 20.8 | 0.01 | 0.59 | 68/69 |
| R=100 W=16 | fallback | 1.38 | 7.63 | 15.4 | 13.5 | 0.55 | 39/39 |
| R=100 W=16 | fallback, pre-#385 | 1.37 | 7.52 | 77.7 | 14.6 | 41.1 | 38/38 |
| R=100 W=16 | log + cache | 0.097 | 0.298 | 155 | 12.9 | 116 | 93/95 |
| R=100 W=16 | log − cache | 0.681 | 2.02 | 50.8 | 8.3 | 8.7 | 71/71 |
| R=500 W=1 | fallback | 0.764 | 4.04 | 15.1 | 47.5 | 0.01 | 42/41 |
| R=500 W=1 | log + cache | 0.077 | 0.710 | 116 | 11.8 | 0.01 | 104/83 |
| R=500 W=1 | log − cache | 0.365 | 1.37 | 46.8 | 26.4 | 0.01 | 86/64 |
| R=500 W=16 | fallback | 0.742 | 3.59 | 15.0 | 41.7 | 1.2 | 46/45 |
| R=500 W=16 | fallback, pre-#385 | 0.739 | 1.51 | 381 | 54.3 | 352 | 41/40 |
| R=500 W=16 | log + cache | 0.042 | 0.178 | 183 | 49.7 | 123 | 98/98 |
| R=500 W=16 | log − cache | 0.350 | 0.658 | 92.6 | 35.3 | 65.4 | 73/73 |

Every cell is in `ana-matrix.md`, with Postgres CPU per second, the save
statement's own time per save (`pg_stat_statements`), and the wait profile.

**One process**, as in the tables above (`matrix1/`, `ana-matrix1.md`), same
cells, the fallback and the log with and without the cache; the generator
ran at 69–72% of a core on the fallback, 96–111% without the cache and
108–122% with it:

| cell | fallback reads/s, write p50 ms, writes/s | log + cache | log − cache | before #385 (4a6cda5 fallback / 1124cbc cost + cache, the table above) |
|---|---|---|---|---|
| R=10 W=1 | 1,981, 8.0, 19.8 | 9,418, 13.2, 72.7 | 6,068, 16.2, 59.0 | 1,833, 10, 18.4 / 8,844, 20, 32.3 |
| R=10 W=16 | 2,033, 7.8, 20.3 | 8,780, 14.0, 87.8 | 5,844, 18.1, 58.4 | 1,625, 14, 16.2 / 9,222, 311, 51.0 |
| R=100 W=1 | 3,313, 24.5, 33.1 | 12,396, 60.8, 16.1 | 7,538, 74.7, 13.3 | 2,454, 34, 18.5 / 11,106, 86, 11.4 |
| R=100 W=16 | 3,346, 24.2, 33.5 | 13,667, 230, 69.1 | 8,282, 97.0, 82.8 | 2,692, 137, 26.9 / 14,340, 526, 30.3 |
| R=500 W=1 | 6,001, 52.3, 18.9 | 18,877, 211, 4.95 | 11,934, 132, 7.79 | 5,058, 71, 11.8 / 18,318, 225, 4.4 |
| R=500 W=16 | 6,071, 52.6, 60.7 | 29,780, 304, 52.4 | 14,346, 153, 103 | 4,684, 454, 35.1 / 32,145, 630, 25.0 |

### What #385 changed

- **Writes on the fallback.** The save statement's own time
  (`pg_stat_statements`, under load) fell from 12–31 ms to 0.40–0.57 ms per
  save, 25–55×. With 16 writers the save lock queued behind it: lock wait
  per save 41 → 0.55 ms (R = 100) and 352 → 1.2 ms (R = 500), write p50
  83 → 28 ms and 440 → 56 ms, writes per second +6% and +44%. With one
  writer, write p99 fell from 115–191 ms to 23–102 ms. In the one-process
  cells, fallback write p50 is now 8–53 ms where it was 10–454 ms.
- **Reads on the fallback.** Reads per second rose at R ≥ 100 (two
  processes: +6% and +10% at R = 100, +2% and +35% at R = 500; one process,
  against 4a6cda5 in the table above: +19–35%), and Postgres CPU per
  read fell 6–24%, because the writes no longer burn a core and no longer
  hold pooled connections while queued for the lock (writer hold per save
  78–381 → 15 ms). At R = 10, unchanged within the spread.
- **Writes with the log.** The log's own write cost did not change (next
  section), but its writes were queued behind the same slow save: with 16
  writers, log + cache write p50 260 → 22 ms (R = 10), 419 → 171 ms
  (R = 100), 556 → 235 ms (R = 500), writes per second 1.8–2.5×.
- **Reads with the log.** Unchanged in Postgres CPU per read; reads per
  second within ±15%, lower where the faster writes take more of the
  generator's loop (−15% at R = 10 W = 16, −17% at R = 100 W = 16; −7% to
  +9% elsewhere).
- **NOTIFY is not in the way.** In every cell, the mean number of backends
  waiting on the database-wide lock a notifying commit takes
  (`Lock:object`) was at most 0.007 (sampled every 100 ms); `COMMIT` took 0.002–0.004 ms per save
  in `pg_stat_statements` on the log, against 0.03–0.12 on the fallback
  (whose readers' transactions also commit).

### The write regression: the writer's event loop

The regression the previous section left open (write p50 up and writes per
second down at R = 100 W = 16, R = 500 W = 1 and R = 500 W = 16 with the cost
trigger and the cache, against the window trigger) is still there after
#385, and it is the cache's, not the log's or `NOTIFY`'s. In the two-process
matrix, log + cache against log − cache: write p50 171 vs 59 ms (R = 100
W = 16), 130 vs 74 (R = 500 W = 1), 235 vs 128 (R = 500 W = 16). One
process: 230 vs 97, 211 vs 132, 304 vs 153. Both NOTIFY on every append and
heartbeat; only the cache differs.

The split separates the database from the writer's process (`split.sh`,
`ana-split.md`): 16 writers saving back to back in process 1 (with 16 light
readers that poll every 100 ms, to pick write targets), and 500
closed-loop readers either nowhere (*alone*), in a second process (*apart*)
or in process 1 (*beside*). 30 s after 10 s warm-up, 2 reps.

| setup | mechanism | writes/s | write p50 ms | reads/s | writer process CPU % | lock held by a backend idle in its transaction (share of samples holding it) |
|---|---|---|---|---|---|---|
| alone | fallback | 321 | 47.6 | 425 | 51 | 40% |
| alone | log + cache | 436 [410–463] | 35.4 | 503 | 71 | 31% |
| alone | log − cache | 458 [417–500] | 34.1 | 503 | 70 | 29% |
| apart | fallback | 160 [153–168] | 98.3 | 5,902 | 30 (readers' 55) | 49% |
| apart | log + cache | 226 [223–230] | 68.8 | 18,069 | 49 (readers' 98) | 47% |
| apart | log − cache | 209 [196–223] | 75.1 | 14,883 | 46 (readers' 85) | 50% |
| beside | fallback | 172 [165–180] | 92.0 | 6,886 | 78 | 53% |
| beside | log + cache | **53.8** | **297** | 30,793 | **123** | **98%** |
| beside | log − cache | 112 [109–116] | 141 | 15,637 | 120 | 66% |

- **Apart, the cache costs writes nothing**: 226 writes/s at p50 69 ms with
  it, 209 at 75 ms without; the readers' process is at 98% of a core with
  the cache, so the database sees the cache's full effect, NOTIFY and
  heartbeat included. Writes fall from alone to apart on every mechanism
  because the container's 4 vCPU are shared by Postgres and both processes.
- **Beside, the writes collapse with the cache** to a quarter of apart, and
  the save lock is held 97–99% of the time by a backend *idle in its
  transaction*: it has run the lock or the insert and waits for the writer's
  next statement, which waits for the event loop the spinning readers hold.
  On average 8.8 of the other writers wait on the lock (`Lock:advisory`). A save
  holds the lock across two client round trips (lock → insert → `COMMIT`),
  so every turn of a saturated loop is spent with the lock held.
- So the cause is **the writers' own event loop**, saturated by readers
  that the cache made free in Postgres: neither `NOTIFY` (no `Lock:object`
  waits; apart unchanged) nor the heartbeat (below). Nor is it #385's: it
  was observed before #385 (1124cbc, the table above) and persists after
  it; #385 only shortened the save the lock protects. In a server the same happens
  when one process both answers cached reads at a high rate and saves:
  closed-loop readers with no think time are the extreme case; real
  readers that poll or wait on a stream are not. Sending the lock, the
  insert and `COMMIT` in one round trip would keep the lock inside
  Postgres whatever the loop does (not done here; measurement only).

### Write cost per shape after #385 (no readers)

`writecost.ts`, W ∈ {1, 16}, 10 s per fact type, 2 reps; this checkout:
fallback, log with no instance, each shape alone and all three at k ∈ {1,
all}; pre-#385: fallback, no instance, all three at k ∈ {1, all}.
Postgres CPU per save from `/proc`, means ± half range:

| fact type | W | fallback saves/s, pre-#385 → after | Postgres CPU ms / save | save p50 ms |
|---|---|---|---|---|
| post | 1 | 403 → 367 | 1.42 → 1.55 | 2.3 → 2.5 |
| deletion | 1 | 410 → 339 | 1.48 → 1.65 | 2.4 → 2.7 |
| comment | 1 | **22 → 297** | **43.7 → 1.96** | **45.7 → 3.2** |
| title | 1 | **23 → 302** | **41.2 → 1.92** | **43.4 → 3.1** |
| post | 16 | 432 → 402 | 2.03 → 2.19 | 37.0 → 39.4 |
| comment | 16 | **18 → 358** | **56.1 → 2.48** | **881 → 44.5** |
| title | 16 | **25 → 343** | **38.9 → 2.55** | **644 → 45.9** |

Facts with one predecessor (a post, a deletion) never took the scan and are
unchanged within the spread (the 8–17% differences are the order of the two
runs' noise; post saves/s varied ±46 between reps before). A comment or a
title, two references, is 20× cheaper in CPU and 13× faster.

The log's overhead, Δ Postgres CPU per relevant save against the fallback
(W = 1):

| shape | relevant save | c_S (k = 1) | per hit (k = all − k = 1) | before #385 (fix 3, above): c_S / per hit |
|---|---|---|---|---|
| posts of a site | post | 0.38 ±0.01 | 0.75 | 0.17 / 0.65 |
| live posts | post | 0.22 ±0.04 | 0.53 | 0.21 / 0.69 |
| live posts | deletion | 0.20 ±0.27 | 0.99 | 0.32 / 1.21 |
| comments of a post | comment | −0.05 ±0.12 (/proc) | 1.02 (/proc) | 0.32 (model) / 0.9–1.1 (model) |
| all three | post (2 appends) | 0.35 ±0.25 | 0.90 | – / 1.0 (0.50 per append) |
| all three | deletion | 0.52 ±0.14 | 1.15 | – |
| all three | comment | 0.17 ±0.19 | 0.80 | – |

At pre-#385, in this session: all three at k = 1 / k = all, post 0.32 /
1.15, deletion 0.25 / 1.98; comment unreadable (±1.7 ms against a 44 ms
save). So **#385 did not change what the log adds to a save**: c_S
0.2–0.4 ms and 0.5–1.0 ms per hit, as before within the spread. What changed
is what it is added to: for a comment, the log's 1 ms per hit was 2% of the
save and is now half of it. Comments are now measured from `/proc` directly
instead of the per-statement model. With 16 writers, the save lock is still
the queue: 402 posts/s on the fallback, `ana-writecost-head.md` has the
rest.

### Queue workers

`run-queue.sh` at this checkout (`queue-worker/`, `ana-queue.md`), same
protocol as [Workers polling queues](#workers-polling-queues-queue-workerts):
two queues, 5 workers each polling both feeds every 5 minutes (compressed
150×), 30 s measured, 2 reps; "cost trigger" is the default trigger with
the cache after a 30 s settle. Per request (one feed page), means with the
reps' range:

| writes / queue | history | mechanism | checkouts / req | hold ms / req | occupancy mean / peak | Postgres CPU ms / req | logs ready |
|---|---|---|---|---|---|---|---|
| 1/h | 100 | fallback | 2.00 | 2.74 | 0.032 / 2 | 1.45 | – |
| 1/h | 100 | log | 1.00 | 0.93 | 0.014 / 2 | 0.71 | 4 |
| 1/h | 100 | cost trigger | 0.138 | 0.14 | 0.004 / 1 | 0.24 | 4 |
| 1/h | 1,000 | fallback | 2.00 | 4.54 | 0.051 / 2 | 3.30 | – |
| 1/h | 1,000 | cost trigger | 0.138 | 0.16 | 0.005 / 1 | 0.29 | 4 |
| 1/h | 10,000 | fallback | 2.00 | 19.1 | 0.202 / 2–3 | 17.3 | – |
| 1/h | 10,000 | log | 1.00 | 1.02 | 0.017 / 2 | 0.98 | 4 |
| 1/h | 10,000 | cost trigger | 0.138 | 0.16 | 0.005 / 1 | 0.29 | 4 |
| 1/h | 50,000 | fallback | 1.49 (1.35–1.62) | 40.9 | 0.423 / 3 | 39.8 | – |
| 1/h | 50,000 | log | 1.00 | 0.95 | 0.015 / 2 | 1.30 | 4 |
| 1/h | 50,000 | cost trigger | 0.113 | 0.14 | 0.005 / 1–2 | 0.36 | 4 |
| 1/day | 10,000 | fallback | 2.00 | 17.8 | 0.172 / 2 | 16.0 | – |
| 1/day | 10,000 | log + cache | **0** | **0** | **0 / 0** | 0.12 | 4 |
| 1/day | 10,000 | cost trigger | **0** | **0** | **0 / 0** | 0.13 | 4 |
| 1/day | 50,000 | fallback | 1.62 | 43.3 | 0.409 / 2 | 42.0 | – |
| 1/day | 50,000 | log + cache | **0** | **0** | **0 / 0** | 0.15 | 4 |
| 1/day | 50,000 | cost trigger | **0** | **0** | **0 / 0** | 0.27 | 4 |
| 1/min | 10,000 | fallback | 1.92 | 16.4 | 0.339 / 3–4 | 16.5 | – |
| 1/min | 10,000 | log | 0.99 | 0.83 | 0.112 / 4–5 | 2.99 | 4 |
| 1/min | 10,000 | log + cache | 0.54 | 0.50 | 0.097 / 3–4 | 2.57 | 4 |
| 1/min | 10,000 | cost trigger | 0.82 (0.50–1.14) | 0.76 | 0.087 / 3–4 | 2.35 | 4, 2 |
| 1/min | 50,000 | fallback | 1.73 | 46.5 | 0.855 / 4 | 46.6 | – |
| 1/min | 50,000 | log | 0.96 | 0.80 | 0.121 / 3–4 | 3.05 | 4 |
| 1/min | 50,000 | log + cache | 0.53 | 0.50 | 0.103 / 3 | 2.60 | 4 |
| 1/min | 50,000 | cost trigger | 0.45 | 0.48 | 0.109 / 4–6 | 2.43 | 4 |

- **Unchanged by #385**, as expected: a queue's facts have one predecessor
  each (an item its queue, a completion its item), so their saves never took
  the scan. Every figure is within about 20% of the table above (the
  fallback's hold at 50,000 items is 14–19% lower); at 1/min,
  where writes dominate Postgres CPU, it is 10–30% lower on every mechanism
  with a log (2.4–3.1 against 3.1–3.7 ms per request).
- **Per worker-hour** at the real period (24 requests), writes 1/day: the
  fallback holds connections 24 × 43 = 1.0 s at 50,000 items (0.43 s at
  10,000, 0.11 s at 1,000, 0.07 s at 100) and costs about as much Postgres
  CPU, in 39–48 checkouts; a log 23 ms in 24 checkouts; the cache none.
- **The trigger's verdicts stand, with one borderline cell.** The cost
  trigger logged all four instances in 15 of 16 runs: every history from 100
  to 50,000 items, writes 1/day, 1/h and 1/min. In one rep at 10,000 items
  and 1/min it logged both completions feeds (fallback read 41–51 ms) and
  neither open-items feed, whose caught-up fallback read costs 1.7–1.9 ms;
  their net savings (105–111 ms) exceeded their init estimates (34–39 ms),
  so what refused them is the shape term: the first log of the open feed's
  shape must also repay 0.3 ms per save of an item or a completion, about
  290 such saves in that window. That is the rule working as written on a
  marginal instance (inferred from the trigger's state; the other rep
  logged them with a surplus 3× larger). Its connections show it: 0.82
  checkouts per request against 0.45–0.54 where both feeds were logged.
- The trigger's rows with one worker per queue (every 5 minutes, logged;
  once an hour, left alone) were not rerun; nothing in them depends on the
  save path.

### Listener and heartbeat

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); the listener and its heartbeat are removed. The server holds no connection outside its pool, and an append sends no notification. The measurements are kept as history.

`heartbeat.ts` (`heartbeat.csv`), one process: 10 logged instances (or the
fallback), 45 s idle, then 45 s with one writer saving 20 posts/s into the
logged sites, 2 reps. The listening backend's CPU is read from `/proc`
(10 ms ticks).

| mechanism | client backends | idle: Postgres CPU ms/s (cluster) | idle: listener ms/s | 20 writes/s: Postgres CPU ms / write | listener ms / write |
|---|---|---|---|---|---|
| fallback | 1 | 0.22 | – | 2.79–2.88 | – |
| log + cache | 2 | 0.44–0.67 | 0.22 | 4.27–4.47 | 0.10–0.11 |
| log − cache | 2 | 1.11–1.33 | 0.22 | 4.00–4.17 | 0.10 |

- **Connections**: one per process, outside the pool, from the first ready
  log, whether or not the cache is on.
- **Idle**: the heartbeat's `SELECT 1` once a second costs the listening
  backend ≤ 0.2 ms of CPU per second (one 10 ms tick in 45 s), about 0.02%
  of a core; the cluster's idle CPU is within about 1 ms/s of the
  fallback's (0.44–1.33 against 0.22 ms/s: /proc's resolution over 45 s,
  and background work such as the trigger's sweep).
- **Under load**: each listening backend spends about 0.1 ms of CPU per
  notification it delivers, i.e. per append in *any* process, on top of the
  writer's own cost; N processes add 0.1·N ms per landing write. In the
  matrix the two listeners took 2–14 ms/s together (0.1–0.15 ms per
  write per listener). The extra ~1.3 ms per write of the log rows over the
  fallback here is the append itself (every save lands; per hit above).

### Revised decision rule

Let r be an instance's reads per second, w its landing writes per second, h
its history, and s, a, c_S the read saving, the per-hit cost and the shape
cost. After #385 the log's write costs are unchanged in absolute terms, the
fallback's reads are unchanged, and the fallback's writes are cheaper, so
the rule changes only where the writes were the cost.

- **CPU.** s ≈ 0.48 [0.42, 0.56] ms per read on ~50-tuple instances (the
  rate sweep; the read path did not change, and matrix read statement time
  per read on the fallback, 1.15–1.48 ms at R ≤ 100, agrees with the tables
  above); larger histories save more, linearly in the tuples a fallback
  read walks (0.99 ms at ~360 tuples; 17–49 ms for the queue's completions
  feed at 10,000–50,000 items). a ≈ 0.5–1.0 ms per landing write, c_S ≈
  0.2–0.4 ms per relevant save. An instance pays in CPU when
  r · s > w · a + init/horizon: at ~50 tuples, **r ≥ 1.7 [1.1, 2.4] w**
  (was 1.4 [0.8, 2.2]: a is the same within the spread, now measured from
  /proc for comments too), plus the init's ~13 reads. A shape pays when its logged instances serve at least
  ρ_S ≈ 0.5–0.8 reads per relevant save (upper bounds 1.6).
- **Connections.** Per read, the fallback checks out 1.4–2 connections
  (0.74 where 500 readers coalesce) and holds them 3.6–7.6 ms; the log
  without the cache 0.35–1.0 and 0.7–2.3 ms; with the cache 0.04–0.17 and
  0.18–0.73 ms. A landing write adds its append to the save's own
  connection (`afterSave`, W = 1: no new
  checkout; 1.3–2.0 ms more than at k = 1 in the write-cost runs). In connection time an instance pays when r · (f − l) >
  w · 2 ms, f and l its fallback and log hold per read: about **r ≥ 0.5 w**
  for the blog shapes, and for any instance whose fallback read walks a
  long history (a queue's completions feed: f = 17–49 ms) at r ≥ 0.04–0.12 w.
  *(Superseded for the completions feed: its caught-up read no longer walks
  the history, f = 2.9–3.2 ms, r ≥ 0.4–1.1 w; see [Completions feed empty
  read](#completions-feed-empty-read-2026-12-23).)*
  Plus one connection per process for the listener *(no longer: the listener
  is removed)*.
- **Demand.** The trigger's verdicts (6 h horizon, init repaid by observed
  saving) are unchanged: it logs every queue feed polled by five-minute
  workers from 100 items up, at writes from 1/day to 1/min, and leaves a
  marginal instance (a 2 ms empty read under 1/min writes) to the shape
  term. After #385 a landing write costs the fallback ~2 ms of Postgres CPU
  for every fact type, so the log's ~1 ms per hit is now a visible fraction
  of a save; the trigger's `hitCostMs` 1 matches the measured 0.5–1.0.
- **The cache under write load.** The cache answers a caught-up read with
  no connection, which is the whole of the connection saving for pollers.
  It makes a process's own readers CPU-bound; where one process both serves
  closed-loop readers and saves, writes queue on the save lock behind the
  process's own event loop. Under 4 vCPU this cost up to half the write
  throughput at 16 writers. It does not change the verdict for pollers
  (queue workers, streams) and is cured by putting the save lock, insert
  and commit in one round trip, or by not co-locating saturating readers
  with writers.
- **Where the fallback is enough.** An instance read less than about once
  per init cost's worth of reads in the horizon (an hourly reader at any
  history measured), or whose writes land at more than r/2: the fallback is
  cheaper in CPU and, after #385, its writes are as fast as the log's.

### Not measured

- The rate sweep (Postgres CPU per read against read rate, and the init
  cost) was not rerun; the read path did not change, and the matrix's
  read-side figures agree with it.
- The blog-worker campaign on streams (`run-worker.sh`) was not run; the
  queue workers cover long-polling, and the earlier partial campaign showed
  equal Postgres CPU per landing write on both mechanisms.
- Two-process correctness (`check-logs.ts`) was not repeated; the
  correctness audit covers the merged code.
- Hot-instance throughput (`--hot`) was not rerun.

## Cross-process stream wakes (2026-12-22)

> **No longer applies.** The server now assumes one process per database (see [One process per database](#one-process-per-database-2026-12-22)); the mechanism below is removed: no save notifies, no process listens, and `cross-process-stream.test.js` and `savePayloadsSpec.ts` are removed. The part of the bug that holds in one process (a save through `withSession` did not wake a stream) is fixed in-process; see the next section.

**Bug (on `main` as well as this branch).** A feed stream session woke only
on its process's fact manager observers (`src/feeds/feed-stream-session.ts`,
`registerInverseListeners`, `registerAnchorListeners`,
`registerDenialWakeListeners`), which fire for saves made through that
process's own `FactManager`. Nothing told a process of a save another process
committed to the same database: the feed log's `LISTEN` only invalidated
watermark cache entries. A stream held open on A therefore missed B's save
until something else woke it (a save on A that its inverses matched) or the
server closed the stream at its five-minute timeout (`src/http/router.ts`,
`getOrStream`) and the client reconnected. A queue worker behind a load
balancer waited up to five minutes for work another replica saved.

**Fix.** Every save notifies, on channel `jinaga_save.<schema>`, the facts it
added (`[type, hash]` pairs, split below Postgres's 8000-byte payload
limit): inside the save's transaction without a feed log, and after the
appends (and any recovery eviction) with one, so a woken read finds the log
already holding the tuple. Each process listens on one connection for both
this channel and the feed log's, so a log's invalidation arrives before the
save's wake (`src/postgres/notification-listener.ts`). On a notification it
runs the stream sessions' own specification listeners for those facts
through an `ObservableSource` of its own (`src/postgres/fact-arrivals.ts`),
exactly as its fact manager runs them for a local save, so a session wakes
and reads from its bookmark. Whenever notifications may have been missed (the
listener connects, reconnects, or is down) every session reads again from its
bookmark: once on each `LISTEN`, and every 5 s while not listening.

**Liveness bound.** With the listener up: the notification's delivery plus
the listener's inverse reads plus one feed read. With it down: a closed
connection is retried after 1 s, and a silent one is dropped after
`maxSilenceMs` (5 s, heartbeat every 1 s); sessions re-read every 5 s
meanwhile and once on reconnecting. Not covered: a process that crashes
between a logged save's commit and its post-append notification (the same
window in which the append itself is lost, jinaga-server#210's outbox); the
stream then waits for its next wake or the five-minute reconnect.

**Cost.** One `pg_notify` per save (more for a save of more than about 60
facts); one more connection per process where no log was ready; and in
every process, for each save anywhere on the database, the inverse reads of
the stream listeners registered for the saved types. A process hears its own
saves twice (fact manager and notification), so those reads run twice for a
local save. Not measured.

**Tests.** `integration-test/jinaga-test/cross-process-stream.test.js`: two
`JinagaServer` instances on one database, a stream on A, a save on B, for
the feed log off, ready with the cache off, and ready with the cache on, each
for a positive feed and a queue's excluding feed; and a save on B while A's
listening connection is terminated. At d944776 (and at `main`, log off) all
fail: B's save is not delivered within the 10 s deadline (the listener test
fails earlier, finding no listening connection to cut). After: all pass.
`test/postgres/savePayloadsSpec.ts` checks the payload split.

## One process per database (2026-12-22)

The replicator's design is one process per database: its Docker image wraps
the Postgres image, and much of jinaga-server already assumes it. The code
that existed only so that several processes could share one database is
removed rather than put behind a flag.

**Removed.**

- The `pg_notify` on every save (`jinaga_save.<schema>`), its payload
  splitting, and `src/postgres/fact-arrivals.ts`.
- `src/postgres/notification-listener.ts`: the listening connection outside
  the pool, its heartbeat, reconnect, `maxSilenceMs`, and the sessions'
  catch-up reads on (re)connect and every 5 s while it was down.
- The feed log's cross-process invalidation: the `pg_notify` in the append
  and the eviction, the `*` payload and its 7000-byte rule, the cache's
  `listening`/`deaf`/`confirm` gating and epochs, and the `*` notification in
  the `setup.sql` migration. `setWatermarkCache(enabled)` takes no timing.
- The `feed_log_shape` table. The set of logged shapes is the process's
  memory: a count per shape text, loaded once from `feed_log_instance` (the
  logs an earlier run left live) and kept by the process's own
  initializations and evictions. Step 1 of an initialization counts its
  instance before the transaction that inserts the instance row; an eviction
  uncounts its instances once its transaction has committed. The backfill
  race argument is unchanged in shape: a save that commits after the
  backfill's snapshot reads the set after that commit, so after the count,
  and its lookup statement starts after step 1 committed. A save of a type no
  logged shape pins now sends no statement at all.
- Tests of the removed mechanisms: `cross-process-stream.test.js`, the
  two-process feed-log tests, the listener-silence and listener-down tests,
  the `*` payload tests, `savePayloadsSpec.ts`; `heartbeat.ts` in this
  directory.

**Kept, and why.** Saves, reads, initializations and evictions still run
concurrently on the pool's connections, so the lock order, the unique keys,
the backfill's ordering of count, instance row and snapshot, and the cache's
token rule (a read whose snapshot predates an append's commit can finish
after the append's invalidation) are all needed within one process. The
cache is invalidated by this process's own appends, evictions and ready
marks.

**Wakes in one process.** A feed stream session listens on the server's
fact manager. `withSession` used to build its own observable source, so a
save through it woke no stream (on `main` too). Its source now notifies its
own listeners and then the server's, so a stream hears such a save once, and
the server's observers hear it as they hear the server's own saves. A save
through the server's fact manager runs each of a stream's checks once (at
7cb466d they ran twice: once through the fact manager, once on the
notification the process heard of its own save). Saves made through the
store directly (the user and device facts that authentication writes) wake
no stream, as on `main` (since fixed: see [Every store save wakes streams](#every-store-save-wakes-streams-2026-12-22)).

**Tests.** `integration-test/jinaga-test/stream-wake.test.js`:
"wakes for a fact saved through withSession" fails at `main` (88fa984) and at
7cb466d with the notification route removed but no in-process channel: the
stream never delivers the save within 10 s. It passes after. "runs each of
its checks once for a save ... saved through the server's fact manager" fails
at 7cb466d (two reads of an inverse from the saved fact) and passes after.
In `feed-log.test.js`: "appends a save that commits after the backfill's
snapshot is taken" pauses the backfill just after its snapshot and saves in
the pause (fails with the count moved after the backfill); "keeps appending
to a log that an earlier run of the server left ready" (fails with the set's
load reading nothing).

**Deployment.** One process per database. The server holds no connection
outside its pool. A second process saving to the same database would not
append to this one's logs nor invalidate its cache, and its saves would wake
none of this one's streams.

## No upgrade path (2026-12-22)

The feed log never reached `main` (88fa984), and the server now assumes one
process per database, so no writer of #158's three transactions (reserve,
insert, resolve) can run against a log this server keeps. What existed only
to upgrade from one is removed:

- the per-append guard (an instance whose `next_position ≠ W + 1` was
  evicted instead of appended to) and its `legacyEvictions` counter;
- the `next_position` column and its check, the `feed_log_reservation`
  table, its grant, and the eviction's delete of reservations;
- the eviction's `SELECT … ORDER BY instance_id, hashes FOR UPDATE` of tuple
  rows before its `DELETE`. Every other writer of a tuple row (an append, a
  removal) holds its instance's row lock first, and the eviction holds it,
  so no transaction holds a tuple the eviction waits for; it guarded only a
  #158 writer, which inserts tuples without the instance lock;
- the test "does not append behind rows a stranded reservation left above
  the watermark", and the `setup.sql` migration that evicted instances with
  duplicate positions before building `ux_feed_log_tuple_position` (that
  index is now created with the table). `setup.sql` creates the final schema
  and no migration drops the removed objects: a database built from an
  earlier commit of this branch holds only derived rows in its feed-log
  tables, and is rebuilt by dropping the three tables (or the database) and
  running `setup.sql` again.

jinaga-spec's merged model (`FeedLog.lean`, `State.step`) is this writer:
it reads no `N` and checks nothing, and `reach_inv`, `reach_dense`,
`no_late_publication`, `delivered`, `remove_stable` and `abort_restores`
cover it from the empty log. `merged_switch`, the upgrade vectors and the
`unguarded` mutant describe the removed path.

**Mutation check of the remaining guards** (each removed alone, the
feed-log suite run once):

| guard removed | fails |
|---|---|
| the append's instance lock (`FOR UPDATE`) | 5 tests (positions dense, backfill race, tombstone race, reader bookmark, sweep) |
| the append's `state <> 'evicted'` | "writes nothing to a log evicted before an append or a removal takes its lock" (new) |
| the append's `DISTINCT ON` (a tuple named twice in one batch) | "appends a tuple that one batch names twice at one position" (new) |
| the append's `NOT EXISTS` of a positioned row | positions dense; backfill race |
| the tombstone rule (`DO UPDATE SET position … WHERE position IS NULL` → `DO NOTHING`) | "keeps a tuple removed when its removal commits between the inverse that found it and its append" |
| the removal's instance lock | "evicts and removes overlapping tuples concurrently without a deadlock" (it now fails on a deadlock with the eviction's tuple lock gone, which masked it before) |
| the removal's `state <> 'evicted'` | "writes nothing to a log evicted …" (new) |
| the removal's `DO UPDATE SET removed = true` | the interleaved read test; the removal test |
| the eviction's instance lock (`FOR UPDATE` before its `UPDATE`) | "evicts several logs while an append to them waits, without a deadlock" (new: the evicting store scans the instance table in heap order, where the higher id comes first) |

Two survive, both masked by the instance lock and the `NOT EXISTS`, which
together make a positioned row unreachable by the insert: the tombstone
rule's `WHERE position IS NULL` alone (dropping it lets the conflict update a
positioned row, which the `NOT EXISTS` has already left out) and the check
that the insert wrote every fresh tuple. `ux_feed_log_tuple_position` is the
same: under the lock no route to a shared position remains. All three are
kept as defense against a writer that bypasses the lock. The page's
`position <= watermark` bound is likewise unreachable in the merged writer
(`committed_visible`), and kept as the model's reader states it.

## Every store save wakes streams (2026-12-22)

After 3fc146d a save through a fact manager (the server's, or one
`withSession` builds) woke feed streams, and a save written to the store
directly did not. Those are: the user fact `AuthorizationKeystore` stores on
a user's first request (`/login`, and `/read`, `/write` and `/feeds` through
`getKnownFacts`), the user and device facts `AuthenticationSession` and
`AuthenticationDevice` store, jinaga's single-use principal
(`FactManager.createSingleUse`), and the facts a replicator with an upstream
fetches on a load (`PersistentFork` and `TransientFork` save them to the
store). Nothing else inserts into `fact`: `readAsIfSaved` rolls back, purge
only removes, and content uploads write the content index.

**Design.** The notification moved from the fact managers to the store. The
server wraps its store in `NotifyingStore` (`src/notifying-store.ts`), whose
`save` runs the inner store's save and then notifies the server's
`StoreObservableSource` of the facts it added, once, before returning. The
fact manager, the forks, authentication, authorization and `withSession` all
get the wrapped store, so every save notifies exactly once whatever made it.
A fact manager still calls its source's `notify` after its own saves; the
server's source drops that call, since the store has already notified it.
`withSession`'s fact manager gets a plain source of its own for the
request's listeners, so `SessionObservableSource` is gone. The wake follows
`PostgresStore.save`, which returns after the feed log's `afterSave`, so it
still comes after the log append.

**What a user fact can wake.** Every tuple of a feed given a user holds a
successor of that user, which no replica stores before the user, and a feed
that names the user only under a negative existential cannot be streamed
(jinaga's `invertSpecification` refuses it: "the labels with types
[Jinaga.User] are not connected", a 500 on the stream). So the checks a
stream given a user registers (its anchor listener and its inverses) now run
when authentication first stores the user, but nothing new reaches the wire
from them. The upstream load is the store-level save whose wake a client
sees.

**Tests** (`stream-wake.test.js`; fail at 3fc146d, pass after):

| test | 3fc146d | after |
|---|---|---|
| A feed stream given a user › runs each check once when the user's first request stores the user fact (`GET /login`) | fails: no check runs (0 reads from the user fact) | each check runs once |
| … runs each check once when a session's login stores the user fact (`withSession`, `j.login()`) | fails: 0 reads | each once |
| A feed stream on a replicator with an upstream › wakes for facts a load fetches from upstream, and runs each check once (two servers, the downstream in schema `alt`) | fails: no frame within 10 s | delivered; each check once |

"delivers the user's first note" passes at both. The existing "runs each of
its checks once for a save" tests (server fact manager, `withSession`) still
pass; the first fails if the server's source stops dropping the fact
manager's call (a check runs twice). The whole `jinaga-test` suite (40 files, 323
tests) passes on a fresh database at this commit; at 3fc146d only the three
tests above fail.

## Load scripts after the removals (2026-12-22)

The scripts in this directory had kept references to what 3fc146d and
535681a removed. Each kept script that runs only this checkout was run once
at this commit, minimally (one cell, a few seconds), with its output in the
scratchpad, and each analyzer on that output and on the committed rows; none
of the committed rows changed. The campaign scripts that also drive an older
worktree (`results/*/campaign.sh`, `results/cost-trigger/matrix.sh`) were
checked with `bash -n`, and their steps for this checkout run one by one.
`results/one-transaction/ana.py` still reads `reserve`, `insert` and
`resolve`: they are the columns of its committed 8fec256 baseline rows.

- **Deleted:** `results/after-385/heartbeat.sh`, which ran only the removed
  `heartbeat.ts`.
- **One process:** `results/after-385/matrix.sh` lost its two-process mode
  (`MODE=2`, `--write-seed`) and writes to `matrix1/`; `split.sh` lost the
  *apart* setup (a second process) and `--write-seed`; `campaign.sh` runs
  neither two-process step nor the heartbeat. The two-process sections at the
  end of `results/one-transaction/campaign.sh` and
  `results/shared-shapes/campaign.sh` are gone. `ana.py` drops the listener
  and `NOTIFY` lock columns and still reads the two-process rows recorded.
- **Write cost:** `writecost.ts` ran `ANALYZE` on the removed
  `feed_log_shape` table, which fails on a database with this checkout's
  tables. Its statement categories are now the merged writer's (`lookup`, `factid`,
  `append`, `remove`, `inverse`), and it no longer reads the removed
  counters (`reserve`/`insert`/`resolve`, `legacyEvictions`,
  `shapesStatements`). `analyze-writecost.py` reads `append` where it read
  `reserve`, `insert` and `resolve`; rows taken before the append in one
  transaction are summarised by its earlier version, in git history.
- **Seeds:** the seed templates built earlier hold the feed-log tables of
  their day (`next_position`, the reservation and shape tables), which
  `setup.sql` does not migrate. `next_position` is `NOT NULL` with no
  default, so at 535681a every initialization of a log in a database reset
  from such a seed failed. `reset.sh` now drops the `feed_log_*`
  tables of the copy (empty in a seed) before applying `setup.sql`. The
  comparison scripts that run an older checkout (`results/cost-trigger/
  matrix.sh`, `results/shared-shapes/campaign.sh`) now reset with that
  checkout's own `reset.sh`, as the others did, so it keeps its own tables.
  Their baseline halves were not run here.

## Save lock in one round trip (2026-12-23)

[The write regression](#the-write-regression-the-writers-event-loop) left one
cause: a save held the save lock across round trips to its Node client. At
bf85d4c a save sent `BEGIN`, its fact-type, existence and role lookups, then
`SELECT pg_advisory_xact_lock(...)`, the insert, the public-key lookup (and,
when signed, the signature insert) and `COMMIT`, each a round trip. From the
lock to `COMMIT` the backend held the lock for three client waits, so
whenever the writers' event loop was busy, the lock was held by a backend
idle in its transaction and every other save queued behind it. The feed
log's `afterSave` was never part of it: it runs after the commit, on the
same connection (`withTransactionThen`).

**What the lock protects.** `fact.fact_id` is a `SERIAL`, taken when a save
inserts, not when it commits. The lock (#203, narrowed to the insert and keyed
by schema in #252) makes saves that insert take ids one at a time, so ids are
assigned in commit order and no fact can commit behind a feed bookmark a
reader has already passed. The bookmark's meaning ("every tuple up to here")
and the empty page's high-water mark (`feedMayAdvanceBookmark`) rest on it,
and `repair-edge-order.sql` takes it to run between saves. The feed log does
not rely on it (`afterSave` runs after the lock is released).

**What the change has to keep.** Since #385 the insert resolves stored
predecessors inside its own statement, so it sees every fact committed
before the statement starts, including one another save commits while this
one waits for the lock. Under `READ COMMITTED` a statement's snapshot is taken
when it starts, so the lock must be granted before the insert's snapshot: a
lock taken inside the insert statement waits in a snapshot that predates the
other save's commit. Checked directly: a session holds the lock and inserts a
row; a second statement that takes the lock in a CTE and then counts the rows
sees 0 after the first commits; the function below sees 1.

**The change.** `setup.sql` (and `integration-test/postgres/1-setup.sql`)
defines `public.jinaga_insert_under_save_lock(lock_key, lock_schema,
statement, parameters)`, a `VOLATILE` plpgsql function that takes the lock and
then runs the insert with `RETURN QUERY EXECUTE`. PostgreSQL's documentation
(*Function Volatility Categories*): "STABLE and IMMUTABLE functions use a
snapshot established as of the start of the calling query, whereas VOLATILE
functions obtain a fresh snapshot at the start of each query they execute."
So the insert's snapshot follows the lock. The save calls it outside a
transaction block: a statement sent outside one is its own transaction, which
the server commits at the protocol's `Sync`, sent in the same write as the
statement. Lock, insert, signatures and commit are one message and one
transaction, and the lock is released by the server's commit, not by a
statement from Node. The work before the lock (fact types, existence check,
roles, public keys) assigns no fact id and commits statement by statement; a
type, role or key stored for a save that then fails is one a later save would
store the same. The signatures moved into the insert statement, so a fact
still never commits without them. The insert's values travel as one `text[]`
parameter, one slice per column, unnested; a reference per value (the first
draft) made the planner copy the whole array per reference, and a 10,000-fact
batch in `feed-bookmark-prune.test.js` ran the backend out of memory.

**Rejected.** Pipelining the lock, insert and `COMMIT` in one network write:
node-postgres 8.14 sends one query at a time and waits for `ReadyForQuery`.
A multi-statement simple-protocol query (`BEGIN; SELECT lock; INSERT ...;
COMMIT`): every value inlined as a literal; escaping is sound today but any
later edit that forgets it is an injection, so not worth it when the function
does the same. Releasing the lock before `COMMIT`: a transaction-scoped lock
cannot be, and a session lock released early would let a later save take a
higher id and commit first, which is the state the lock exists to prevent.
Removing the lock in favour of `ON CONFLICT`: unique constraints say nothing
about commit order, which is what the lock orders.

**Deployment.** A database must run this checkout's `setup.sql`
(`upgrade.sh`) before the server saves to it; a store on another schema
calls the same function in `public`.

### Tests

- New, `save-commit-order.test.js`, "completes another save while the saving
  client is not reading": the saving client's socket stops being read right
  after each statement is sent; while it is stopped, and once its backend has
  finished the statement, the test reads whether that backend holds the save
  lock, and runs a second save. At bf85d4c it fails: the stops after the
  lock, the insert and the public-key lookup each find the lock held and the
  second save blocked. At ff0cfe8 it passes: no stop holds the lock and every
  second save completes.
- The commit-order tests held a save at its `COMMIT` from the client, which
  can no longer happen. They now hold it inside PostgreSQL: a blocker
  transaction inserts the same fact row first and keeps it uncommitted, so
  the save's insert waits on `ux_fact` after taking the lock and an id.
  Rolling the blocker back lets it go on; cancelling its backend rolls it
  back while it holds the lock. Run against bf85d4c the rewritten tests pass
  there too (7 of 9; the other two are the new test and the role test, whose
  hook now names the new call). `feed-bookmark-prune.test.js`'s repair test
  holds its save the same way.
- "agrees with the fallback when a save's predecessors commit in another
  transaction while it waits for the save lock" (`feed-log.test.js`) and
  `test/postgres/saveResolvedPredecessorsSpec.ts` pass; the unit spec now
  checks that the lock is taken inside the call that runs the insert and that
  the save opens no transaction block.
- `npm run build`, `npm test`; the whole `integration-test/jinaga-test` suite
  on a fresh database with the `alt` schema (40 suites, 324 tests); the
  feed-log, stream-wake, save-commit-order and bookmark-prune suites 5 runs in
  a row.

### Measured

`results/save-lock/`: `split.sh` and `matrix.sh` run this checkout ("head")
and bf85d4c ("base", a worktree with head's `run.ts` copied in, so one
harness measures both) interleaved run by run, 2 reps; `campaign.sh` is the
sequence, `finish.sh` the last two matrix runs, rerun after the container
restarted mid-campaign. `pg_stat_statements.track = all` was set on the
cluster for every run, so the lock and the insert inside the function are
counted as statements. `run.ts` now also samples the save lock's holder every
100 ms: "lock held" is the mean number of holders per sample, "idle share" the
share of those samples in which the holder was idle in its transaction.
`python3 ana.py split|matrix` prints `ana-*.md`.

The split (`after-385/split.sh`, one process): 16 writers back to back with
16 light readers (*alone*) or 500 closed-loop readers on the writers' event
loop (*beside*), 30 s after 10 s warm-up.

| setup | mechanism | writes/s base → head | write p50 / p99 ms base → head | lock wait ms / save | lock held, idle share | reads/s base → head | writer CPU % |
|---|---|---|---|---|---|---|---|
| alone | fallback | 489 → **679** | 30 / 64 → 22 / 42 | 29.5 → 20.4 | 1.00, 31% → 1.00, 0% | 465 → 467 | 45 → 44 |
| alone | log + cache | 568 → **767** | 27 / 47 → 20 / 32 | 24.0 → 15.8 | 1.00, 29% → 1.00, 0% | 527 → 538 | 64 → 69 |
| alone | log − cache | 584 → **743** | 27 / 45 → 21 / 34 | 23.3 → 16.0 | 1.00, 33% → 1.00, 0% | 524 → 548 | 65 → 71 |
| beside | fallback | 212 → **437** | 75 / 102 → 36 / 53 | 40.1 → 5.9 | 1.00, 55% → 0.89, 0% | 8,442 → 9,025 | 81 → 84 |
| beside | log + cache | 65 → **168** | 247 / 318 → 99 / 154 | 136 → 0.68 | 1.00, 73% → 0.34, 0% | 36,482 → 28,896 | 121 → 123 |
| beside | log − cache | 132 → **284** | 120 / 162 → 57 / 92 | 71.5 → 1.6 | 1.00, 75% → 0.59, 0% | 18,396 → 17,366 | 123 → 117 |

- **The lock is never held by a backend waiting for Node.** At head the idle
  share is 0 in every cell. Alone, 16 back-to-back writers still keep the
  lock held all the time, now by a backend working: it is the serialization
  point, and it passes 27–39% more saves per second.
- **Beside, with the cache**, writes per second rose 2.6× and p50 fell 60%;
  about 9 writers queued on the lock at bf85d4c (`Lock:advisory`), 0.06 now,
  and the lock is held a third of the time. Reads per second fell 21%: the
  readers and the 2.6× more saves share one event loop at 120% of a core.
- **The 98% in [the regression](#the-write-regression-the-writers-event-loop)**
  was read from the wait profile (statement kind of each idle backend); the
  holder sampled directly gives 73% at bf85d4c. Either way the cause is the
  same.
- **What remains** beside the cache is the event loop and the log's append:
  its transaction (instance row locks, then the tuples) still spans round
  trips, and is now the largest wait (`log-write@idle-in-txn` 1.9 backends,
  `log-write@Lock:transactionid` 0.2). Folding the append into one call the
  same way is the next lever; not done here.

The reduced matrix, W = 16 cells (`after-385/matrix.sh`), 100 reads per write
released, pool 20, 40 s after 10 s warm-up:

| cell | mechanism | writes/s base → head | write p50 / p99 ms base → head | lock wait ms / save | idle share | reads/s base → head | reads per write |
|---|---|---|---|---|---|---|---|
| R=10 W=16 | fallback | 25.1 → 24.9 | 6.1 / 13.4 → **4.1 / 9.4** | 0.005 → 0.015 | 61% → 0% | 2,508 → 2,488 | 100 → 100 |
| R=10 W=16 | log + cache | 105 → 99.5 | 9.5 / 22 → 8.8 / 27 | 0.006 → 0.15 | 54% → 0% | 10,516 → 9,952 | 100 → 100 |
| R=100 W=16 | fallback | 42.2 → 42.6 | 18.8 / 31.8 → **14.5 / 25.9** | 0.009 → 0.018 | 65% → 0% | 4,215 → 4,264 | 100 → 100 |
| R=100 W=16 | log + cache | 88.5 → **144** | 182 / 229 → **34 / 67** | 137 → 0.016 | 80% → 0% | 17,022 → 14,440 | 192 → 100 |
| R=500 W=16 | fallback | 78.5 → 83.0 | 40.6 / 61.4 → **33.2 / 51.1** | 0.89 → 0.16 | 61% → 0% | 7,844 → 8,296 | 100 → 100 |
| R=500 W=16 | log + cache | 57.0 → **155** | 289 / 375 → **110 / 173** | 162 → 0.91 | 71% → 0% | 31,866 → 26,499 | 560 → 172 |

- Where the cache's readers saturate the loop (R ≥ 100), writes now keep the
  100:1 ratio at R = 100 (192 reads per write before) and come much closer at
  R = 500; write p50 fell 81% and 62%. Reads per second fell 15–17%, the
  same trade as in the split: those cells now complete 1.6–2.7× the writes
  on the same event loop.
- On the fallback, where Node is not saturated, write p50 fell 18–33% (the
  save is four round trips shorter: no `BEGIN`, lock, public-key lookup or
  `COMMIT` statement, the commit riding with the insert); reads unchanged
  within the spread. At R = 10 the lock was never contended.
- The R = 500 log + cache rep 2 ran on both sides after the container
  restarted, hence the ranges: head 22,530–30,468 reads/s and 94–127 ms,
  base 26,718–37,013 and 243–336 ms.

Write cost per save with no readers (`after-385/writecost.sh`, fallback,
W = 1, 10 s per type, 2 reps; this session, both sides):

| fact type | saves/s base → head | Postgres CPU ms / save | save p50 / p99 ms |
|---|---|---|---|
| post | 314 → 331 | 1.80 → 1.85 | 3.0 / 5.8 → 2.9 / 5.2 |
| comment | 275 → 304 | 2.14 → 2.05 | 3.4 / 6.6 → 3.2 / 5.2 |
| deletion | 308 → 336 | 1.89 → 1.87 | 3.1 / 5.8 → 2.9 / 5.1 |
| title | 265 → 287 | 2.24 → 2.15 | 3.6 / 6.6 → 3.4 / 5.8 |

One writer saves 5–11% more per second, from the round trips removed;
Postgres CPU per save is unchanged within the spread (the function and the
array parameter cost no more than the statements they replace). Both sides
spend more per save than the after-#385 session (post 1.55 ms there), with
`pg_stat_statements.track = all` on in this one.

### Which parts are independent of the feed log

All of it. The lock, the insert and the save's transaction predate the feed
log; the log enters only as `afterSave`, which already ran after the commit
on the save's connection and still does. The function and its grant, the
`save` and `ConnectionFactory.withThen` changes, the insert statement's
array parameter and signatures, the test instruments and the new test apply
to main as they stand, with `withThen` taking the place of main's
`withTransaction` (there is no `then` there). The `run.ts` and `writecost.ts`
changes are harness only.

### Not done

- The feed log's append still holds its instance row locks across round
  trips; the same treatment (one call) would apply.
- The statements before the locked call now commit one by one (new fact
  types, roles and public keys). A save that fails after them leaves a type,
  role or key row that no fact names yet, which no reader sees.
- A database that has not run this `setup.sql` fails every save that
  inserts, with `function public.jinaga_insert_under_save_lock(...) does not
  exist`. The server does not check for it at start.

## Feed-log append in one call (2026-12-23)

[Save lock in one round trip](#save-lock-in-one-round-trip-2026-12-23) left
the feed log's writes holding their instance row locks across round trips to
Node. At d2e19af (the startup check, the save lock already one call):

| write | statements, one round trip each | client waits with instance rows locked |
|---|---|---|
| append | `BEGIN`; `SET LOCAL` ×3; lock (`SELECT … ORDER BY instance_id FOR UPDATE`); insert CTE; `COMMIT` | 2 (after the lock, after the insert) |
| removal | `BEGIN`; lock (with the generation); tombstone insert; `COMMIT` | 2 |
| eviction | `BEGIN`; lock; mark evicted; delete tuples; `COMMIT` | 3 |
| initialization, step 1 | `BEGIN`; insert the instance row; `COMMIT` | 1 (the new row's lock) |

Under cached readers on the writers' event loop, those waits were the largest
remaining wait in the database: `log-write@idle-in-txn` 1.9 backends per
sample, `txn@idle-in-txn` 1.0 more (the append's `BEGIN` and `SET LOCAL`), and
`log-write@Lock:transactionid` 0.15 behind them.

**The change.** `setup.sql` (and `integration-test/postgres/1-setup.sql`)
defines `public.jinaga_feed_log_append(log_schema, instance_ids, tuples)`,
`jinaga_feed_log_remove(log_schema, instance_ids, tuples)` and
`jinaga_feed_log_evict(log_schema, instance_ids, fact_types, also_ids)`,
`VOLATILE` plpgsql functions. Each locks the instance rows in one query
(`SELECT … ORDER BY instance_id FOR UPDATE`, live rows only, or for an
eviction the selected rows) and writes in a second, which touches only the
instances the first locked. `FeedLog` calls each with one statement outside
a transaction block, so the call is its own transaction and commits at the
protocol's `Sync`, sent in the same write: no instance lock is held while
PostgreSQL waits for Node, and an error anywhere in the call, the append's
inserted-count check included (`RAISE EXCEPTION`), rolls all of it back.
Initialization's step 1 is one statement and no longer opens a transaction.
`grant.sql` grants `EXECUTE` on the three, and the startup check requires
them (with their result types) when `feedLog.enabled`.

**What it keeps, and why.** jinaga-spec's `FeedLog.lean` step is: lock the
instance rows in order, compute from the committed state, commit. Under
`READ COMMITTED` a statement's snapshot is taken when it starts, and
PostgreSQL's documentation (*Function Volatility Categories*) says a
`VOLATILE` function takes "a fresh snapshot at the start of each query [it
executes]". So the write's snapshot follows the lock: it reads `W`, the tuple
rows (for `NOT EXISTS`) and the instance state as every earlier holder of
the lock committed them. The call returns nothing between the two queries,
and its writes are invisible to others until it commits, so nothing between
lock and commit is observable: it is the model's atomic step, as the
multi-statement transaction was (recorded in jinaga-spec's
`docs/findings.md`). Kept as they were: the instance locks in `instance_id`
order held to commit, then tuple rows (the global lock order; the removal and
the eviction now take their instance locks in order in the call, as they did
in their transactions); the tombstone rule (`ON CONFLICT … DO UPDATE SET
position … WHERE t.position IS NULL`, and the removal's `DO UPDATE SET removed
= true`); `DISTINCT ON`; `NOT EXISTS`; `state <> 'evicted'`; `W += |fresh|`;
the inserted-count check; nothing published on error (the watermark cache
entry is dropped in `finally` after the call, and a notification is sent only
by a commit); the cache token rule and the wake order, which never depended
on the statements inside the transaction.

**Plans.** The planner settings are the append function's `SET` clauses
(sequential scans, hash joins and merge joins off), applied on entry and
restored on exit. The first draft built its queries with `EXECUTE
format('%I', …)`, which PostgreSQL plans on every call: a call cost 0.77 ms
on one pgbench connection against 0.14 ms for the old lock and insert, and
the locks were held for that planning (1.2–1.3 ms per append call under
load). The functions now put `log_schema` alone on the search path for the
call and name the tables unqualified, so their queries are static SQL that
plpgsql prepares once per connection and keeps, as the named statements
were; a plan is remade only when the search path differs from the one it was
made under, and the caller's search path is restored before return (on an
error, the transaction-local setting rolls back with the call). A call now
costs 0.21 ms on pgbench (1,806 calls/s against 1,039 for the old
transaction on one connection). With `auto_explain` (nested statements) on a
5,000-tuple log, the seventh call on a connection, after the generic plan is
chosen, runs: `LockRows` over an index scan of `feed_log_instance_pkey`; for
the insert a `Nested Loop Anti Join` with index scans of `ux_feed_log_tuple`
and `feed_log_instance_pkey`, `Conflict Arbiter Indexes: ux_feed_log_tuple`,
no sequential scan: node for node the old generic plan under `SET LOCAL`
(less the `moved` count, no longer selected). So no stale generic plan comes
back.

**Rejected.** One statement that locks and writes (a `FOR UPDATE` CTE before
the insert): its snapshot is from before the lock wait, so it misses a
concurrent writer's tuples and `W`; the mutation check below shows it failing
three tests (the append raises its count check or places a tuple twice), and
for an eviction it leaves the previous holder's tuples behind. A
multi-statement simple-protocol query (`BEGIN; SET LOCAL …; lock; insert;
COMMIT`): every value inlined as a literal, and no clean way to roll back on
the count check without a function anyway. One generic function running
client-sent SQL: the count check would need a raise in the client's SQL, and
the server's SQL would no longer be in `setup.sql` for the startup check to
verify. `EXECUTE format('%I')`: the per-call planning above.

### Tests

- New, `feed-log.test.js`, "holds a log's instance locks only while
  PostgreSQL works" (3 tests): a store whose pool's client stops reading its
  socket after each statement (a stand-in for a busy event loop); at each
  stop, once the backend is idle, an append and a removal to the same log run
  on another connection and must settle. At d2e19af all three fail: the
  append stops after the lock and after the insert, the removal after its
  lock and its insert, the eviction after its lock, update and delete, each
  idle in its transaction with the other writers blocked on it
  (`pg_blocking_pids`). They pass now.
- New: "appends after a writer that held the lock, seeing what it committed"
  and "evicts every tuple of a log, including those of a writer that held the
  lock": a blocker appends under the instance lock and commits once the call
  is waiting for it. They pass at d2e19af and now, and fail if the lock and
  the write are one statement.
- Mutation check, each guard removed alone from the function, the feed-log
  suite run once (`integration-test/load/results/log-append/`):

| mutation | tests that fail |
|---|---|
| append: no `FOR UPDATE` | 5 and a suite error |
| append: lock not in `instance_id` order | none: equivalent, the lock is an index scan of the primary key, in id order |
| append: no `state <> 'evicted'` | writes nothing to a log evicted before … |
| append: writes instances it did not lock | the same |
| append: no `DISTINCT ON` | appends a tuple that one batch names twice … |
| append: no `NOT EXISTS` | positions dense; appends after a writer that held the lock |
| append: tombstone rule → `DO NOTHING` | keeps a tuple removed when its removal commits between … |
| append: no `WHERE position IS NULL` | none: masked by the lock and `NOT EXISTS`, as before |
| append: `W` not moved | 19 |
| append: no inserted-count check | none: masked, as before |
| append: lock and insert in one statement | reader bookmark; positions dense; appends after a writer that held the lock |
| removal: no `FOR UPDATE` | evicts and removes overlapping tuples … without a deadlock |
| removal: no `state <> 'evicted'` | writes nothing to a log evicted … |
| removal: writes instances it did not lock | the same |
| removal: `DO NOTHING` | 3 |
| eviction: no `FOR UPDATE` | 3, both deadlock tests among them |
| eviction: lock not in order | evicts several logs while an append to them waits … |
| eviction: lock and delete in one statement | evicts every tuple of a log, including … |

- `npm run build`, `npm test`; the feed-log, stream-wake, save-commit-order
  and schema-check suites 5 runs in a row (54 tests each); the whole
  `integration-test/jinaga-test` suite on a fresh database with the `alt`
  schema (41 suites, 337 tests).

### Measured

`results/log-append/`: `split.sh` and `matrix.sh` run this checkout ("head",
9a35deb, static-SQL functions) and d2e19af ("base", a worktree with head's
`run.ts` copied in) interleaved run by run, 2 reps; `campaign.sh` sets
`pg_stat_statements.track = all` for the campaign and resets it after.
`python3 ana.py split|matrix` prints `ana-*.md`; `dynamic/` holds the same
campaign run against the first draft (the `EXECUTE format` functions).
"afterSave" is the time a save spends in the log's work after its commit;
"idle in txn" is the mean number of backends per 100 ms sample idle in a
transaction whose last statement was a log write, i.e. holding instance
locks while waiting for Node.

The split (one process, 16 writers back to back, 16 light readers *alone* or
500 closed-loop readers *beside* on the writers' event loop, 30 s after 10 s
warm-up):

| setup | mechanism | writes/s base → head | write p50 / p99 ms | afterSave ms | idle in txn holding log locks | reads/s |
|---|---|---|---|---|---|---|
| alone | log + cache | 446 → 448 | 35.0 / 58.8 → 35.1 / 51.9 | 4.94 → 3.72 | 0.44 → 0 | 497 → 495 |
| alone | log − cache | 444 → 435 | 35.4 / 55.5 → 36.1 / 53.2 | 4.96 → 3.70 | 0.45 → 0 | 483 → 485 |
| beside | log + cache | 111 → **135** | 147 / 246 → **122 / 176** | 68.5 → 42.8 | 1.88 → 0 | 19,013 → 17,955 |
| beside | log − cache | 181 → **206** | 88.8 / 146 → **77.3 / 119** | 29.8 → 19.4 | 1.32 → 0 | 11,101 → 11,542 |

The W = 16 matrix cells, log + cache, 100 reads per write released, pool 20,
40 s after 10 s warm-up:

| cell | writes/s base → head | write p50 / p99 ms | afterSave ms | idle in txn holding log locks | reads/s |
|---|---|---|---|---|---|
| R=10 | 77.0 → 75.5 | 12.6 / 29.8 → **10.8 / 22.5** | 7.06 → 5.16 | 0.13 → 0 | 7,703 → 7,549 |
| R=100 | 93.6 → 98.7 | 51.3 / 138 → **35.1 / 72.1** | 35.7 → 20.7 | 0.90 → 0 | 9,360 → 9,871 |
| R=500 | 124 → **150** | 132 / 222 → **108 / 171** | 60.1 → 37.9 | 1.92 → 0 | 21,365 → 20,175 |

- **No backend holds a log lock waiting for Node** in any head cell; the
  append's `BEGIN`/`SET LOCAL` phase (`txn@idle-in-txn`, 1.0 backend beside
  the cache) is gone with it. Waiting on a log lock fell from 0.15 backends to
  0.002.
- **Beside the cache**, writes per second rose 22% and p50 fell 17% (p99
  28%); at R=100 write p50 fell 32% and p99 48%; at R=500 writes rose 21%.
  `afterSave` fell 37–42% wherever readers load the loop. Reads per second
  fell 6% beside the cache and at R=500, the same trade as before: the loop
  at 120–123% of a core now completes more writes. Without the cache, reads
  and writes both rose.
- **Alone**, writes per second are unchanged: the queue there is the save
  lock (11.5 backends waiting on it), not the log. `afterSave` fell 25%.
- **In the database**, an append call runs 0.58 ms (0.65 beside), lock wait
  included, against the old lock statement plus insert 0.31 ms alone and
  2.1 ms beside, where the old lock statement waited 1.85 ms for holders idle
  in their transactions. The function's own overhead is about 0.25 ms per
  call (the search-path switch and plpgsql); the round trips it removes are
  worth more wherever the loop is busy. The first draft's calls ran 1.2–1.3
  ms (`dynamic/`), with writes per second and p50 within the spread of the
  static version's.
- These sessions measured base at 446 writes/s alone where the save-lock
  section measured head at 767: the container differs between sessions, so
  compare within a table, not across sections.

### Not done

- The append function's queries are planned with custom plans for the first
  five calls on a connection, as named statements are; a database whose log
  tables are empty at the sixth call still gets index probes, from the `SET`
  clauses.
- The append's lock-order mutation survives because, with sequential scans
  off, the lock is an index scan of the primary key and returns ids in order
  anyway. If the planner settings were dropped, the `ORDER BY` would matter
  again, and no test of the append alone would notice its removal.

## Completions feed empty read (2026-12-23)

[The hypothesis, tested](#the-hypothesis-tested-which-empty-read-walks-the-history)
found that a caught-up read of a queue's completions feed walks the queue's
whole history: 350,268 buffers and 109 ms at 50,000 items for a read that
returns nothing, against 17 buffers for the open feed. It left the fix, "a
plan that starts from the edges above the bookmark", undone. This section
does it. Measured at 71d3845 ("head") against 1582bdb ("base", a worktree),
interleaved run by run, 2 reps. Raw rows: `results/completions/`
(`campaign.sh` runs everything, `ana.py` writes `ana.md`).

### Why the read walked the history

The completions feed, as `specification-sql.ts` writes it for a caught-up
bookmark B:

```
SELECT f2.hash, f3.hash, sort(array[f2.fact_id, f3.fact_id], 'desc') AS bookmark
FROM fact f1
JOIN edge e1 ON e1.predecessor_fact_id = f1.fact_id AND e1.role_id = $3     -- queue -> item
JOIN fact f2 ON f2.fact_id = e1.successor_fact_id
JOIN edge e2 ON e2.predecessor_fact_id = f2.fact_id AND e2.role_id = $4     -- item -> completion
JOIN fact f3 ON f3.fact_id = e2.successor_fact_id
WHERE f1.fact_type_id = $1 AND f1.hash = $2
  AND e2.successor_fact_id >= $7                                            -- the #206 bound, B
  AND sort(array[f2.fact_id, f3.fact_id], 'desc') > $5
ORDER BY bookmark LIMIT $6
```

The feed read pins the written join order (`join_collapse_limit = 1`). The
bound applies to the completion, the fact that carries the tuple's largest
id, but the completion's edge is the last join. `EXPLAIN (ANALYZE,
BUFFERS)` at 50,000 items: an index scan of `ix_predecessor` returns all
50,000 items of the queue, each costs a `fact_pkey` lookup (200,000
buffers) and an `ix_predecessor` probe of its completion edge with the
bound in the index condition (150,000 buffers), and every probe finds
nothing. **The bound restricts the last hop, not the walk to it.** The open
feed's bound lands on its first edge (`e1.successor_fact_id >= $7` in the
`ix_predecessor` scan under the queue), so its empty read scans nothing: 3
index buffers, 0.06 ms. No index orders a queue's items by their
completion's id, so the written order cannot be bounded; the walk has to
start somewhere else.

### The change

`sqlFromFeed` now also writes a feed **newest first** when the bookmark
bound falls on an edge other than the first (ids validated, one carrier
output): the givens (one row each, pinned by hash), then the anchor edge,
whose bound is the leading column of an edge index (`ix_successor` for
`successor_fact_id`), then each remaining edge as a probe from what is
known, then the facts on the edge columns that carry their ids. For the
completions feed:

```
FROM fact f1
JOIN edge e2 ON e2.role_id = $4                                             -- completions past B: ix_successor range
CROSS JOIN LATERAL (SELECT e1.predecessor_fact_id, e1.successor_fact_id
                    FROM edge e1
                    WHERE e1.predecessor_fact_id = f1.fact_id               -- is the item in this queue?
                      AND e1.successor_fact_id = e2.predecessor_fact_id
                      AND e1.role_id = $3 OFFSET 0) e1
JOIN fact f2 ON f2.fact_id = e2.predecessor_fact_id
JOIN fact f3 ON f3.fact_id = e2.successor_fact_id
WHERE …unchanged…
```

- **Same rows.** It names the same relations, each once, with the written
  statement's WHERE clause, ordering and parameters, and every join is
  inner, so it returns the same rows for every bookmark; only the order
  Postgres walks them in differs.
- **Probes, not walks.** A remaining edge is a `LATERAL` subquery Postgres
  may not flatten (`OFFSET 0`), so every known end is an index condition.
  Written as a plain join, a generic plan over a freshly loaded table
  looked the edge back to the queue up by the queue alone and compared the
  item afterwards, which reads every item again (441 buffers at 1,000
  items, caught by the plan test below on a fresh database): an index path
  naming fewer outer relations wins a tie on cost.
- **Planner settings.** A generic plan prices `successor_fact_id >= $7` at
  a third of the edge table. Against that it hashed the queue's whole item
  edge (126,000 rows) and its cost passed `jit_above_cost`, so a 12-buffer
  read spent 10–25 ms compiling itself at `random_page_cost` 4. The
  newest-first transaction sets `enable_hashjoin`, `enable_mergejoin` and
  `jit` off (`set_config(…, true)`, one statement beside the collapse
  limits).
- **When.** Newest first reads every edge past the bookmark in the whole
  store and probes those of the anchor's role; the written order reads the
  instance's history. `PostgresStore.feed` reads newest first when the
  bookmark is within `NEWEST_FIRST_WINDOW` = 1,000 fact ids of the
  high-water mark it already reads (#326), and in the written order
  otherwise, as before. Without a high-water mark (a given not stored) it
  keeps the written order.

Which shapes it touches: any feed whose largest-id output is reached past
the first edge. Of the load shapes, the queue's completions feed and
siteLivePosts' deletions feed (site → post → deletion); sitePosts,
postComments and both open/live feeds bound their first edge and are
unchanged (same statement text, same plan). A reader far behind, and every
catch-up page but the last few, still uses the written order.

### Plans by distance from the head

`newest-first.ts` (`plans.csv`): each order prepared and run as the store
runs it, `EXPLAIN (ANALYZE, BUFFERS)`, median of 7, bookmark = high-water
mark − gap, on the queue seed (352k facts, the newest 100k being the
50,000-item queues' items and completions).

| feed | instance | gap | written: ms / buffers | newest first: ms / buffers | rows |
|---|---|---|---|---|---|
| completions | 100 items | 0 | 0.55 / 709 | 0.21 / 12 | 0 |
| completions | 100 items | 100 | 0.61 / 709 | 0.41 / 312 | 0 |
| completions | 100 items | 1,000 | 0.51 / 714 | 1.57 / 2,482 | 1 |
| completions | 100 items | 10,000 | 0.57 / 746 | 9.55 / 16,315 | 9 |
| completions | 1000 items | 0 | 3.84 / 7,014 | 0.23 / 12 | 0 |
| completions | 1000 items | 100 | 3.59 / 7,019 | 0.39 / 321 | 1 |
| completions | 1000 items | 1,000 | 3.35 / 7,043 | 1.56 / 2,530 | 7 |
| completions | 1000 items | 10,000 | 3.69 / 7,243 | 9.29 / 16,699 | 57 |
| completions | 10000 items | 0 | 28.02 / 70,052 | 0.24 / 12 | 0 |
| completions | 10000 items | 100 | 29.12 / 70,065 | 0.41 / 337 | 3 |
| completions | 10000 items | 1,000 | 29.35 / 70,265 | 2.03 / 2,898 | 53 |
| completions | 10000 items | 10,000 | 30.10 / 71,649 | 12.07 / 19,435 | 100 |
| completions | 50000 items | 0 | 120.31 / 350,259 | 0.17 / 12 | 0 |
| completions | 50000 items | 100 | 133.72 / 350,428 | 0.69 / 649 | 42 |
| completions | 50000 items | 1,000 | 117.25 / 351,400 | 3.23 / 4,754 | 100 |
| completions | 50000 items | 10,000 | 119.88 / 358,496 | 20.32 / 32,715 | 100 |
| deletions (siteLivePosts) | 3228 posts | 0 | 10.10 / 22,618 | 0.10 / 3 | 0 |
| deletions (siteLivePosts) | 3228 posts | 100 | 9.42 / 22,618 | 0.11 / 3 | 0 |
| deletions (siteLivePosts) | 3228 posts | 1,000 | 9.25 / 22,618 | 0.10 / 7 | 0 |
| deletions (siteLivePosts) | 3228 posts | 10,000 | 9.55 / 22,618 | 0.36 / 54 | 0 |
| deletions (siteLivePosts) | 22 posts | 0 | 0.21 / 163 | 0.11 / 3 | 0 |
| deletions (siteLivePosts) | 22 posts | 100 | 0.18 / 163 | 0.07 / 3 | 0 |
| deletions (siteLivePosts) | 22 posts | 1,000 | 0.14 / 163 | 0.10 / 7 | 0 |
| deletions (siteLivePosts) | 22 posts | 10,000 | 0.17 / 163 | 0.33 / 54 | 0 |
| deletions (siteLivePosts) | 4 posts | 0 | 0.07 / 37 | 0.08 / 3 | 0 |
| deletions (siteLivePosts) | 4 posts | 100 | 0.09 / 37 | 0.12 / 3 | 0 |
| deletions (siteLivePosts) | 4 posts | 1,000 | 0.09 / 37 | 0.14 / 7 | 0 |
| deletions (siteLivePosts) | 4 posts | 10,000 | 0.06 / 37 | 0.25 / 54 | 0 |

- **Caught up (gap 0):** 12 buffers at every queue size, against 709 /
  7,014 / 70,052 / 350,259. The deletions feed of the largest site (3,228
  posts) falls from 22,618 buffers to 3.
- **Newest first grows with the gap, the written order with the history.**
  What it pays is a probe per edge of the anchor's role past the bookmark:
  here the gap is all queue items and completions, so about 2.5–4.8
  buffers per fact; with blog facts in the gap (the deletions rows), 7
  buffers at 1,000 and 54 at 10,000.
- **The window's worst case.** At gap 1,000, a 100-item queue costs 1.6 ms
  newest first against 0.5 ms written; the crossover for that queue is
  near a gap of 150 when every fact in the gap is a completion. Beyond
  1,000 the store keeps the written order.

### One read at a time, through `PostgresStore.feed`

`queue-bench.ts --mechanism fallback`, base → head, means of 2 reps; hold is
the time pooled connections are checked out (the high-water-mark read and
the feed's transaction):

| history | feed | read | wall ms | hold ms | checkouts | Postgres CPU ms | statement ms | buffers |
|---|---|---|---|---|---|---|---|---|
| 100 | completions | caught up, empty | 2.42 → 2.42 | 2.23 → 2.20 | 2 → 2 | 1.19 → 1.05 | 0.524 → 0.116 | 718 → 21 |
| 100 | open | caught up, empty | 1.51 → 1.53 | 1.32 → 1.34 | 2 → 2 | 0.66 → 0.64 | 0.079 → 0.080 | 17 → 17 |
| 1,000 | completions | caught up, empty | 4.87 → 1.92 | 4.67 → 1.73 | 2 → 2 | 3.78 → 0.96 | 3.167 → 0.108 | 7,023 → 21 |
| 1,000 | open | caught up, empty | 0.96 → 1.27 | 0.85 → 1.13 | 2 → 2 | 0.45 → 0.57 | 0.053 → 0.070 | 17 → 17 |
| 10,000 | completions | caught up, empty | 31.02 → 1.67 | 30.68 → 1.51 | 2 → 2 | 29.05 → 0.93 | 28.125 → 0.102 | 70,061 → 21 |
| 10,000 | open | caught up, empty | 1.27 → 1.19 | 1.14 → 1.05 | 2 → 2 | 0.59 → 0.54 | 0.073 → 0.069 | 17 → 17 |
| 50,000 | completions | caught up, empty | 107.58 → 1.72 | 107.27 → 1.57 | 2 → 2 | 105.62 → 0.91 | 104.835 → 0.106 | 350,268 → 21 |
| 50,000 | completions | new reader, all 501 pages | 81,908.76 → 82,549.17 | 81,726.84 → 82,337.94 | 1,002 → 1,002 | 80,555.00 → 81,140.00 | 80,359.772 → 80,882.197 | 225,586,769 → 224,539,728 |
| 50,000 | open | caught up, empty | 1.36 → 1.07 | 1.22 → 0.96 | 2 → 2 | 0.65 → 0.50 | 0.077 → 0.060 | 17 → 17 |

The completions feed's caught-up read now costs what the open feed's does,
at every history: 21 buffers (4 for the high-water mark, 12–17 for the
statement), about 1.5–2.2 ms of connection hold and 0.9–1.05 ms of
Postgres CPU, most of it round trips (statement time 0.10–0.12 ms). One
more statement per read (8 against 7: the planner settings). Reads from the
empty bookmark and a new reader's catch-up are unchanged (80–85 s for
501 pages, 1,002 checkouts, at 50,000 items): each page's bookmark is far
behind the head, so it keeps the written order, which walks the history.

### Workers polling queues

`queue-worker.ts` through HTTP, the protocol of [Workers polling
queues](#workers-polling-queues-queue-workerts): two queues, 5 workers each
polling both feeds every 5 minutes (compressed 150×), 30 s measured, 2
reps. The fallback in base and head; in head also the cost trigger with the
watermark cache (after a 30 s settle) and the forced log with the cache.
Per request is one GET of one feed's page:

| writes / queue | history | fallback checkouts / req | hold ms / req | hold ms / poll | Postgres CPU ms / req | buffers / req | poll p50 ms | cost trigger + cache: checkouts / hold ms per req | logs ready |
|---|---|---|---|---|---|---|---|---|---|
| 1/h | 100 | 2.00 → 2.00 | 3.4 → 3.23 | 6.7 → 6.5 | 1.7 → 1.52 | 394 → 29 | 5.4 → 5.5 | 0.138 / 0.18 | 4, 4 |
| 1/h | 1,000 | 2.00 → 2.00 | 6.1 → 3.11 | 12.2 → 6.2 | 4.4 → 1.49 | 3,684 → 29 | 9.4 → 5.1 | 0.138 / 0.17 | 4, 4 |
| 1/h | 10,000 | 2.00 → 2.00 | 17.9 → 2.90 | 35.9 → 5.8 | 16.1 → 1.36 | 36,394 → 29 | 29.1 → 4.8 | 0.138 / 0.18 | 4, 4 |
| 1/h | 50,000 | 1.67 → 2.00 | 50.8 → 3.09 | 101.7 → 6.2 | 49.2 → 1.49 | 151,015 → 30 | 101.4 → 5.2 | 0.114 / 0.14 | 4, 4 |
| 1/day | 10,000 | 2.00 → 2.00 | 17.4 → 3.08 | 34.8 → 6.2 | 15.5 → 1.39 | 35,039 → 19 | 14.6 → 5.3 | 0.000 / 0.00 | 4, 4 |
| 1/day | 50,000 | 1.51 → 2.00 | 42.2 → 3.04 | 84.4 → 6.1 | 40.8 → 1.36 | 132,000 → 21 | 14.4 → 5.0 | 0.000 / 0.00 | 4, 4 |
| 1/min | 10,000 | 1.91 → 1.68 | 18.3 → 2.14 | 36.6 → 4.3 | 18.1 → 2.40 | 37,530 → 110 | 29.9 → 4.0 | 0.485 / 0.53 | 4, 4 |
| 1/min | 50,000 | 1.69 → 1.74 | 52.5 → 2.36 | 104.9 → 4.7 | 52.4 → 2.50 | 151,767 → 112 | 101.0 → 4.1 | 0.424 / 0.51 | 4, 4 |

Fallback figures are base → head; the cost trigger's are head's. A poll is two requests, one per feed.

- **The fallback's cost no longer grows with the history.** A caught-up
  worker's poll holds connections about 6 ms at every history from 100 to
  50,000 items (6.7 / 12.2 / 35.9 / 101.7 ms before at 1/h), at about 1.4–1.5
  ms of Postgres CPU per request and 19–30 buffers. Poll p50 is 5 ms
  everywhere (101 ms before at 50,000). At 1/min the fallback holds 2.1–2.4
  ms per request, below the 1/h rows, because more of its requests are
  drain pages of a queue that had work.
- **Per worker-hour** at the real period (12 polls, 24 requests), writes
  1/day: the fallback now holds connections 24 × 3.05 ≈ 73 ms at 10,000 and
  at 50,000 items (0.42 s and 1.0 s before) in 48 checkouts, and costs about
  33 ms of Postgres CPU (0.37 s and 0.98 s before). A log holds about 23 ms
  (24 × 0.95 ms, from [After #385](#queue-workers); not rerun here); the
  cache none.
- **The log with the cache is unchanged** (0.14–0.18 ms and 0.12–0.14
  checkouts per request at 1/h, 0 at 1/day, about 0.5 at 1/min), as
  expected: the change is to the fallback's statement only. The fallback's
  checkouts stay at 2 per request (the high-water-mark read and the feed's
  transaction); at 50,000 items they no longer fall to 1.5–1.7, because the
  reads no longer last long enough to overlap and merge in flight.
- **The cost trigger still logged all four instances** (2 queues × 2 feeds)
  in every run, every history and write rate. It now does so on a smaller
  observed saving (about 3 ms per read instead of 17–50 at 10,000–50,000),
  against an init estimate that is now far too low; see the next section.

### Revised threshold

The rule in [Revised decision rule](#revised-decision-rule) prices an
instance in connection time: it pays when r · (f − l) > w · c_w, with f and
l its fallback and log hold per read and c_w ≈ 1.3–2.0 ms the connection
time a landing write adds to its save. With f = 17–49 ms for the
completions feed at 10,000–50,000 items, that gave **r ≥ 0.04–0.12 w**.

After the fix f is the same at every history: 2.9–3.2 ms per request
through HTTP (1.5–2.2 ms at the store), and the completions feed no longer
differs from the open feed or from the blog shapes.

- **Log without the cache** (l ≈ 0.95–1.1 ms): r ≥ 1.3 / (3.2 − 0.95) to
  2.0 / (2.9 − 1.1), **r ≥ 0.6–1.1 w**.
- **Log with the cache**, caught-up pollers (l ≈ 0 between landing writes,
  0.14–0.18 ms per request at 1/h): **r ≥ 0.4–0.7 w**.
- **CPU**: the fallback's read costs 1.36–1.52 ms of Postgres CPU per
  request through HTTP and the log with the cache 0.28–0.46 ms, so s ≈
  1.0–1.2 ms per read with the cache (about 0.5 without it, as for the blog
  shapes); with a ≈ 0.5–1.0 ms per landing write, r ≥ 0.4–1.0 w with the
  cache and 1–2 w without, instead of the 17–49 ms saving that made any
  read rate pay.
- **The init now dominates.** The completions backfill still walks the
  history (46 ms, 49 ms, 345 ms and 2.2 s at 100, 1,000, 10,000 and 50,000
  items; the backfill is unchanged), while a read saves about 3 ms of
  connection time with the cache. An instance repays its init after about
  15, 16, 115 and 730 reads in connection time (about 45, 45, 300 and 2,000
  in CPU, taking the init's CPU as about its wall time), against about 20
  at every size before. The five workers of a queue read each of its feeds
  60 times an hour, so at 50,000 items the log repays its init in about 12
  hours of connection time, twice the trigger's 6 h horizon; at 10,000
  items in about 2 hours; a single worker (12 reads an hour) at 10,000
  items in about 10 hours.

**Is the log still worth it for queue completions?** For connection count,
yes where the cache answers: it takes a caught-up poll from 2 checkouts and
3 ms per feed to none, and that is the whole of the remaining saving for
pollers. The saving is now about 3 ms per read instead of 17–50, so it pays
at about **r ≥ 0.4–0.7 w** with the cache (0.6–1.1 w without), the blog
shapes' ratio, and only once the reads in the horizon repay an init that
grows with the history: about 700 reads at 50,000 items, 115 at 10,000. For
CPU without the cache it is marginal (≈ 0.5 ms per read, r ≥ 1–2 w). A
queue with few workers and a long history is now better left on the
fallback, which no longer punishes it.

The trigger does not yet know this. Before an instance has been
initialized it estimates the init as `initReadRatio · f̂` = 20 × 3 ms ≈ 60
ms, which was within 5% for the completions feed when its read walked the
history and is now 35× low at 50,000 items, as it already was 3–4× low for
the open feed. It logged both feeds in every cell above, including the
50,000-item queues, whose reads save about 1.1 s of connection time per 6
h horizon against a 2.2 s init: by its own rule it should have left those
completions feeds on the fallback. The measured init replaces the estimate
only after the first initialization, so the first one is always taken on
the estimate. (The one-worker rows were not rerun.)

### Tests

- `integration-test/jinaga-test/feed-newest-first.test.js`, "reads a
  caught-up completions feed without walking the queue's history": reads
  the completions feed to its end and once more caught up through
  `PostgresStore.feed` on a recording pool, then replays that statement
  with the settings the store's transaction carried, as a generic plan,
  under `EXPLAIN (ANALYZE, BUFFERS)`, at 1,000 and 4,000 items. It asserts
  the largest join node produces at most 10 rows and the read touches at
  most 100 buffers. **Before** (1582bdb's build): fails, 1,000 and 4,000
  rows, 5,466 and 21,877 buffers. **After**: passes, 1 row, 15–18 buffers
  at both sizes. Other test files save into the same database, so a read
  during which more than 100 facts were saved is taken again (at most 10
  times).
- Same file, "returns the same rows as the written order from every
  bookmark": two queues with interleaved items, completions out of order
  and some items never completed, plus four blog shapes (two and three
  outputs, negative conditions, a feed read back from a title). From every
  tuple bookmark and every position at and just before each fact the test
  saved, at limits 3 and 100, newest first, the written order and
  `PostgresStore.feed` return the same rows.
- `test/postgres/bookmarkIndexSqlSpec.ts`: newest first is offered only
  where the bound is past the first edge, ids are validated and a bookmark
  is given, and names exactly the written statement's relations and WHERE
  clause.
- `npm run build`, `npm test`; the whole `integration-test/jinaga-test`
  suite on a fresh database with the `alt` schema (42 suites, 339 tests);
  the feed-log, stream-wake, save-commit-order, schema-check and
  feed-newest-first suites 5 runs in a row (56 tests each).

### Not done

- **The window is a constant.** 1,000 fact ids caps newest first's worst
  case at about 1 ms over the written order (a 100-item queue with a gap
  made entirely of completions: 1.6 against 0.5 ms), but a deployment whose
  pollers see more than 1,000 facts saved between polls (3.3 facts/s at a
  five-minute period) keeps the written order and the history walk. What
  newest first costs depends on how many edges of the anchor's role are in
  the gap, which the store does not know before it reads; with blog facts
  in the gap it stayed under 0.4 ms at 10,000.
- **A new reader still walks the history on every page.** Catching up on
  the completions feed of a 50,000-item queue through the fallback still
  takes 501 pages (1,002 checkouts) and 82 s: each page's bookmark is far
  from the head.
  Bounding those pages needs an index that orders a queue's items by their
  completion, or the log.
- **Only one carrier, ids validated.** A database whose
  `ck_edge_successor_after_predecessor` is not validated, and a feed with
  several outputs that each carry the bound, keep the UNION of branches in
  the written order.
- **The trigger's init estimate** (above) is not changed here; it now
  underestimates both of a queue's feeds.
- **`jit` needs PostgreSQL 11.** The newest-first settings set it; on an
  older server `set_config('jit', …)` fails. The server already needs 12
  for `plan_cache_mode` unless `feedStatements` is `"unnamed"`.
- **Not rerun:** the blog matrix (only siteLivePosts' deletions feed
  changes there, and only for readers within the window: 163 → 3 buffers
  on a median site); the one-worker trigger rows; the rate sweep.

## Feed-log setup cost (2026-12-23)

[Completions feed empty read](#completions-feed-empty-read-2026-12-23) left
the trigger estimating a log's init, before it had measured one, as
`max(10, 20·f̂)`, f̂ the instance's observed fallback read. Since that change a
caught-up read costs about 3 ms of connection time at any history, while a
backfill still appends the feed's whole history, so the estimate was 60 ms
for an init of 2.4 s. This section measures what an init costs, finds an
estimate the trigger can compute before the log exists, puts it in the
trigger, and remeasures the decision. Code at d58556f; raw rows in
`results/init-cost/`.

### What an init costs

`init-cost.ts` initializes each of 35 feed instances once per repetition
through `PostgresFeedLog.force` and reads the init's connection time by part
from the new `stats().lastInit` (`initialize` now meters every checkout it
makes). The instances (`init-cost-seed.sh`, template `loadtest_initcost`,
582k facts): both feeds of all-completed queues of 100 to 100,000 items
(completions: N tuples; open: none, after a walk of N items) and of all-open
queues of 1,000 to 50,000 (the reverse); sitePosts and both siteLivePosts
feeds of sites with 22 to 50,000 posts (10% deleted); postComments of posts
with 6 to 10,000 comments. Each repetition starts from a fresh copy of the
template, prewarmed (`pg_prewarm`), in a shuffled order; idle, and beside 4
closed-loop readers of the blog seed's feeds on a second store with no log
(about 700 reads/s). 3 repetitions each, 210 inits.

| feed | tuples | statements | connection ms | snapshot | append | probe count ms | 20·f̂ |
|---|---|---|---|---|---|---|---|
| queue completions, 100 items | 100 | 1 | 12.1 | 5.1 | 4.3 | 2.4 | 75 |
| queue completions, 1,000 | 1,000 | 1 | 38.6 | 17.6 | 18.1 | 9.0 | 79 |
| queue completions, 10,000 | 10,000 | 2 | 298 | 125 | 169 | 36.2 | 85 |
| queue completions, 50,000 | 50,000 | 6 | 2,447 | 1,366 | 1,077 | 168 | 95 |
| queue completions, 100,000 | 100,000 | 11 | **6,136** | **4,065** | 2,067 | 298 | 172 |
| queue open (all done), 10,000 | 0 | 1 | 53.8 | 50.4 | 0 | 34.0 | 66 |
| queue open (all done), 100,000 | 0 | 1 | 345 | 341 | 0 | 279 | 65 |
| queue open (all open), 50,000 | 50,000 | 6 | 1,927 | 621 | 1,303 | 98.4 | 71 |
| queue completions (all open), 50,000 | 0 | 1 | 122 | 119 | 0 | 104 | 84 |
| sitePosts, 22 posts | 22 | 1 | 9.8 | 3.8 | 3.0 | 1.2 | 123 |
| sitePosts, 3,228 | 3,228 | 1 | 77.6 | 16.3 | 58.3 | 5.4 | 62 |
| sitePosts, 50,000 | 50,000 | 6 | 1,615 | 473 | 1,138 | 60.9 | 68 |
| siteLivePosts live, 50,000 | 45,033 | 5 | 1,651 | 652 | 996 | 130 | 74 |
| siteLivePosts deletions, 50,000 | 4,967 | 1 | 231 | 146 | 80.6 | 101 | 88 |
| postComments, 10,000 | 10,000 | 2 | 264 | 46.5 | 214 | 13.9 | 61 |

Idle means of 3; every row, both loads, is in `ana-init.md`. Connection ms
is what the init's checkouts held; wall time is within 2% of it at the
median (1.87× at most, one small init that waited for the pool under load).
Snapshot is the backfill's transaction, append the one
`jinaga_feed_log_append` call; the rest (the instance row, the shape count,
marking it ready) is 3–8 ms.

- **Two parts, neither bounded by the read.** The append costs about 20 µs
  per tuple (fit 1.6 + 0.0197·N ms, median error ×1.14). The snapshot walks
  what the feed's written join order walks, once per backfill statement of
  10,000 rows: for the completions feed every statement walks every item
  (its bookmark bound is on the last join), so at 100,000 items 11
  statements take 4.1 s of the 6.1. A feed that appends nothing but walks a
  long history (the open feed of a finished queue) costs its walk alone:
  345 ms at 100,000 items.
- **Fit.** Over all 210 inits, weighted by 1/cost: connection ms ≈
  8.3 + 0.0216·N_tuples + 0.0033·N_walked·statements (median ×1.15, 99%
  within 2×), N_walked the rows the first join returns (the queue's items,
  the site's posts, the post's comments). With the probe's count time T in
  place of the walk: **≈ 5.8 + 0.0232·N + 1.07·T·(⌊N/10⁴⌋ + 1)** (median
  ×1.12, 99% within 2×, worst ×4.4: an 8 ms init that took 34 ms once,
  in its fixed part). Load raises the walk 10–35% and leaves the append
  alone.
- **Under read load** the same fit holds (100% of inits within 2×, worst
  ×1.86). Postgres CPU per init is about its connection time idle; under
  load the cluster's CPU includes the readers' and is not attributable.

### What the trigger can know before the log exists

Each candidate was run just before each init, against the same instance:

| estimator | its cost | median error | worst | within 2× (idle / load) |
|---|---|---|---|---|
| `max(10, 20·f̂)` (before) | none | ×4.8 | ×85 (under) | 25% / 28% |
| `EXPLAIN` of the backfill without a limit: planner rows, a + b·rows | 1.4 ms planning | ×8.9 | ×1,038 (under) | 23% / 22% |
| count of the feed's tuples N: a + b·N | the count | ×1.4 | ×65 (under) | 66% / 63% |
| **count N in T ms: 6 + 0.023·N + 1.1·T·(⌊N/10⁴⌋ + 1)** | **the count, once** | **×1.12** | ×4.3 (under) / ×1.9 (over) | **98% / 100%** |

- **Planner rows** are 1 for every feed: the given is pinned by hash, and the
  planner prices each join at the edge table's average fan-out, not this
  given's. Rejected.
- **The reader's bookmark and the high-water mark** say where the feed's
  newest tuple is, not how many there are; a worker that starts caught up
  shows no page of the history at all. Rejected.
- **A learned per-shape coefficient** of the old kind, init ÷ f̂, ranges from
  3 to 710 within the completions shape (100 to 100,000 items), because f̂
  no longer grows with the history. A per-tuple coefficient still needs N.
  Rejected.
- **The count alone** misses the walk: the open feed of a finished queue
  appends nothing and walks everything.
- **The count and its time** (chosen): `sqlFromFeed` now also writes
  `count`, `SELECT count(*)` over the feed's joins and conditions with no
  bookmark filter, ordering or limit. Under the backfill's join order it
  walks what one backfill statement walks and sorts nothing, so its time T
  stands for one statement's walk. Its cost is T: 0.9–320 ms here; 4–6% of
  the init of a feed that appends 10,000 tuples or more, 10–25% of a small
  one's, 40–90% of one that walks a long history to append few (it is the
  same walk). It runs once per instance.

### The change

- **`DemandTracker`** (`demand.ts`). An instance is initialized only once
  its init cost is known: measured, after an earlier init, or probed. The
  probe's estimate is `initCostMs + initTupleMs·N + initScanRatio·T·(⌊N /
  10,000⌋ + 1)`, defaults 6, 0.023 and 1.1, the fit rounded (98% / 100% of
  inits within 2×, idle / under load). `wantsProbe` asks for one probe per
  instance, when its net saving first exceeds `initCostMs`, the least an
  init can cost. A count that runs past `probeTimeoutMs` (5,000; every count
  measured took at most 320 ms) is stopped, and the instance's init is then
  taken as at least what that walk costs, `initCostMs + initScanRatio ·
  5,000`. `initReadRatio` is gone, and a configuration that sets it is
  refused. An instance whose init cost is not known adds nothing to its
  shape's surplus (`shapePays`).
- **`PostgresFeedLog.probe`** (`feed-log.ts`) runs `count` in a read-only
  transaction with the backfill's join order (`join_collapse_limit` and
  `from_collapse_limit` 1) and the timeout, set in one statement, on a
  pooled connection, after the read that asked for it; the read is not
  delayed. A probe that fails for another reason records nothing, so a
  later read probes again. `stats()` reports `probes`, `probesExceeded`,
  `probeMsTotal` and, per instance, `initCostKnown`.
- **After an init** the trigger records the connection time the init's
  checkouts held (`lastInit.connectionMs`), not its wall time from start to
  ready, so an init that waited for the pool is not charged for the wait.
  A re-initialization after an eviction uses it.
- **Unchanged:** the 6 h horizon, 1 ms per landing write, the read
  pricing, the shape term and eviction. The remeasurement below gave no
  reason to change them.

### The decision, remeasured

`decision.sh`: the queue-worker protocol of [Workers polling
queues](#workers-polling-queues-1) (two all-completed queues, workers polling
both feeds every 5 minutes compressed 150×, a producer at 1 item per hour per
queue, 30 s measured) for 100 to 50,000 items and 1, 5, 20 and 50 workers per
queue, one run per mechanism: the fallback; the log forced, with the cache,
whose instances report their measured init; and the cost trigger with the
cache after 200 s of settling (1.5 compressed horizons, so the decayed counts
reach 77% of steady state). With `BASE` a worktree of 6a4566e, its trigger
ran the 5-worker cells too. `ana.py` → `ana-decision.md`.

**After the fact**, per feed instance and horizon: a log saves K · 72 ·
(f − l) − landing writes · 1 ms against an init it pays once, with f the
store's fallback read (the trigger's per-instance measure; the pool's hold per
request, both feeds' mean, agrees within its spread), l the log's hold per
request with the cache, and the init measured in the forced run.

| history | workers | feed | fallback read ms | init ms | saved per horizon ms | after the fact | probe trigger | its estimate | trigger at 6a4566e |
|---|---|---|---|---|---|---|---|---|---|
| 100 | 1–50 | both | 5–17 | 8–23 | 356–59,466 | pays | logged | 9–28 | logged (K = 5) |
| 1,000 | 1–50 | both | 4.5–10 | 15–64 | 332–27,204 | pays | logged | 20–61 | logged (K = 5) |
| 10,000 | 1 | completions | 4.31 | 361 | 296 | **does not pay** | **not logged** | 327 | – |
| 10,000 | 1 | open | 4.66 | 58 | 314 | pays | logged | 77 | – |
| 10,000 | 5 | completions | 7.32 | 332 | 2,568 | pays | logged | 347 | logged |
| 10,000 | 5 | open | 3.94 | 53 | 1,345 | pays | logged | 99 | logged |
| 10,000 | 20, 50 | both | 3.6–6.9 | 57–434 | 5,765–20,640 | pays | logged | 69–421 | – |
| 50,000 | 1 | completions | 4.04 | 2,657 | 277 | **does not pay** | **not logged** | 2,576 | – |
| 50,000 | 1 | open | 2.52 | 202 | 161 | **does not pay** | **not logged** | 240 | – |
| 50,000 | 5 | completions | 3.56 | 2,728 | 1,217 | **does not pay** | **not logged** | 2,369 | **logged** |
| 50,000 | 5 | open | 3.76 | 240 | 1,283 | pays | logged | 264 | logged |
| 50,000 | 20 | completions | 3.49 | 2,364 | 4,896 | pays | not logged † | 3,311 | – |
| 50,000 | 20 | open | 3.38 | 230 | 4,731 | pays | logged | 215 | – |
| 50,000 | 50 | completions | 3.54 | 2,253 | 12,738 | pays | logged | 2,251 | – |
| 50,000 | 50 | open | 2.47 | 205 | 8,880 | pays | logged | 273 | – |

Per-cell rows are in `ana-decision.md`. The fallback reads of the 100- and
1,000-item rows are the few made before the log was ready, while the server
warmed, and run high; those cells pay by 10× or more either way.

- **The trigger now agrees with the comparison in 31 of 32 feed-cells.** It
  leaves on the fallback what a log would not repay within a horizon: the
  completions feed of a 10,000-item queue with one worker, of a 50,000-item
  queue with up to 5 (by 2.2–9.6×), and the open feed of a 50,000-item queue
  with one (161 ms saved against a 202 ms init). The trigger at 6a4566e
  logged all four instances at 50,000 items and 5 workers, as in [Workers
  polling queues](#workers-polling-queues-1).
- **†, the one disagreement, is the settle, not the estimate.** At 50,000
  items and 20 workers each completions instance had 847–965 decayed reads of
  the 1,440 it reaches at steady state; scaled up, its net (≈ 4,100 ms)
  passes the estimate of one queue (2,561) and about matches the other's
  (4,061, which the probe overestimated 1.7×: four probes ran at once beside
  40 workers' reads).
- **What the probes cost**, 4 instances per cell: 12–20 ms at 100 items,
  40–49 at 1,000, 170–220 at 10,000, 730–1,200 at 50,000 (180–300 ms per
  instance, against an init of 2.3–2.7 s for completions and about 0.2 s for
  the open feed). Where the trigger leaves a long history alone, that is the
  whole price of knowing: at 50,000 items and one worker 856 ms, about one
  horizon of what those reads would have saved, paid once per instance in
  the life of the process.
- **Estimate against the init it stood for**, where both were measured in the
  same cell: 0.87–1.4× for completions (one queue's 1.7× above aside) and
  0.93–1.9× for the open feed, whose small inits carry the fixed part.

**The blog matrix** (`matrix.sh`, the cells of `results/cost-trigger/`, one
run each, the trigger of this change against 6a4566e's in the same session):

| R | W | reads/s: probe / 6a4566e | logs ready | init wall ms, summed: probe / 6a4566e | Postgres CPU ms per read |
|---|---|---|---|---|---|
| 10 | 1 | 7,602 / 8,130 | 13 / 13 | 994 / 672 | 0.121 / 0.116 |
| 10 | 16 | 8,000 / 7,839 | 13 / 13 | 1,032 / 723 | 0.118 / 0.119 |
| 100 | 1 | 10,264 / 11,034 | 66 / 66 | 15,828 / 6,291 | 0.074 / 0.069 |
| 100 | 16 | 9,580 / 9,787 | 66 / 66 | 17,976 / 8,102 | 0.114 / 0.112 |
| 500 | 1 | 15,758 / 14,098 | 114 / 114 | 44,880 / 25,551 | 0.049 / 0.052 |
| 500 | 16 | 18,543 / 18,242 | 114 / 114 | 50,596 / 29,563 | 0.061 / 0.061 |

Closed-loop readers read each instance hundreds of times a second, so every
instance repays its init (8–100 ms) in its first second either way: both
triggers logged the same 13, 66 and 114 instances. Reads per second and CPU
per read are within one run's spread (±10%). The inits' summed wall time,
from start to ready, is 1.5–2.5× higher with the probe; it includes waiting
for the pool of 20, which the probes and the inits that follow them share
with 100–500 spinning readers during warm-up. Not isolated, and not what the
trigger records since this change (the connection time the init held).

### Revised rule

Log a feed instance when, over the 6 h horizon, its reads save more than
its init and its landing writes cost:

    Σ_reads (f − l) − 1 ms · W  >  6 + 0.023 · N + 1.1 · T · (⌊N / 10⁴⌋ + 1)   ms

with f the connection time of a fallback read, l of a log read (0 from the
cache), W the writes that land in it, N its tuples and T what counting them
in the backfill's join order takes. In terms of what the backfill walks,
T ≈ 0.003 ms per row of the feed's first join (N_walked), so the right side
is about 8 + 0.022 · N + 0.0033 · N_walked · (⌊N / 10⁴⌋ + 1) ms.

For K workers polling every five minutes, each read saving about 3 ms with
the cache, the left side is about K · 216 ms, so a queue's completions feed
(N = N_walked = items) is logged from about **K ≥ 1.5 at 10,000 items, K ≥
11 at 50,000 and K ≥ 28 at 100,000**, and its open feed (N = 0, N_walked =
items) from about one worker up to 50,000 items and 1.5 at 100,000. A blog instance of a few thousand
tuples needs about 10–100 ms, a few dozen reads. The horizon, the write
cost and the read pricing are unchanged; nothing in these runs argued for
changing them. Keep a log while it saves anything; after an eviction, its
re-init is priced at what the last init held.

### Tests

- `test/feeds/feedLogDemandSpec.ts`, "does not initialize an instance on what
  its fallback reads cost, before its init cost is known": five workers poll
  every five minutes for 200 polls at 3 ms a read, through the tracker's
  existing API. **Before** (6a4566e, the test alone): fails, `logged` true,
  since net passed 20 · f̂ = 60 ms after about 30 reads. **After**: passes.
  New beside it: the poll model logs a queue iff K · 72 · (f − l) passes
  the probe's estimate, across 1–50 workers and 100–100,000 items (five
  workers log 10,000 items and not 50,000; fifty log both); an instance is
  probed once, when net first passes `initCostMs`; a count stopped at its
  timeout prices the init at the walk to it; a measured init replaces the
  estimate. The hourly-reader test now expects a 100-tuple instance (init
  about 11 ms) to be logged and a 1,000-tuple one not.
- `integration-test/jinaga-test/feed-log.test.js`, "does not log a
  long-history queue whose caught-up reads do not repay its backfill": a
  worker caught up on a 15,000-item queue's completions reads through a store
  with the default trigger until net exceeds twice 20 · f̂ and the probe has
  run; the instance must stay on the fallback, its probed init exceed net,
  and the estimate be within 3× of the init forced afterwards, whose measured
  cost the trigger then uses. **Before** (6a4566e's build): fails, the
  instance `ready`. **After**: passes. It also runs the probe's statement
  against a real database. Two existing tests change with the API: the
  demand test sets `initScanRatio` where it set `initReadRatio` and checks a
  probe ran; the one-worker queue test checks a probe ran.
- `npm run build`, `npm test`; the whole `integration-test/jinaga-test` suite
  on a fresh database (42 suites, 340 tests); the feed-log, stream-wake,
  save-commit-order, schema-check and feed-newest-first suites 5 runs in a
  row (57 tests each).

### Not done

- **The completions backfill is quadratic.** Each 10,000-row statement of a
  backfill re-walks a feed whose bookmark bound is past its first join: at
  100,000 items 11 walks take 4.1 s of a 6.1 s init. A cursor over one
  statement in the same snapshot would walk once; not changed here, so the
  estimate keeps the statement count. *Done since:* [Backfill in one
  pass](#backfill-in-one-pass-2026-12-23).
- **The probe is paid once per instance, used or not.** It is the same walk
  as one backfill statement, so it costs most of the init of a feed that
  walks a long history to append little (80% for a finished 100,000-item
  queue's open feed), and about one horizon's saving for a long history read
  by one worker. Nothing cheaper predicted the walk: the planner's rows are
  1 for every feed. Probes of several instances run at once and can inflate
  each other (1.7× once here).
- **The estimate does not follow growth.** A probe's count stands until the
  instance is initialized or its counts decay away; writes that land
  meanwhile are not added to N.
- **The trigger rows are single runs** after 1.5 compressed horizons; the
  disagreement above is a counts-not-settled effect, not rerun with a longer
  settle. The one-worker, hourly and rate-sweep scenarios were not rerun.

## Backfill in one pass (2026-12-23)

[Feed-log setup cost](#feed-log-setup-cost-2026-12-23) found a backfill
walking the feed once per 10,000-row statement: the completions feed's
bookmark bound sits on its last join, so each statement walked every item
of the queue, and at 100,000 items 11 walks took 4.1 s of a 6.1 s init. The
backfill now reads the feed in one statement, in the same snapshot, and the
trigger's estimate drops the statement count. Code at this section's commit,
against a worktree of c18ee6b; raw rows in `results/backfill-one-pass/`.

### The change

- **`sqlFromFeed` writes `backfill`** (`specification-sql.ts`): the feed's
  joins and conditions in their written order, `ORDER BY bookmark`, with no
  bookmark filter and no limit, beside `count`, which is the same `FROM` and
  `WHERE` with nothing selected but the count. The first statement of the
  paged loop differed from it only by `sort(...) > '{}'` and `LIMIT`, and
  that filter holds of every tuple (a tuple has at least one fact, and a
  non-empty array sorts after the empty one), so there is no bookmark
  predicate at all and no UNION form: the branches of the bookmark bound are
  written only for a non-empty bookmark.
- **`initialize`** (`feed-log.ts`) runs it once inside the `REPEATABLE READ
  READ ONLY` snapshot, after one `set_config` statement for the join order
  (it sent two `SET LOCAL`s), and maps the rows to tuples. Steps 1, 3 and 4
  are unchanged: the instance row commits before the snapshot, the whole
  backfill goes to one `jinaga_feed_log_append` call, deduplicated under
  the instance lock, and only then is the instance marked ready.
  `lastInit.pages` counts the snapshot's statements: 1, or 0 for a feed that
  names a type the store has never seen.
- **Why not a cursor.** Paging never bounded memory: the loop already held
  every tuple in one array until the append. A cursor in the same snapshot
  would also walk once, but would plan for its first 10% of rows
  (`cursor_tuple_fraction`) and add a round trip per 10,000 rows, for no
  memory saved while the append takes the whole backfill in one call. Peak
  memory, below, did not change.
- **Planner settings.** Only the join order is pinned. With the given pinned
  by hash the planner prices every join at a row or two, so without a limit
  it still chose nested index probes at every size; the same statement with
  hash joins, merge joins and JIT off (as reads newest first run) gave
  identical plans and buffers. The sort spills past `work_mem` (16 MB) at
  100,000 tuples: an external merge of 21 MB, 13 ms of temp I/O.

### Plans, paged → one statement

`backfill-plans.ts`: per case of `init-cost.ts` (35 instances; one seed
site), the paged loop under the backfill's settings, then `backfill` with and
without the pinned methods, each under `EXPLAIN (ANALYZE, BUFFERS)` in its
own snapshot on a prewarmed copy of `loadtest_initcost`, and the rows of each
compared. `plans/` holds the text plans of every case of 10,000 or more.

| feed | tuples | statements | shared buffers | statement ms |
|---|---|---|---|---|
| queue completions, 10,000 items | 10,000 | 2 → 1 | 180,108 → 110,052 | 119 → 58 |
| queue completions, 50,000 | 50,000 | 6 → 1 | 2,701,730 → 550,285 | 1,228 → 242 |
| queue completions, 100,000 | 100,000 | 11 → 1 | **9,906,398 → 1,100,578** | **4,474 → 572** |
| queue open (all done), 100,000 | 0 | 1 → 1 | 1,000,579 → 1,000,579 | 372 → 347 |
| queue open (all open), 50,000 | 50,000 | 6 → 1 | 1,050,899 → 350,288 | 591 → 150 |
| sitePosts, 50,000 posts | 50,000 | 6 → 1 | 600,895 → 200,280 | 413 → 96 |
| siteLivePosts live, 50,000 | 45,033 | 5 → 1 | 1,016,690 → 365,183 | 583 → 242 |
| siteLivePosts deletions, 50,000 | 4,967 | 1 → 1 | 370,149 → 370,149 | 137 → 138 |
| postComments, 10,000 | 10,000 | 2 → 1 | 40,073 → 40,060 | 29 → 30 |

- **One walk.** The one statement touches what the paged loop's first
  statement touched: 11 buffers per completed item (4 for the item's fact,
  3 for its completion's edge, 4 for the completion's fact) and 4 per post,
  plus the given. At 100,000 items that is a ninth of the paged loop's buffers.
- **Nested loops only, no sequential scan, no JIT,** in all 54 statements,
  pinned or not.
- **Same rows, same order,** for every case: all 27 feeds with a statement,
  both variants, compared tuple by tuple against the paged loop (`plans.csv`,
  column `same`), negative feeds (`NOT EXISTS`) and deletions feeds among
  them; the integration test below adds a two-output feed. No feed form had
  to keep the paged loop.

### What an init costs now

`init-cost.ts` unchanged, 210 inits per checkout (35 instances, 3
repetitions, idle and beside 4 blog readers), head and then the c18ee6b
worktree in the same session; `init.sh`, `fit.py` → `ana-init.md`.

| feed (idle, means of 3) | tuples | statements | connection ms | snapshot | append |
|---|---|---|---|---|---|
| queue completions, 1,000 | 1,000 | 1 → 1 | 40.4 → 31.5 | 17.7 → 13.2 | 19.8 → 15.7 |
| queue completions, 10,000 | 10,000 | 2 → 1 | 268 → 225 | 113 → 72.5 | 152 → 150 |
| queue completions, 50,000 | 50,000 | 6 → 1 | 2,002 → 1,129 | 1,121 → 279 | 878 → 847 |
| queue completions, 100,000 | 100,000 | 11 → 1 | **5,502 → 2,348** | **3,736 → 565** | 1,762 → 1,778 |
| queue open (all done), 100,000 | 0 | 1 → 1 | 294 → 274 | 291 → 270 | 0 |
| queue open (all open), 50,000 | 50,000 | 6 → 1 | 1,546 → 1,148 | 568 → 185 | 976 → 960 |
| sitePosts, 50,000 posts | 50,000 | 6 → 1 | 1,407 → 1,107 | 442 → 134 | 962 → 970 |
| siteLivePosts live, 50,000 | 45,033 | 5 → 1 | 1,449 → 1,066 | 558 → 182 | 888 → 881 |
| siteLivePosts deletions, 50,000 | 4,967 | 1 → 1 | 234 → 196 | 159 → 122 | 71.5 → 71.5 |
| postComments, 10,000 | 10,000 | 2 → 1 | 231 → 213 | 44.9 → 40.3 | 183 → 170 |
| sitePosts, 3,228 (seed) | 3,228 | 1 → 1 | 71.1 → 71.0 | 15.1 → 14.1 | 53.4 → 54.1 |

Every row, both loads, is in `ana-init.md`.

- **The snapshot is now one walk:** 0.39 + 1.38·T ms, T the probe's count
  of the same walk (T alone, with N beside it: 0.73 + 1.10·T + 0.0023·N, the
  N term the rows' hashes). At 100,000 completions it fell 6.6×, and the
  init 2.3× (2.4× under read load, 5,987 → 2,463).
- **The append is now the larger part** wherever the feed appends what it
  walks: 1.2 + 0.0171·N ms, three quarters of the 100,000-item init. It is
  unchanged.
- **Feeds that fit one statement are unchanged** within the spread
  (±15%; the noisiest are inits under 15 ms, which also moved before).

### The estimate, refitted

On the 210 one-statement inits, weighted by 1/cost: connection ms ≈ 4.15 +
0.0209·N + 1.098·T. Rounded, the trigger's defaults are now **initCostMs 4,
initTupleMs 0.021, initScanRatio 1.1**, and the statement count is gone:

    init ≈ 4 + 0.021 · N + 1.1 · T   ms

| estimate | inits | load | median error | worst | within 2× |
|---|---|---|---|---|---|
| before: 6 + 0.023·N + 1.1·T·(⌊N/10⁴⌋+1) | paged (c18ee6b) | idle | ×1.13 | ×23.6 under ¹ | 99% |
| before | paged (c18ee6b) | read load | ×1.15 | ×3.6 under | 98% |
| before, applied to one-statement inits | one statement | idle | ×1.19 | ×2.3 over (100,000 completions) | 97% |
| before, applied to one-statement inits | one statement | read load | ×1.27 | ×5.8 under | 93% |
| **after: 4 + 0.021·N + 1.1·T** | one statement | idle | **×1.08** | ×2.2 under | **99%** |
| **after** | one statement | read load | **×1.10** | ×7.6 under ² | **96%** |

¹ A 6-tuple init that took 64 ms once (its other two took 5 ms). ² A 3-tuple
init that took 25 ms once under load; its estimate is 7 ms. The misses
beyond 2× are all inits under 30 ms, in their fixed part. The old estimate
overstates a one-statement init by up to 2.3×, at 100,000 items.

### The decision, remeasured

`decision.sh`: the cells of [The decision,
remeasured](#the-decision-remeasured) (two all-completed queues per run,
workers polling both feeds every 5 minutes compressed 150×, a producer at 1
item per hour per queue, 30 s measured; the fallback, the log forced with the
cache, and the cost trigger with the cache after 200 s of settling) at
10,000, 50,000 and 100,000 items and 1, 5, 20 and 50 workers, one run each,
on a queue template with two queues of each size (`queue-seed.sh --sizes
10000x2,50000x2,100000x2`, database `bfq`). `ana.py` → `ana-decision.md`;
after the fact as before: a log saves K · 72 · (f − l) − landing writes ·
1 ms per horizon, against the init measured in the forced run.

| history | workers | feed | fallback read ms | init ms | saved per horizon ms | after the fact | trigger | its estimate |
|---|---|---|---|---|---|---|---|---|
| 10,000 | 1 | completions | 4.64 | 344 | 320 | does not pay | not logged † | 258 |
| 10,000 | 1 | open | 3.92 | 53 | 263 | pays | logged | 98 |
| 10,000 | 5–50 | both | 3.3–14.6 | 52–419 | 1,110–23,574 | pays | logged | 82–433 |
| 50,000 | 1 | completions | 4.42 | 1,366 | 305 | does not pay | not logged | 1,313 |
| 50,000 | 1 | open | 2.78 | 176 | 181 | pays, by 3% | **not logged** | 178 |
| 50,000 | 5 | completions | 4.65 | 1,560 | 1,602 | pays, by 3% | **not logged** | 1,303 |
| 50,000 | 5 | open | 2.79 | 204 | 923 | pays | logged | 281 |
| 50,000 | 20, 50 | both | 2.7–7.3 | 165–1,493 | 3,964–23,304 | pays | logged | 272–1,675 |
| 100,000 | 1 | completions | 4.25 | 3,199 | 292 | does not pay | not logged | 2,491 |
| 100,000 | 1 | open | 2.77 | 326 | 180 | does not pay | not logged | 346 |
| 100,000 | 5 | completions | 3.63 | 2,677 | 1,242 | does not pay | not logged | 2,409 |
| 100,000 | 5 | open | 3.35 | 322 | 1,133 | pays | logged | 399 |
| 100,000 | 20, 50 | both | 2.2–10.6 | 280–2,778 | 3,700–15,212 | pays | logged | 355–2,896 |

- **The trigger agrees with the comparison in 22 of 24 feed-cells.** The two
  it leaves on the fallback that would have paid do so by 3% (181 ms saved
  against a 176 ms init, 1,602 against 1,560): within one run's spread of
  f, and on the cautious side.
- **† At 10,000 items and one worker** the completions feed misses by 7%
  the other way (320 against 344). The trigger, which prices the init at 258,
  had not logged it within the run; projected to steady state its net (300)
  would pass that estimate, so it would log a feed that misses by 7%.
- **What changed.** A 50,000-item queue's completions feed now pays from
  between 5 and 20 workers (the init is 1.4–1.6 s, was 2.3–2.7 s); the last
  campaign's trigger logged it only at 50. At 100,000 items the init is 2.4–3.2 s and the
  feed pays at 20 workers.
- **Estimate against the init** in the same cell: 0.75–1.17× for completions
  and 1.01–2.1× for the open feed, whose small inits carry the fixed part.
- **Probes** cost 42–77 ms per instance at 10,000 items, 197–283 at 50,000
  and 267–476 at 100,000, once per instance.

### Revised rule

Log a feed instance when, over the 6 h horizon, its reads save more than
its init and its landing writes cost:

    Σ_reads (f − l) − 1 ms · W  >  4 + 0.021 · N + 1.1 · T   ms

with f the connection time of a fallback read, l of a log read (0 from the
cache), W the writes that land in it, N its tuples and T what counting them
in the backfill's join order takes. T is about 2.5 µs per row the feed walks
(N_walked: a completed queue's items, 1–2 µs a post), so the right side is
about 4 + 0.021 · N + 0.003 · N_walked ms, now linear in the history.

For K workers polling every five minutes, each read saving about 3 ms with
the cache (about K · 216 ms per horizon), a queue's completions feed (N =
N_walked = items) is logged from about **K ≥ 1.2 at 10,000 items, K ≥ 5.6
at 50,000 and K ≥ 11 at 100,000** (was 1.5, 11 and 28), and its open feed
(N = 0) from about 0.2, 0.7 and 1.3 workers. The cells above bracket these:
one worker does not repay 10,000 items, five do; five are at the edge at
50,000 and twenty clear it; five do not repay 100,000 and twenty do. The
horizon, the write cost, the read pricing, the shape term and eviction are
unchanged.

### Memory

`init-rss.ts`, a fresh process per repetition initializing the
100,000-item completions feed, RSS sampled every 5 ms:

| checkout | statements | connection ms | RSS before | peak | peak − before |
|---|---|---|---|---|---|
| c18ee6b (paged) | 11 | 5,549–6,136 | 168–171 MB | 304–309 MB | 136–137 MB |
| head (one statement) | 1 | 2,501–2,732 | 170–172 MB | 299–305 MB | 130–133 MB |

The one statement's 100,000 rows arrive as one result where the paged loop
received ten, but the loop kept every tuple until the append, and the
append's one call (its JSON and the tuples) is the peak either way.

### Tests

- `integration-test/jinaga-test/feed-log.test.js`, "feed log backfill":
  - "appends the tuples the paged backfill found, in its order, for every
    feed form": queues of 9,999, 10,000, 10,001 and 25,000 completed items
    and one of 20,002 items half completed (both feeds each), and a site of
    11,112 titled posts, every tenth deleted (its posts, its live posts with
    titles, a two-output feed with `NOT EXISTS`, and its deletions). Each
    log's tuples, by position, must equal what the paged loop, run in the
    test through `sqlFromFeed` with a limit of 10,000, returns. Passes before
    (c18ee6b's build, where the backfill is that loop) and after.
  - "walks the feed once to backfill 25,000 tuples": the store runs on the
    recording pool; the statements its init sent that read the feed must be
    one, and their buffers (`EXPLAIN (ANALYZE, BUFFERS)` of each, with its
    recorded parameters) under 1.5 times the count's. **Before** (c18ee6b's
    build): fails, 3 statements, 2.5 walks. **After**: passes, 1 statement,
    1.2 walks (the backfill also reads the outputs' hashes). Mutation: the
    paged loop put back into `initialize` fails it with 3 statements.
- `test/feeds/feedLogDemandSpec.ts`, "logs a 50,000-item queue's completions
  for ten workers, since its backfill walks the feed once": the poll model,
  3 ms reads, a probe of 50,000 tuples in 170 ms: ten workers log it and
  eight do not. **Before** (c18ee6b, the test alone): fails, ten workers do
  not log it (estimate 2,278 ms). **After**: passes (1,241 ms). Existing
  tests follow the new constants: the worked estimate, the probe threshold
  (one 3 ms read stays under `initCostMs`, two pass it) and the hourly
  reader's inits (9 and 35 ms).
- `npm run build`, `npm test`; the whole `integration-test/jinaga-test`
  suite on a fresh database (42 suites, 342 tests); the feed-log,
  stream-wake, save-commit-order, schema-check and feed-newest-first suites
  5 runs in a row (59 tests each).

### Not done

- **The append is now most of a large init** (1.8 s of 2.3 s at 100,000
  completions): 17 µs per tuple, one `jinaga_feed_log_append` call with the
  whole backfill. Not changed.
- **Single runs** for the decision cells, after 1.5 compressed horizons;
  the two disagreements are within 3%, not rerun.
- **The blog matrix** was not rerun: its instances of up to a few thousand
  tuples back fill in one statement either way.
- **The estimate does not follow growth** (unchanged): a probe's count
  stands until the instance is initialized.

## Crash recovery (2026-12-24)

Until this change, a feed log trusted that every committed save's log work
also committed. A crash between a save's commit and its log calls left a
ready log without the save's tuples, or still serving tuples the save
excluded, for good. jinaga-spec now states the recovery protocol
(`FeedLogRecovery.lean`) and proves it over every interleaving of saves,
replies in any order, work completing in any order, failed calls, crashes,
recoveries and re-initializations. Commit 4753cd0 implements it, 8326821
settles the tests around it, and this section measures it. Head against a
worktree of c75ee2b; raw rows in `results/recovery/`.

### The change

- **The mark.** `feed_log_mark` holds `m` and an epoch. Every committed fact
  with `fact_id <= m` has had its log work committed. `m` moves to
  `GREATEST(m, min(known, floors, pending - 1))` in its own statement, at
  most every 100 ms once work completes, never under the save lock.
  `known` is the largest id this process knows committed. A save is
  outstanding from just before its insert, with `known` as its floor. Its
  reply makes its facts pending, and only then is it dropped. A fact leaves
  pending once its removal and append calls have committed.
- **Startup** (`store.ready()`): one transaction under the save lock bumps
  the epoch, empties `feed_log_revoked` and reads `max(fact_id)`. Instances
  an earlier process left initializing are evicted, and every fact above
  `m` is made pending and rerun in the background through the save's own
  calls: batches of 200, backoff, and eviction of the logs of their types
  after three failures in a row. With no mark (the first run with the
  table: deployment) or more than 100,000 facts above it, startup evicts
  every log and sets `m` to `max(fact_id)` instead.
- **Fences.** A save passes its process's epoch and a per-save token to
  `jinaga_insert_under_save_lock`. Once it holds the lock, the function
  refuses a stale epoch (JF001) or a revoked token (JF002). A save whose
  insert throws is settled by `jinaga_revoke_save`: under the save lock it
  revokes the token and looks the facts up by hash. The insert either
  committed, and its facts become pending, or it will never commit. The
  floor stays until the settlement succeeds. A store fenced by another
  store on its schema recovers again and retries, at most 3 times.
- **Generations.** Each append and remove call writes an instance only in
  the generation noted before the fact's inverse queries. Generations come
  from an in-memory map of live instances. With one process per database,
  the map is exact: it is set after `initialize`'s step 1, before the
  backfill snapshot, and an entry is dropped only after its eviction
  commits. This replaces the per-save instance lookup. Pin ids come from
  the insert's `RETURNING`, so the per-save `factIds` statement is gone too.
- **S1, S2, S3.** An `L` bookmark read with the log disabled restarts from
  `""` instead of throwing (S1). Adopting a ready instance records no init
  cost (S2). A ready log an earlier run left is adopted at its first read,
  which `replay_above` and `recovered_delivered` make safe: a tuple it lacks
  lands above its watermark and reaches every reader who keeps reading (S3).

### Defects, before → after

Each test below fails at c75ee2b, or on head before its fix, and passes at
head. `feed-log-recovery.test.js` runs on `public` at the base, where the
`alt` schema had not been made.

| defect | test (`feed-log-recovery.test.js`) | before | after |
|---|---|---|---|
| D1: crash after the commit, before the append | reruns at startup the append a crash cut off after the save committed | log lacks the tuple | pass |
| D1: crash before the removal | reruns at startup the removal a crash cut off | removed tuple still served | pass |
| D1: failed append, swallowed eviction | keeps a fact pending, and the log converges, when its append fails and so does the eviction meant to recover it | log lacks the tuple | pass |
| mark passes an unfinished save | keeps the mark below a save that commits first and completes last, and recovery restores it | log lacks the tuple | pass |
| lost reply | logs the facts of a save whose insert committed and whose reply was lost | committed, never logged | pass |
| failed save still at the lock | settles a failed save whose insert still waits at the save lock before looking its facts up | committed after the lookup, never logged (head before the token fence too) | pass |
| failed save after settlement | refuses the insert of a failed save that reaches the database only after its failure was settled | committed, never logged (head before the token fence too) | JF002, nothing committed |
| dead process ahead of startup | recovers a save of a dead process that takes the save lock ahead of the new process's startup | log lacks the tuple | pass |
| dead process after recovery | refuses a save of a dead process that reaches the save lock after a new process recovered | committed, never logged | JF001 |
| D2: stale generation | never writes a tuple queried against one generation into the next | removed tuple served | pass |
| D3: abandoned initialization | evicts at startup an initialization a crash interrupted | `initializing` | `evicted` |
| S2 | adopts a log an earlier run left ready without recording an init | 1 initialization | 0 |
| S3 | serves an L-bookmark from a stored ready log at the first read after a restart | `L` bookmark replays every tuple | pass |
| S1 | replays a log bookmark from the start | `Invalid bookmark L3:1` | restarts from `""` |

The 17 vectors of jinaga-spec 0bb970b (`test/feeds/feed-log-recovery/`,
pinned in its own `jinaga-spec.ref`) run as a harness that parks the
store's calls at each step a vector names: issue, save, reply or lost reply,
generation, query, remove, append, failures, crash, fence, deployment,
re-initialization and reads. Each asserts facts, served tuples, rows,
removals, the reader's tuples and the bounds on `m`. All 17 pass.

### Mutations

Each mutant is one edit to `feed-log.ts`, `postgres-store.ts` or the SQL.
Every one fails at least one test.

| mutant | what it breaks | failing tests |
|---|---|---|
| maxCompleted | `m` advances to the largest completed id | 3: completes-last; vectors out-of-order-completion, out-of-order-return |
| earlyMark | a fact counts done once queried | 22, 16 of the 17 vectors |
| skipRemovals | recovery reruns appends only | 2: crash before the removal; vector replay-removal |
| noGeneration | calls write whatever generation is live | 1: vector generation-noted-before-reinit |
| noRecovery | startup reruns nothing | 10 |
| failDone | a failed call counts done | 2: swallowed eviction; vector failed-call-retried |
| noFence | the insert ignores the epoch (and so the token) | 5 |
| noToken | the save passes no token | 3: both settle tests; vector failed-save |
| blindFloor | a failed save's floor is dropped without a lookup | 5, vector lost-reply among them |
| noSettle | the lookup runs without revoking the token | 3 |
| fenceAfterRead | startup reads `max(fact_id)` before the bump | 1: ahead of the new process's startup |

fenceAfterRead escapes the vector harness, which cannot fit a commit
between the read and the bump. The hand test holds the lock so that a dead
process's save takes it first.

### Save-path overhead

`split.sh`: 16 writers back to back in one process, with 16 light readers
(alone) or 500 closed-loop readers on the writers' event loop (beside), the
log with its watermark cache and the fallback, head and base interleaved, 2
runs of 30 s each. Medians of the runs, range in brackets (`ana-split.md`).

| cell | mechanism | writes/s, base → head | write p50 ms | write p99 ms | afterSave ms/save | write checkouts/save | PG CPU s/s |
|---|---|---|---|---|---|---|---|
| alone | log+cache | 545 [484–606] → 530 [464–596] | 29.3 → 30.2 | 42.0 → 42.0 | 2.85 → 2.19 | 1.00 → 1.02 | 1.75 → 1.66 |
| alone | fallback | 619 → 608 | 24.7 → 25.2 | 41.2 → 41.1 | – | 1.00 → 1.00 | 1.77 → 1.77 |
| beside | log+cache | 180 [175–185] → 199 [186–213] | 91.9 → 80.8 | 128 → 119 | 31.6 → 20.5 | 1.00 → 1.05 | 1.15 → 1.20 |
| beside | fallback | 400 → 401 | 39.1 → 39.4 | 61.0 → 58.0 | – | 1.00 → 1.00 | 2.29 → 2.28 |

Recovery adds no measurable cost to the save path. Alone, every difference
is inside the run-to-run range. Beside 500 readers, the log's saves got
faster: `afterSave` takes 20.5 ms instead of 31.6, because it no longer
looks up the instances each save touches or the fact ids it pins (both
came from the generation map and the insert's `RETURNING`). The fallback,
which keeps no mark, ticket or generation map, is unchanged within 2%. The
0.02–0.05 extra checkouts per save are the mark's advance, one statement
on its own connection at most every 100 ms.

`matrix.sh`: the W = 16 cells of the earlier matrix, R in {10, 100, 500},
2 runs of 40 s (`ana-matrix.md`).

| R | mechanism | writes/s, base → head | write p50 ms | write p99 ms | afterSave ms/save | reads/s |
|---|---|---|---|---|---|---|
| 10 | log+cache | 91.5 → 92.7 | 9.23 → 7.57 | 18.5 → 15.4 | 4.33 → 2.95 | 9,152 → 9,269 |
| 100 | log+cache | 121 → 121 | **29.2 → 21.2** | 58.1 → 41.4 | 16.8 → 9.87 | 12,053 → 12,145 |
| 500 | log+cache | 170 → 200 | **97.0 → 80.4** | 139 → 116 | 33.1 → 21.9 | 22,651 → 22,211 |
| 10 | fallback | 29.3 → 29.8 | 4.11 → 4.15 | 10.9 → 11.4 | – | 2,932 → 2,979 |
| 100 | fallback | 40.5 → 38.7 | 15.6 → 16.1 | 29.1 → 29.1 | – | 4,045 → 3,867 |
| 500 | fallback | 70.4 → 68.8 | 39.7 → 40.4 | 59.9 → 64.6 | – | 7,036 → 6,882 |

The same picture: the log's write median falls 18–27% for the statements
the generation map removed, and the fallback moves within its noise
(±4%). Reads per second are unchanged within 2%.

How far the durable mark trails `max(fact_id)`, sampled every 50 ms on
head's log runs: how many facts a crash at that moment would leave to rerun.

| cell | writes/s | mark lag p50 (facts) | p99 | max |
|---|---|---|---|---|
| matrix R=10 | 92.7 | 5 | 12.5 | 15 |
| matrix R=100 | 121 | 8 | 17.5 | 19.5 |
| matrix R=500 | 200 | 25 | 37.5 | 41 |
| split, beside | 199 | 24.5 | 37.5 | 38.5 |
| split, alone | 530 | 41.5 | 69.5 | 74.5 |

The lag is about 0.1–0.2 s of writes: the 100 ms interval plus the work in
flight. A crash leaves at most a few dozen facts to rerun at these rates.

### Recovery time

`recovery.ts`: a server keeps N logs (`sitePosts` of N seed sites), its mark
reaches `max(fact_id)`, and it dies with K posts to those sites committed
but not logged, as a crash between the commit and the calls leaves them. A
new server starts on the same database. `ready` is the startup transaction
and loading the facts above the mark, which a server does before it
serves. Recovery is the time until every rerun has committed and the mark
is at `max(fact_id)`, measured from the start of `ready`. Two runs, each on
a fresh copy of the seed (100,082 facts): rep 1 / rep 2.

| K facts above m | N logs | ready ms | recovery ms | rerun batches | first read after restart, median ms | first init, median ms | first reads from the stored log | inits after restart | logs mismatched |
|---|---|---|---|---|---|---|---|---|---|
| 0 | 20 | 24.7 / 16.0 | 6.4 / 3.8 | 0 | 1.58 / 1.55 | 13.5 / 12.7 | 20 of 20 | 0 | 0 |
| 1,000 | 20 | 28.3 / 27.7 | 255 / 248 | 5 | 1.49 / 1.49 | 13.6 / 13.5 | 20 of 20 | 0 | 0 |
| 10,000 | 20 | 36.6 / 39.8 | 1,774 / 2,084 | 50 | 1.22 / 1.49 | 14.3 / 16.8 | 20 of 20 | 0 | 0 |
| 1,000 | 1 | 22.5 / 28.1 | 237 / 361 | 5 | 4.16 / 4.28 | 102 / 108 | 1 of 1 | 0 | 0 |
| 1,000 | 100 | 25.3 / 26.5 | 253 / 299 | 5 | 1.08 / 1.19 | 7.3 / 7.3 | 100 of 100 | 0 | 0 |
| 1,000 | 300 | 34.2 / 31.2 | 265 / 274 | 5 | 0.86 / 0.87 | 5.8 / 6.4 | 300 of 300 | 0 | 0 |

- **A server serves within 16–40 ms of starting**, whatever the backlog:
  `ready` reads the facts above the mark but does not wait for their work.
- **Reruns cost about 0.2 ms per fact** (40–50 ms per batch of 200),
  linear in K and flat in N: a fact's inverses reach only the logs it lands
  in. At the mark lags above, a crash leaves well under 10 ms of reruns.
- **S3: every stored log serves its first read** after the restart, with
  no init (0 initializations), at the cost of a warm log read (0.9–4 ms).
  At c75ee2b, an `L` bookmark read after a restart went to the fallback and
  replayed every tuple of the feed (the S3 test).
- The first 20 logs (or all, when fewer) hold as many tuples as the feed
  query returns, after every run.
- Not measured: the deployment path (no mark, or over 100,000 facts above
  it), which evicts every log and moves the mark. It costs one eviction of
  every log, then each log's init again on demand.

### Fence cost

`recovery.ts --fence-bench 5000`: `jinaga_insert_under_save_lock` with a
statement that inserts nothing, 5,000 calls back to back on one connection,
twice each way.

| call | median µs | mean µs |
|---|---|---|
| without fences (no epoch, no token) | 89 / 87 | 96 / 92 |
| with the epoch and a token | 108 / 106 | 116 / 114 |

The two checks add about 19 µs inside the save lock per save: a read of
`feed_log_mark` and an index probe of `feed_log_revoked`. A comment save
costs about 2 ms of Postgres CPU under the lock (after #385), so the fence
adds about 1% to it. The settlement (`jinaga_revoke_save`) runs only for a
save whose insert threw.

### Limits

- One process per database, as before: the generation map and the epoch
  assume it. A second store on one schema fences the first, which recovers
  and retries. That keeps tests with several stores working, but two
  serving processes would fence each other on every save.
- The reruns of a new store run inverse queries for every live instance in
  the database. On an integration database grown to 5.7 million facts over
  many runs, a second store's rerun of 3 facts took more than a minute.
  Fresh databases, as `run.sh` makes them, take milliseconds.
- `save-commit-order.test.js` "completes another save while the saving
  client is not reading" failed once in 15 runs: the lock was seen held
  after the statement returned. That file opens no store with a log, and
  with no epoch the insert function runs the base's statement.
