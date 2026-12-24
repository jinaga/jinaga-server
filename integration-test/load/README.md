# Feed load test: feed log vs Postgres fallback

Measures `PostgresStore.feed` under a high-read workload (100 client reads per
write), with the feed log off (`fallback`) and on (`log`, `log-forced`).

**One process per database.** jinaga-server assumes one process per
database, as the replicator's image (which wraps the Postgres image) deploys
it. The feed log's set of logged shapes and its watermark cache are kept in
that process's memory, and a stream wakes on that process's saves. Run one
store (or one server) against a load database at a time; load generators
that drive one server over HTTP may be as many as needed. Every script here
runs one harness process. The two-process runs, the listener and heartbeat
measurements, and the cross-process stream wakes recorded in `RESULTS.md`
and `results/` were measured before the cross-process code was removed, and
no longer apply; the scripts that took them are changed or deleted (see
`RESULTS.md`, "Load scripts after the removals").

## Pieces

| File | What it does |
|---|---|
| `pg-start.sh` | Idempotently creates and starts a PostgreSQL 16 cluster (port 5432, data in `/var/lib/postgresql/loadtest`), then applies the repository's `setup.sql` and `grant.sql` to database `loadtest` for role `dev`, as `setup.sh`/`upgrade.sh` do. `shared_buffers` ≈ 25% of RAM, `max_connections` 600, `pg_stat_statements` preloaded. |
| `seed.sh` / `seed.ts` | Deterministic seed (RNG seed 42) of ~100k blog facts through `PostgresStore.save`; writes `seed.dump` (pg_dump `-Fc`) and `manifest.json` to `$LOAD_SCRATCH/loadseed`, and a template database `loadtest_seed`. |
| `reset.sh` | Recreates `loadtest` from the template (< 1 s; rebuilt from the dump if missing), drops the copy's `feed_log_*` tables (empty in a seed, but shaped by the checkout that took it), then re-applies `setup.sql`/`grant.sql`, so the feed log's tables and any added since the seed are this checkout's. |
| `run.ts` | The harness (one process, one store, one pool, like a server). |
| `mechanism.ts` | **Adapter** to the feed-log API: builds the store per mechanism, pins instances, reads log stats. The only file that knows the log API (`LOG-API` markers). |
| `common.ts` | Config, seeded RNG, Zipf, fact builders, feed shapes, manifest. |
| `run-matrix.sh` | The full matrix; appends to `results/*.csv`. |
| `writecost.ts` / `run-writecost.sh` | Write-cost microbenchmark: no readers; logs k instances of chosen shapes, then W writers save one fact type at a time; one row per (W, type) in `results/writecost.csv` with Postgres CPU per save, latency, `pg_stat_statements` by statement category (exec and plan; it turns on `track_planning` for the load database), and the log's `stats().write` breakdown of `afterSave`. `--hot` sends every post to the first site pinned, so W writers contend for one logged instance. It runs `ANALYZE` on the log tables after pinning, as autovacuum would on a running server. |
| `analyze-writecost.py` | Summarises `writecost.csv`: overhead per shape, type and k against the disabled log, cost versus k, additivity, and the per-shape and per-instance thresholds (`results/writecost-summary.json`). |
| `check-logs.ts` | After a run, compares every `ready` log in the database with the feed query (a fresh store adopts each log, pages it, and pages the fallback); prints mismatches and appends a summary to `<out>/check-logs.csv`. Run it after a run has stopped; the fresh store adopts the logs as a restarted server would. |
| `analyze.py` | Summarises `results/` into markdown tables and `results/summary.json`, including the break-even read count per logged feed instance. |
| `worker-server.ts` | A jinaga-server process for the worker scenarios: `JinagaServer.create` with a Postgres store and keystore (so reads are merged in flight), the feed log per `--mechanism` (`fallback`, `log-forced`, `log`), `--cache 0|1` for the watermark cache, and `/admin` routes (`reset`, `stats`, `force`, `trigger`, `sweep`, `hwm`). It wraps `Pool.prototype.connect` to count checkouts, wait and hold time by what asked (feed read, save, notification read, other) and the most connections held at once. |
| `worker.ts` / `run-worker.sh` / `ana-worker.py` | Long-poll workers on the blog model: K streams per feed instance through the real streaming route, reconnecting every 5 minutes (compressed), woken by Poisson landing writes, with background writes. One row per run in `results/worker/runs.csv`. |
| `queue.ts` | The work-queue model: `Work.Queue`, `Work.Item`, `Work.Item.Completion`, and the queue specification `(q) { i [i->queue = q !E { c [c->item = i] }] } => i`, whose two feeds are the open items and their completions. |
| `queue-seed.sh` / `queue-seed.ts` | Adds all-completed queues to the blog seed (by default 10 of 100 items, 5 of 1,000, 2 of 10,000 and 2 of 50,000; 252k facts) and templates `loadtest_queue`. `LOAD_TEMPLATE=loadtest_queue ./reset.sh` restores it. |
| `queue-bench.ts` | One read at a time, per queue size and feed: a caught-up reader's empty read, a read from the empty bookmark, a new reader's catch-up, and (log) the init; checkouts, hold time, statement time and buffers per read. `results/queue/bench.csv`. |
| `queue-worker.ts` / `run-queue.sh` / `ana-queue.py` | Workers polling queues through `GET /jinaga/feeds/:hash` every 5 minutes (compressed), starting caught up, completing what they find; a producer adds items at 1/day, 1/h or 1/min per queue. Per request: pool checkouts and hold time, mean and peak connections held, Postgres CPU and statement time. `results/queue-worker/runs.csv`. |
| `newest-first.ts` | Statement level: one feed read in the written join order and newest first, as `PostgresStore.feed` runs each, by how far the bookmark is behind the high-water mark; `EXPLAIN (ANALYZE, BUFFERS)` per order. The queue's completions feed per size and siteLivePosts' deletions feed per site size. `results/completions/plans.csv`. |
| `init-cost-seed.sh` / `init-cost-seed.ts` | Adds the init-cost study's instances to the blog seed (all-completed queues of 100 to 100,000 items, all-open queues, sites of 10,000 and 50,000 posts with 10% deleted, posts with 1,000 and 10,000 comments; 582k facts) and templates `loadtest_initcost`; the instances are in `$LOAD_SEED_DIR/init-cost-manifest.json`. |
| `init-cost.ts` | Initializes every feed instance of that template once per repetition and load condition (database `initcost`, copied afresh and prewarmed), idle and beside closed-loop blog readers on a second store: the init's connection time by part (`stats().lastInit`), and before it each candidate estimate (`EXPLAIN`, the probe's count, a caught-up read). `results/init-cost/init.csv`; `fit.py` fits the model. |
| `results/init-cost/` | Feed-log setup cost: `init.csv` and `fit.py` (the model), `decision.sh` and `matrix.sh` (the trigger's decisions for queue workers and the blog matrix, against the trigger of 6a4566e in `BASE`), `ana.py` → `ana-decision.md`. |
| `backfill-plans.ts` | Per instance of the init-cost template (database `bfplan`): the paged backfill's statements against the one statement, under `EXPLAIN (ANALYZE, BUFFERS)`, with the rows of each compared. `results/backfill-one-pass/plans.csv`, text plans with `--plans`. |
| `init-rss.ts` | The Node process's peak RSS during one init of an init-cost instance, a fresh process per repetition (database `initrss`); run it from each checkout to compare. |
| `results/backfill-one-pass/` | Backfill in one pass: `plans.csv` and `plans/`, `init.sh` (the init-cost campaign here and in a c18ee6b `BASE`) → `init-head/`, `init-base/`, `fit.py` → `ana-init.md`; `decision.sh` (queue workers at 10,000–100,000 items on template `bfq_queue`) → `queue-worker/`, `ana.py` → `ana-decision.md`. |
| `results/completions/` | Newest-first reads against 1582bdb: `campaign.sh` (`newest-first.ts`, `queue-bench.ts` and `queue-worker.ts` for both trees, with `BASE` a worktree at 1582bdb), `ana.py` → `ana.md`. |
| `recovery.ts` | The feed log's crash recovery: a server keeps N logs and its mark reaches max(fact_id), K saves commit through a store without the log (what a crash between a save's commit and its log calls leaves), and a new server starts; `ready()` time, time until every recovered fact's work has committed, and each log's first read after the restart. `--fence-bench N` times `jinaga_insert_under_save_lock` with and without the epoch and token. `results/recovery/recovery.csv`, `fence-bench.csv`. `run.ts --sample-mark-ms` samples how far the mark lags max(fact_id). |
| `results/recovery/` | Crash recovery against c75ee2b (`BASE`): `split.sh` and `matrix.sh` (the log with its cache and the fallback), `recovery.sh` (`recovery.ts`), `ana.py` → `ana-*.md`. |
| `heartbeat.ts`, `results/after-385/heartbeat.sh` | Removed with the listener they measured. The rows remain in `results/after-385/heartbeat/heartbeat.csv` and no longer apply. |
| `results/after-385/` | The remeasurement after jinaga-server#385: `campaign.sh` (`matrix.sh` into `matrix1/`, `split.sh`, `writecost.sh`, the queue campaign), `ana.py` and the analyzers' output (`ana-*.md`). The scripts run one process; `matrix/`, split's *apart* rows and `heartbeat/` were measured with two processes or the listener, before those were removed. `matrix.sh` and `writecost.sh` also run the uncommitted pre-#385 worktree (`PRE`); `writecost.sh` skips it with `PRE_CONFIGS=`. |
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

Each `run.ts` is a store of its own, so it is one server process: run one at
a time against a database. (Two harness processes sharing the database,
with `--write-seed`, measured a deployment the server no longer supports;
the option is removed.)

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
./queue-seed.sh                  # once: the work queues (≈80 s)
LOAD_TEMPLATE=loadtest_queue ./reset.sh && npx ts-node --transpile-only queue-bench.ts --mechanism log-cache
./run-queue.sh                   # the queue-worker campaign (~70 min); REPS, DURATION
```

`run.ts` also takes `--cache 0|1` (the watermark cache),
`--sample-waits-ms N` (sample `pg_stat_activity` by
statement kind and wait event; `--sample-idle-in-txn 1` adds backends idle in
a transaction), and `--ungated 1` (writers back to back). Its rows add every
pool checkout and hold time (`read_*`, `write_*`, `conns_held_*`),
`pg_stat_statements` sums for
the save lock, the save statement, the append and `COMMIT` (`pss_lock_*`,
`pss_save_*`, `pss_append_*`, `pss_commit_*`) and the wait profile (`waits`).
A save now takes the lock and inserts inside one call of
`jinaga_insert_under_save_lock`; with `pg_stat_statements.track = all` the
lock and the insert inside it are counted as their own statements, and the
call itself (`pss_call_*`) is left out of the totals. The wait profile also
samples the save lock's holder: `lock-holder@active` while it works,
`lock-holder@idle-in-txn` while it waits for its client.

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
