// The feed log's crash recovery, measured on the load database.
//
//   npx ts-node --transpile-only recovery.ts --facts K --logs N [--out results/recovery] [--label x]
//   npx ts-node --transpile-only recovery.ts --fence-bench 5000 [--out ...]
//
// Recovery: a server keeps N logs (the posts of N seeded sites) and its mark
// reaches max(fact_id). It then dies with K saves committed whose log work
// never ran: they are saved here through a store without the log, which is
// what a crash between a save's commit and its log calls leaves. A new server
// starts. Reported: the time `ready()` takes (the startup transaction and
// loading the facts above the mark, which a server does before serving), the
// time until every recovered fact's work has committed (`recoveryMs`, from
// the start of `ready()`), and the first read of each log after the restart,
// served from the log an earlier run left (S3), against the time the first
// server took to initialize it.
//
// Fence bench: `jinaga_insert_under_save_lock` called with a statement that
// inserts nothing, back to back on one connection, without the fences (as a
// store without the log calls it) and with the epoch and a token (as a store
// with the log does): the cost the two checks add inside the save lock.
//
// Run on a fresh copy of the seed (reset.sh), one process per database.
import { FactReference } from "jinaga";
import { appendFileSync, existsSync, mkdirSync } from "fs";
import { randomUUID } from "crypto";
import { performance } from "perf_hooks";
import { Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { feedLogTrigger } from "../../src/feeds/feed-log/config";
import { APP_URI, loadManifest, mk, ref, SCHEMA, SHAPES, T } from "./common";

function opt(name: string, def: string): string {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

const out = opt("--out", `${__dirname}/results/recovery`);
const label = opt("--label", "");

function appendCsv(file: string, row: Record<string, any>) {
    mkdirSync(out, { recursive: true });
    const path = `${out}/${file}`;
    if (!existsSync(path)) appendFileSync(path, Object.keys(row).join(",") + "\n");
    appendFileSync(path, Object.values(row).join(",") + "\n");
}

const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : NaN; };

function logStore(pool: Pool): PostgresStore {
    // No demand initializations: the logs are the ones forced here.
    return new PostgresStore(pool, SCHEMA, undefined, feedLogTrigger({ enabled: true, initCostMs: 1e12, readSavingMs: 0 }));
}

async function pageAll(store: PostgresStore, feed: any, start: FactReference[]): Promise<number> {
    let bookmark = "", tuples = 0;
    for (;;) {
        const page = await store.feed(feed, start, bookmark);
        if (page.tuples.length === 0) return tuples;
        tuples += page.tuples.length;
        bookmark = page.bookmark;
    }
}

async function recovery() {
    const facts = Number(opt("--facts", "0"));
    const logs = Number(opt("--logs", "20"));
    const manifest = loadManifest();
    const feed = SHAPES.sitePosts.feeds[0];
    const sites = manifest.sites.slice(0, logs).map(s => ({ type: T.site, hash: s.hash } as FactReference));

    // The first server: N logs, its mark at max(fact_id).
    const pool1 = new Pool({ connectionString: APP_URI, max: 8 });
    const first = logStore(pool1);
    await first.ready();
    const c1 = first.feedLogController! as any;
    const initMs: number[] = [];
    for (const site of sites) {
        const t = performance.now();
        if (!await c1.force(feed, [site], "log")) throw new Error("a log was refused");
        initMs.push(performance.now() - t);
    }
    await c1.idle();
    const markBefore = await c1.advanceMark();

    // It dies with K saves committed and their log work lost.
    c1.markIntervalMs = Infinity;
    const plain = new PostgresStore(pool1, SCHEMA);
    const stamp = Date.now();
    for (let i = 0; i < facts; i += 50) {
        const batch = [];
        for (let j = i; j < Math.min(facts, i + 50); j++) {
            batch.push(mk.post(ref(sites[j % sites.length]), new Date(stamp + j).toISOString()));
        }
        await Promise.all(batch.map(post => plain.save([{ fact: post, signatures: [] }])));
    }
    const { rows: [{ max }] } = await pool1.query(`SELECT max(fact_id) AS max FROM ${SCHEMA}.fact`);
    await pool1.end();

    // The next server starts.
    const pool2 = new Pool({ connectionString: APP_URI, max: 8 });
    const second = logStore(pool2);
    const c2 = second.feedLogController! as any;
    const t0 = performance.now();
    await second.ready();
    const readyMs = performance.now() - t0;
    for (;;) {
        const r = c2.stats().recovery;
        if (r.recoveryMs !== null) break;
        await new Promise(resolve => setTimeout(resolve, 5)); // polling: recovery announces no event
    }
    const recoveryStats = c2.stats().recovery;
    // The first read of each log after the restart: served from the stored log.
    const readMs: number[] = [];
    const before = c2.stats();
    for (const site of sites) {
        const t = performance.now();
        await second.feed(feed, [site], "");
        readMs.push(performance.now() - t);
    }
    const after = c2.stats();
    // Every log holds what the feed query returns.
    const fallback = new PostgresStore(pool2, SCHEMA);
    let mismatched = 0;
    for (const site of sites.slice(0, Math.min(sites.length, 20))) {
        if (await pageAll(second, feed, [site]) !== await pageAll(fallback, feed, [site])) mismatched++;
    }
    await c2.idle();
    const markAfter = await c2.advanceMark();
    await pool2.end();

    const row = {
        label, timestamp: new Date().toISOString(), facts, logs,
        mark_before: markBefore, max_fact_id: max, mark_after: markAfter,
        ready_ms: round(readyMs), recovery_ms: round(recoveryStats.recoveryMs),
        recovered_facts: recoveryStats.recoveredFacts, rerun_batches: recoveryStats.rerunBatches,
        rerun_failures: recoveryStats.rerunFailures, evicted_at_startup: recoveryStats.evictedAtStartup ? 1 : 0,
        init_ms_median: round(median(initMs)), first_read_ms_median: round(median(readMs), 2),
        first_reads_from_log: after.logReads - before.logReads, first_reads_fallback: after.fallbackReads - before.fallbackReads,
        initializations_after_restart: after.initializations, mismatched_of_20: mismatched,
    };
    appendCsv("recovery.csv", row);
    console.log(JSON.stringify(row));
}

async function fenceBench() {
    const n = Number(opt("--fence-bench", "5000"));
    const pool = new Pool({ connectionString: APP_URI, max: 1 });
    const client = await pool.connect();
    const { rows: [mark] } = await client.query(`SELECT epoch FROM ${SCHEMA}.feed_log_mark`);
    const epoch = mark ? Number(mark.epoch) : null;
    const statement = `SELECT 0, 0, ''::character varying WHERE false`;
    const call = (fenced: boolean) => client.query(
        `SELECT fact_id FROM public.jinaga_insert_under_save_lock($1::integer, $2::text, $3::text, $4::text[], $5::bigint, $6::uuid)`,
        [1263186513, SCHEMA, statement, [], fenced ? epoch : null, fenced ? randomUUID() : null]);
    const result: Record<string, any> = { label, timestamp: new Date().toISOString(), calls: n, epoch };
    for (const round_ of [0, 1, 2]) {
        for (const fenced of [false, true]) {
            const lat: number[] = [];
            for (let i = 0; i < n; i++) {
                const t = performance.now();
                await call(fenced);
                lat.push(performance.now() - t);
            }
            if (round_ === 0) continue; // warm-up
            const key = fenced ? "fenced" : "unfenced";
            result[`${key}_r${round_}_median_us`] = round(median(lat) * 1000, 0);
            result[`${key}_r${round_}_mean_us`] = round(lat.reduce((a, b) => a + b, 0) / n * 1000, 0);
        }
    }
    client.release();
    await pool.end();
    appendCsv("fence-bench.csv", result);
    console.log(JSON.stringify(result));
}

(process.argv.includes("--fence-bench") ? fenceBench() : recovery()).catch(e => { console.error(e); process.exit(1); });
