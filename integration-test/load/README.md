# Feed load test: feed log vs Postgres fallback

Measures `PostgresStore.feed` under a high-read workload (100 client reads per
write), with the feed log off (`fallback`) and on (`log`, `log-forced`).

## Pieces

| File | What it does |
|---|---|
| `pg-start.sh` | Idempotently creates and starts a PostgreSQL 16 cluster (port 5432, data in `/var/lib/postgresql/loadtest`), then applies the repository's `setup.sql` and `grant.sql` to database `loadtest` for role `dev`, as `setup.sh`/`upgrade.sh` do. `shared_buffers` ≈ 25% of RAM, `max_connections` 600, `pg_stat_statements` preloaded. |
| `seed.sh` / `seed.ts` | Deterministic seed (RNG seed 42) of ~100k blog facts through `PostgresStore.save`; writes `seed.dump` (pg_dump `-Fc`) and `manifest.json` to `$LOAD_SCRATCH/loadseed`, and a template database `loadtest_seed`. |
| `reset.sh` | Recreates `loadtest` from the template (< 1 s; rebuilt from the dump if missing), then re-applies `setup.sql`/`grant.sql` so tables added since the seed exist. |
| `run.ts` | The harness (one process, one store, one pool, like a server). |
| `mechanism.ts` | **Adapter** to the feed-log API: builds the store per mechanism, pins instances, reads log stats. The only file that knows the log API (`LOG-API` markers). |
| `common.ts` | Config, seeded RNG, Zipf, fact builders, feed shapes, manifest. |
| `run-matrix.sh` | The full matrix; appends to `results/*.csv`. |
| `writecost.ts` / `run-writecost.sh` | Write-cost microbenchmark: no readers; logs k instances of chosen shapes, then W writers save one fact type at a time; one row per (W, type) in `results/writecost.csv` with Postgres CPU per save, latency, `pg_stat_statements` by statement category (exec and plan; it turns on `track_planning` for the load database), and the log's `stats().write` breakdown of `afterSave`. `--hot` sends every post to the first site pinned, so W writers contend for one logged instance. It runs `ANALYZE` on the log tables after pinning, as autovacuum would on a running server. |
| `analyze-writecost.py` | Summarises `writecost.csv`: overhead per shape, type and k against the disabled log, cost versus k, additivity, and the per-shape and per-instance thresholds (`results/writecost-summary.json`). |
| `check-logs.ts` | After a run, compares every `ready` log in the database with the feed query (a fresh store adopts each log, pages it, and pages the fallback); prints mismatches and appends a summary to `<out>/check-logs.csv`. Used after the two-process runs. |
| `analyze.py` | Summarises `results/` into markdown tables and `results/summary.json`, including the break-even read count per logged feed instance. |
| `RESULTS.md` | The measurements of December 2026 and what they show. Runs after the write-path fixes are in `results/after-fixes-1-2/`; `results/before-fixes-pool-probe/` holds matrix runs of the code before them (commit 2874141) with the pool counters. The shared shape set and one connection per save: `results/shared-shapes/`, with the code before it (826d44f) rerun in the same session in `results/shared-shapes-baseline/`. The append in one transaction: `results/one-transaction/` (`campaign.sh`, `ana.py`, `cmp.py`), with 8fec256 rerun in `results/one-transaction-baseline/`. |

The data directory is not under the scratchpad because `/tmp/claude-0` is
periodically reset to mode 700, which makes the postgres user lose its data
directory mid-run (the checkpointer PANICs).

## Model and shapes

Seed: 100 users, 300 sites, 20,000 posts spread over sites by Zipf(1.0) (the
largest site has ~3,200 posts, the median ~20), 31k titles (chains of 1–3),
46.6k comments (`Blog.Post.Comment`, added for this test), 2,022 post
deletions (10%). Facts interleave on one timeline so feed tuples are scattered
through `fact_id` order.

Shapes (a client reads every feed `buildFeeds` gives for the specification):

- `sitePosts` (positive): posts of a site. 1 feed.
- `postComments` (positive): comments of a post. 1 feed.
- `siteLivePosts` (one negative existential): posts of a site not deleted. 2 feeds (the deletions, and the posts with `!E`).

## Workload

A *client* holds its own bookmark per feed, pages a feed until an empty page,
moves to the next feed, and after the last feed's empty page has caught up and
polls again from the first. On catching up it is replaced, with probability
`--churn` (0.02), by a new client with empty bookmarks, which reads the whole
history. Reads go through the same in-flight coalescing the server's
`AuthorizationKeystore.feedOnce` applies (`--coalesce 0` turns it off);
`client_reads` count every client read, `store_reads` the ones that reached
`PostgresStore.feed`.

Writers save one fact per write and are released one write per `--ratio` (100)
client reads, so the ratio holds whatever the read rate; `achieved_ratio`
shows when writers fall behind. Writes target the instances being read:
site shapes get new posts (60%), deletions of live posts (25%), titles (15%);
`postComments` gets comments (85%) and titles; `--write-noise` (10%) of writes
in matrix mode go to random posts.

- **matrix** (`--mode matrix`): R closed-loop clients (`--poll-ms 0` = no think
  time) over `--instances` (100) feed instances, cycling the three shapes;
  site instances are sampled by post count, clients assigned to instances by
  Zipf(`--reader-zipf` 1.0).
- **sweep** (`--mode sweep`): for each shape × rate in `--rates`
  (0.1,0.5,1,2,5,10,20,50 reads/s) × `--per-rate` instances, open-loop Poisson
  arrivals at that rate, each served by one of `--clients-per-instance` (4)
  clients. Site instances are those nearest `--sweep-size` (100) posts;
  post instances those with the most comments. Writes are spread over instances
  in proportion to their rate (`--sweep-writes uniform` to change).

Two harness processes can share the database: give both the same `--seed`
(same instances and readers) and different `--write-seed` (writes draw from
their own generator, so the two write distinct facts), and halve `-R`, `-W`
and `--pool`. Postgres CPU is the whole cluster's, so divide one process's
`pg_cpu_s` by the two processes' reads.

Mechanisms: `fallback` (no log), `log` (log enabled, default mode `auto`: a
log once an instance's reads within the window reach `initReads`),
`log-forced` (default mode `log`, every harness instance pinned to `log` before
warm-up; the pin is timed as the init time). `--log-init-reads`,
`--log-window-ms`, `--log-evict-reads` set the thresholds. A log mechanism
whose API the adapter cannot find exits 3 instead of running the fallback.

## Running

```
./pg-start.sh                    # once per container
./seed.sh                        # once (≈35 s), or after a schema change if wanted
./reset.sh && npx ts-node --transpile-only run.ts --mode matrix -m fallback -R 50 -W 4
./reset.sh && npx ts-node --transpile-only run.ts --mode sweep -m log-forced -W 4
./run-matrix.sh                  # everything; see the header for env overrides
./run-writecost.sh               # write cost per shape (~100 min); REPS, WRITERS, CONFIGS
```

Defaults: 60 s measured after 15 s warm-up, pool 20 (`--pool`; the server's
default is 10 via `POSTGRES_POOL_MAX`).

## Output (`results/`)

- `runs.csv`, one row per run: read latency p50/p95/p99/max/mean, write
  latency p50/p95/p99/max, reads/s, writes/s, achieved ratio, errors, tuples,
  empty pages; `pg_cpu_s` (utime+stime of the postmaster, its live children and
  its reaped children, from `/proc`) and `pg_cpu_ms_per_read`; load generator
  CPU and event-loop p99 (saturation of the single Node thread);
  `pg_stat_database` deltas (`db_*`; approximate at the window start because
  backends flush stats lazily) and `pg_stat_statements` sums over the window
  (`pss_*`, exact; reset at window start); log stats deltas (`log_inits`,
  `log_reads`, `log_fallback_reads`, `log_appended`, `log_removed`,
  `log_evictions`) and cumulative values (`log_inits_total`,
  `log_ready_instances`, `log_init_ms_total`/`max`, wall time of every
  successful init, forced or demand-driven, as the controller reports it;
  `log_init_ms_window`; `log_backfilled_total`/`_window`, tuples written by
  backfills; `log_pin_pg_cpu_s`, Postgres CPU spent pinning the instances of a
  `log-forced` run before warm-up, i.e. the Postgres cost of their inits); sizes of
  `feed_%` relations and of the database. Pool use by writes:
  `write_conns_per_save` and `write_pool_wait_ms_per_save` count every pooled
  connection a writer's `save` checks out (the save and, with the log, its
  `afterSave`) and the wall time spent waiting for it (`pool.connect` wrapped,
  attributed through async context); `aftersave_*` give the log's own share
  from `stats().write`.
- `instances.csv`, one row per instance read: shape, history size, target and
  achieved rate, reads, store reads, dropped arrivals, latency percentiles,
  `read_ms_per_s` (store time spent on the instance per second).
- `statements.csv`: top 10 statements by total execution time per run.

Per-instance Postgres CPU is not separable (feed statements are shared generic
plans). `run-matrix.sh` therefore also runs the sweep one rate per run, so
`pg_cpu_ms_per_read` of those runs gives the cost per read at each rate for
each mechanism; the crossover is where the curves meet.
