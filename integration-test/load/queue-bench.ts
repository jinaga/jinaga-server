// What one read of a work queue's feeds costs, by history size, on the
// fallback and on a log: a caught-up reader's empty read (the worker's
// common case), a reader starting from the empty bookmark (a new worker, or
// one whose log was evicted), and a log's initialization. Sequential reads
// in one process, so every figure is per read with nothing else running.
//
//   LOAD_TEMPLATE=loadtest_queue ./reset.sh && npx ts-node --transpile-only queue-bench.ts --mechanism log
//
// mechanism: fallback | log (forced; the watermark cache off where the
// checkout has one) | log-cache (forced, cache on). One row per (queue size,
// feed, read kind) in <out>/bench.csv.
import { appendFileSync, existsSync, mkdirSync } from "fs";
import { performance } from "perf_hooks";
import { Client, Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { ADMIN_URI, APP_URI, postgresCpuSeconds, round, SCHEMA } from "./common";
import { applyTrigger, createMechanism } from "./mechanism";
import { feedName, loadQueues, queueFeeds, queueRef } from "./queue";

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const mechanism = arg("mechanism", "fallback");
const M = Number(arg("reads", "400"));
const out = arg("out", `${__dirname}/results/queue`);
const rep = arg("rep", "1");

const pool = new Pool({ connectionString: APP_URI, max: 10, idleTimeoutMillis: 0 });
const probe = { checkouts: 0, holdMs: 0 };
const connect = pool.connect.bind(pool) as any;
(pool as any).connect = (...a: any[]) => {
    if (a.length) return connect(...a);
    return (connect() as Promise<any>).then(client => {
        probe.checkouts++;
        const t1 = performance.now();
        const release = client.release;
        client.release = (...r: any[]) => { probe.holdMs += performance.now() - t1; client.release = release; return release.apply(client, r); };
        return client;
    });
};

async function pss(admin: Client) {
    const { rows } = await admin.query(`SELECT coalesce(sum(calls),0) c, coalesce(sum(total_exec_time + total_plan_time),0) ms,
        coalesce(sum(shared_blks_hit + shared_blks_read),0) blks, coalesce(sum(rows),0) r
        FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid WHERE d.datname = current_database() AND s.query NOT ILIKE '%pg_stat%'`);
    return { calls: Number(rows[0].c), ms: Number(rows[0].ms), blks: Number(rows[0].blks), rows: Number(rows[0].r) };
}

async function main() {
    const admin = new Client({ connectionString: ADMIN_URI });
    await admin.connect();
    const mech = mechanism === "fallback" ? createMechanism(pool, "fallback") : createMechanism(pool, "log-forced");
    const store: PostgresStore = mech.store;
    const controller: any = (store as any).feedLogController;
    if (controller && typeof controller.setTrigger === "function") {
        applyTrigger(controller, {});
        if (typeof controller.setWatermarkCache === "function") controller.setWatermarkCache(mechanism === "log-cache");
    } else if (mechanism === "log-cache") {
        throw new Error("this checkout has no watermark cache");
    }
    const bySize = new Map<number, ReturnType<typeof loadQueues>[number]>();
    for (const q of loadQueues()) if (!bySize.has(q.size)) bySize.set(q.size, q);
    mkdirSync(out, { recursive: true });
    const file = `${out}/bench.csv`;
    const write = (row: Record<string, any>) => {
        if (!existsSync(file)) appendFileSync(file, Object.keys(row).join(",") + "\n");
        appendFileSync(file, Object.values(row).join(",") + "\n");
    };
    // Measure a block of work: wall, checkouts, hold, Postgres CPU and statements.
    const measure = async (n: number, work: () => Promise<void>) => {
        await admin.query("SELECT pg_stat_statements_reset()");
        const c0 = { ...probe }, cpu0 = postgresCpuSeconds(), t0 = performance.now();
        await work();
        const wall = performance.now() - t0, cpu = postgresCpuSeconds() - cpu0, s = await pss(admin);
        return {
            n, wall_ms: round(wall / n, 3), checkouts: round((probe.checkouts - c0.checkouts) / n, 3),
            hold_ms: round((probe.holdMs - c0.holdMs) / n, 3), pg_cpu_ms: round(cpu * 1000 / n, 3),
            statements: round(s.calls / n, 2), stmt_ms: round(s.ms / n, 3), blocks: round(s.blks / n, 1), rows: round(s.rows / n, 1),
        };
    };
    for (const [size, q] of [...bySize.entries()].sort((a, b) => a[0] - b[0])) {
        const start = [queueRef(q)];
        for (const feed of queueFeeds) {
            const base = { at: new Date().toISOString(), rep, mechanism, size, feed: feedName(feed) };
            if (mechanism !== "fallback") {
                const r = await measure(1, async () => { await mech.force(feed, start, "log"); });
                write({ ...base, kind: "init", tuples: "", ...r });
            }
            // A new reader: page from the empty bookmark to the end.
            let bookmark = "", pages = 0, tuples = 0;
            const drain = await measure(1, async () => {
                while (true) {
                    const page = await store.feed(feed, start, bookmark);
                    pages++; tuples += page.tuples.length; bookmark = page.bookmark;
                    if (page.tuples.length === 0) break;
                }
            });
            write({ ...base, kind: "catch-up", tuples, ...drain, pages });
            // The first page from the empty bookmark, read again and again.
            const first = await measure(Math.min(M, 50), async () => {
                for (let i = 0; i < Math.min(M, 50); i++) await store.feed(feed, start, "");
            });
            write({ ...base, kind: "from-empty", tuples, ...first, pages: 1 });
            // A caught-up worker's read: empty.
            const caught = bookmark;
            for (let i = 0; i < 20; i++) await store.feed(feed, start, caught);   // warm
            const empty = await measure(M, async () => {
                for (let i = 0; i < M; i++) {
                    const page = await store.feed(feed, start, caught);
                    if (page.tuples.length !== 0) throw new Error("not caught up");
                }
            });
            write({ ...base, kind: "empty", tuples, ...empty, pages: 1 });
            console.log(`${mechanism} ${size} ${feedName(feed)}: tuples ${tuples}, empty read ${empty.wall_ms} ms, ${empty.checkouts} checkouts, ${empty.pg_cpu_ms} ms PG CPU, ${empty.blocks} blocks`);
        }
    }
    await admin.end();
    await pool.end();
}
main().catch(e => { console.error(e); process.exit(1); });
