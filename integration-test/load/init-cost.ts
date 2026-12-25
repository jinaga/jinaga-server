// What initializing a feed log costs, by history size and shape, and what
// each candidate estimate of that cost, available before the log exists,
// says and costs.
//
//   ./init-cost-seed.sh        # once: template loadtest_initcost
//   npx ts-node --transpile-only init-cost.ts --reps 3 --load 0,1
//
// Per repetition and load condition, database initcost is copied afresh from
// the template, prewarmed, and every case (one feed instance) is initialized
// once, in a shuffled order, through PostgresFeedLog.force on a store of its
// own (one process, one pool). Before each init the candidates run against
// the same instance:
//
// - `explain`: EXPLAIN (FORMAT JSON) of the backfill's statement without a
//   limit: the planner's row estimate and total cost;
// - `count`: SELECT count(*) of the backfill's statement without its ORDER
//   BY, under the backfill's settings: the exact number of tuples, and its
//   own connection time;
// - `fhat`: a caught-up read through the fallback (bookmark at the
//   high-water mark), the f̂ of the trigger's old estimate 20·f̂.
//
// With --load 1 a second store with no log runs `--readers` closed-loop
// readers of the blog seed's feeds throughout (half caught-up reads, half
// first pages from the empty bookmark). One row per (rep, load, case) in
// <out>/init.csv.
import { FactReference, Specification } from "jinaga";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "fs";
import { performance } from "perf_hooks";
import { Client, Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { sqlFromFeed } from "../../src/postgres/specification-sql";
import { loadManifest, postgresCpuSeconds, Rng, round, SCHEMA, SEED_DIR, SHAPES, T } from "./common";
import { createMechanism } from "./mechanism";
import { feedName, Q, queueFeeds } from "./queue";

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const reps = Number(arg("reps", "3"));
const loads = arg("load", "0,1").split(",").map(Number);
const readers = Number(arg("readers", "4"));
const out = arg("out", `${__dirname}/results/init-cost`);
const only = arg("only", "");
const PORT = process.env.LOAD_PGPORT ?? "5432";
const DB = "initcost";
const APP = `postgresql://dev:devpw@localhost:${PORT}/${DB}`;
const ADMIN = `postgresql://postgres@localhost:${PORT}/${DB}`;
const ROOT = `postgresql://postgres@localhost:${PORT}/postgres`;

interface Case { name: string; shape: string; feed: Specification; start: FactReference[]; size: number; }

function cases(): Case[] {
    const entries: { kind: string; hash: string; size: number }[] = JSON.parse(readFileSync(`${SEED_DIR}/init-cost-manifest.json`, "utf8"));
    const list: Case[] = [];
    const seen = new Set<string>();
    for (const e of entries) {
        const tag = `${e.kind}-${e.size}`;
        if (seen.has(tag)) continue;   // one instance per kind and size
        seen.add(tag);
        if (e.kind === "queue-done" || e.kind === "queue-open") {
            for (const feed of queueFeeds) {
                list.push({ name: `${e.kind} ${e.size} ${feedName(feed)}`, shape: `queue ${feedName(feed)}`, feed, start: [{ type: Q.queue, hash: e.hash }], size: e.size });
            }
        } else if (e.kind === "site") {
            addSite(list, "site", e.hash, e.size);
        } else {
            list.push({ name: `post ${e.size} postComments`, shape: "postComments", feed: SHAPES.postComments.feeds[0], start: [{ type: T.post, hash: e.hash }], size: e.size });
        }
    }
    const m = loadManifest();
    const sites = [...m.sites].sort((a, b) => b.postCount - a.postCount);
    for (const s of [sites[0], sites[Math.floor(sites.length / 10)], sites[Math.floor(sites.length / 2)]]) addSite(list, "seed site", s.hash, s.postCount);
    const posts = [...m.posts].sort((a, b) => b.comments - a.comments);
    for (const p of [posts[0], posts[Math.floor(posts.length / 10)]]) {
        list.push({ name: `seed post ${p.comments} postComments`, shape: "postComments", feed: SHAPES.postComments.feeds[0], start: [{ type: T.post, hash: p.hash }], size: p.comments });
    }
    return list.filter(c => !only || c.name.includes(only));
}

function addSite(list: Case[], prefix: string, hash: string, size: number) {
    const start = [{ type: T.site, hash }];
    list.push({ name: `${prefix} ${size} sitePosts`, shape: "sitePosts", feed: SHAPES.sitePosts.feeds[0], start, size });
    for (const feed of SHAPES.siteLivePosts.feeds) {
        const neg = feed.matches.some(m => m.conditions.some(c => c.type === "existential"));
        list.push({ name: `${prefix} ${size} siteLivePosts ${neg ? "live" : "deletions"}`, shape: `siteLivePosts ${neg ? "live" : "deletions"}`, feed, start, size });
    }
}

async function freshDatabase() {
    const root = new Client({ connectionString: ROOT });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB} TEMPLATE loadtest_initcost`);
    await root.end();
    const admin = new Client({ connectionString: ADMIN });
    await admin.connect();
    await admin.query("CREATE EXTENSION IF NOT EXISTS pg_prewarm");
    await admin.query(`SELECT pg_prewarm(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'i')`);
    await admin.query("SELECT pg_stat_statements_reset()");
    return admin;
}

/** The pool's checkouts and their hold time, as queue-bench.ts counts them. */
function probedPool(max: number) {
    const pool = new Pool({ connectionString: APP, max, idleTimeoutMillis: 0 });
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
    return { pool, probe };
}

async function estimators(pool: Pool, store: PostgresStore, c: Case, hwm: number) {
    const factTypes: any = await (store as any).loadFactTypesFromFeed(c.feed);
    const roleMap: any = await (store as any).loadRolesFromFeed(c.feed, factTypes);
    const sql = sqlFromFeed(c.feed, c.start, SCHEMA, "", 2147483647, factTypes, roleMap, true);
    if (!sql) return null;
    const client = await pool.connect();
    try {
        await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        await client.query("SET LOCAL join_collapse_limit = 1");
        await client.query("SET LOCAL from_collapse_limit = 1");
        let t = performance.now();
        const { rows: ex } = await client.query(`EXPLAIN (FORMAT JSON) ${sql.sql}`, sql.parameters);
        const explainMs = performance.now() - t;
        const plan = ex[0]["QUERY PLAN"][0].Plan;
        const unordered = sql.sql.replace(/ ORDER BY bookmark ASC LIMIT \$\d+$/, "");
        if (unordered === sql.sql) throw new Error("no ordering to strip");
        const params = sql.parameters.slice(0, sql.parameters.length - 1);   // the limit is the last
        t = performance.now();
        const { rows: cnt } = await client.query(`SELECT count(*) AS n FROM (${unordered}) t`, params);
        const countMs = performance.now() - t;
        await client.query("COMMIT");
        // Caught up: a bookmark at the high-water mark.
        t = performance.now();
        await store.feed(c.feed, c.start, `${hwm}`);
        const fhatMs = performance.now() - t;
        return { explain_rows: plan["Plan Rows"], explain_cost: plan["Total Cost"], explain_ms: round(explainMs), count: Number(cnt[0].n), count_ms: round(countMs), fhat_ms: round(fhatMs) };
    } finally {
        client.release();
    }
}

async function main() {
    mkdirSync(out, { recursive: true });
    const file = `${out}/init.csv`;
    const write = (row: Record<string, any>) => {
        if (!existsSync(file)) appendFileSync(file, Object.keys(row).join(",") + "\n");
        appendFileSync(file, Object.values(row).join(",") + "\n");
    };
    const all = cases();
    const blog = all.filter(c => c.name.startsWith("seed "));
    for (let rep = 1; rep <= reps; rep++) {
        for (const load of loads) {
            const admin = await freshDatabase();
            const hwm = Number((await admin.query("SELECT max(fact_id) m FROM fact")).rows[0].m);
            const { pool, probe } = probedPool(10);
            const mech = createMechanism(pool, "log-forced");
            const estPool = new Pool({ connectionString: APP, max: 2 });
            const estStore = new PostgresStore(estPool, SCHEMA);
            // Background readers: a store of its own, with no log.
            const bgPool = new Pool({ connectionString: APP, max: readers + 1 });
            const bgStore = new PostgresStore(bgPool, SCHEMA);
            let stop = false, bgReads = 0;
            const rng = new Rng(100 + rep);
            const bg = load ? Array.from({ length: readers }, async () => {
                while (!stop) {
                    const c = blog[rng.int(blog.length)];
                    await bgStore.feed(c.feed, c.start, rng.next() < 0.5 ? "" : `${hwm}`);
                    bgReads++;
                }
            }) : [];
            const order = [...all];
            for (let i = order.length - 1; i > 0; i--) { const j = rng.int(i + 1); [order[i], order[j]] = [order[j], order[i]]; }
            const bg0 = performance.now(), reads0 = bgReads;
            for (const c of order) {
                const est = await estimators(estPool, estStore, c, hwm);
                const p0 = { ...probe }, cpu0 = postgresCpuSeconds(), t0 = performance.now();
                await mech.force(c.feed, c.start, "log");
                const wall = performance.now() - t0, cpu = postgresCpuSeconds() - cpu0;
                const last = (mech.store as any).feedLogController.stats().lastInit;
                const row = {
                    rep, load, name: c.name, shape: c.shape, size: c.size,
                    tuples: last.tuples, pages: last.pages,
                    wall_ms: round(wall), hold_ms: round(probe.holdMs - p0.holdMs), checkouts: probe.checkouts - p0.checkouts,
                    conn_ms: round(last.connectionMs), snapshot_ms: round(last.snapshotMs), append_ms: round(last.appendMs),
                    pg_cpu_ms: round(cpu * 1000, 0),
                    ...(est ?? {}),
                };
                write(row);
                console.log(`rep ${rep} load ${load} ${c.name}: ${row.tuples} tuples, conn ${row.conn_ms} ms (snapshot ${row.snapshot_ms}, append ${row.append_ms}), count ${est?.count} in ${est?.count_ms} ms, explain rows ${est?.explain_rows}`);
            }
            stop = true;
            await Promise.all(bg);
            if (load) console.log(`background: ${round(bgReads - reads0)} reads in ${round((performance.now() - bg0) / 1000)} s`);
            await Promise.all([pool.end(), estPool.end(), bgPool.end()]);
            await admin.end();
        }
    }
    const root = new Client({ connectionString: ROOT });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.end();
}
main().catch(e => { console.error(e); process.exit(1); });
