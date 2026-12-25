// The backfill's statements, before and after it became one, by feed: what
// each walks (shared buffers, from EXPLAIN (ANALYZE, BUFFERS)), how long it
// ran, which join and scan nodes the planner chose, and whether the one
// statement returns the paged loop's rows in the paged loop's order.
//
//   ./init-cost-seed.sh        # once: template loadtest_initcost
//   npx ts-node --transpile-only backfill-plans.ts [--only <name part>] [--plans <dir>]
//
// Copies the template into database bfplan, prewarms it, and per case
// (init-cost.ts's cases) runs, each in a REPEATABLE READ READ ONLY
// transaction:
//
// - `paged`: the loop the backfill ran before, sqlFromFeed with a limit of
//   10,000 from the empty bookmark, each next statement from the last row's
//   bookmark, under join_collapse_limit and from_collapse_limit 1;
// - `one`: the statement `backfill`, under the same two settings only;
// - `pinned`: the statement `backfill` under the feed log's settings,
//   nested loops only and no JIT besides (BACKFILL_SETTINGS).
//
// One row per case and variant in <out>/plans.csv; with --plans, each
// variant's text plan of the largest cases in that directory.
import { Client } from "pg";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { FactReference, Specification } from "jinaga";
import { Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { sqlFromFeed } from "../../src/postgres/specification-sql";
import { loadManifest, round, SCHEMA, SEED_DIR, SHAPES, T } from "./common";
import { feedName, Q, queueFeeds } from "./queue";

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const out = arg("out", `${__dirname}/results/backfill-one-pass`);
const only = arg("only", "");
const plansDir = arg("plans", "");
const PORT = process.env.LOAD_PGPORT ?? "5432";
const DB = "bfplan";
const APP = `postgresql://dev:devpw@localhost:${PORT}/${DB}`;
const ADMIN = `postgresql://postgres@localhost:${PORT}/${DB}`;
const ROOT = `postgresql://postgres@localhost:${PORT}/postgres`;
const COLLAPSE = "SELECT set_config('join_collapse_limit', '1', true), set_config('from_collapse_limit', '1', true)";
const PINNED = COLLAPSE + ", set_config('enable_hashjoin', 'off', true), set_config('enable_mergejoin', 'off', true), set_config('jit', 'off', true)";

interface Case { name: string; feed: Specification; start: FactReference[]; size: number; }

function cases(): Case[] {
    const entries: { kind: string; hash: string; size: number }[] = JSON.parse(readFileSync(`${SEED_DIR}/init-cost-manifest.json`, "utf8"));
    const list: Case[] = [];
    const seen = new Set<string>();
    const site = (prefix: string, hash: string, size: number) => {
        const start = [{ type: T.site, hash }];
        list.push({ name: `${prefix} ${size} sitePosts`, feed: SHAPES.sitePosts.feeds[0], start, size });
        for (const feed of SHAPES.siteLivePosts.feeds) {
            const neg = feed.matches.some(m => m.conditions.some(c => c.type === "existential"));
            list.push({ name: `${prefix} ${size} siteLivePosts ${neg ? "live" : "deletions"}`, feed, start, size });
        }
    };
    for (const e of entries) {
        const tag = `${e.kind}-${e.size}`;
        if (seen.has(tag)) continue;
        seen.add(tag);
        if (e.kind === "queue-done" || e.kind === "queue-open") {
            for (const feed of queueFeeds) {
                list.push({ name: `${e.kind} ${e.size} ${feedName(feed)}`, feed, start: [{ type: Q.queue, hash: e.hash }], size: e.size });
            }
        } else if (e.kind === "site") {
            site("site", e.hash, e.size);
        } else {
            list.push({ name: `post ${e.size} postComments`, feed: SHAPES.postComments.feeds[0], start: [{ type: T.post, hash: e.hash }], size: e.size });
        }
    }
    const m = loadManifest();
    const sites = [...m.sites].sort((a, b) => b.postCount - a.postCount);
    site("seed site", sites[0].hash, sites[0].postCount);
    return list.filter(c => !only || c.name.includes(only));
}

interface Walk { buffers: number; ms: number; nodes: Set<string>; text: string[]; }

function nodesOf(plan: any, into: Set<string>) {
    const t: string = plan["Node Type"];
    if (/Join|Nested Loop/.test(t)) into.add(t);
    if (t === "Seq Scan") into.add(`Seq Scan ${plan["Relation Name"]}`);
    if (plan["JIT"]) into.add("JIT");
    for (const p of plan.Plans ?? []) nodesOf(p, into);
}

async function explain(client: Client, sql: string, parameters: any[], walk: Walk) {
    const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, parameters);
    const top = rows[0]["QUERY PLAN"][0];
    walk.buffers += (top.Plan["Shared Hit Blocks"] ?? 0) + (top.Plan["Shared Read Blocks"] ?? 0);
    walk.ms += top["Execution Time"];
    nodesOf(top.Plan, walk.nodes);
    if (top.JIT) walk.nodes.add("JIT");
    if (plansDir) {
        const { rows: text } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, COSTS OFF) ${sql}`, parameters);
        walk.text.push(text.map(r => r["QUERY PLAN"]).join("\n"));
    }
}

async function main() {
    mkdirSync(out, { recursive: true });
    if (plansDir) mkdirSync(plansDir, { recursive: true });
    const root = new Client({ connectionString: ROOT });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB} TEMPLATE loadtest_initcost`);
    const admin = new Client({ connectionString: ADMIN });
    await admin.connect();
    await admin.query("CREATE EXTENSION IF NOT EXISTS pg_prewarm");
    await admin.query(`SELECT pg_prewarm(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'i')`);
    await admin.end();
    const pool = new Pool({ connectionString: APP, max: 2 });
    const store = new PostgresStore(pool, SCHEMA);
    const client = new Client({ connectionString: APP });
    await client.connect();
    const file = `${out}/plans.csv`;
    if (!existsSync(file)) appendFileSync(file, "case,size,variant,statements,rows,buffers,ms,nodes,same\n");
    try {
        for (const c of cases()) {
            const factTypes: any = await (store as any).loadFactTypesFromFeed(c.feed);
            const roleMap: any = await (store as any).loadRolesFromFeed(c.feed, factTypes);
            const idOrderValidated: boolean = await (store as any).idOrderValidated();
            const first = sqlFromFeed(c.feed, c.start, SCHEMA, "", 10000, factTypes, roleMap, idOrderValidated);
            if (!first) continue;
            const key = (r: any) => first.labels.map(l => r[`hash${l.index}`]).join(",") + "@" + (r.bookmark as number[]).join(".");

            // Before: the paged loop, its rows and what each statement walked.
            await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
            await client.query(COLLAPSE);
            const paged: string[] = [];
            const pw: Walk = { buffers: 0, ms: 0, nodes: new Set(), text: [] };
            let statements = 0, bookmark = "";
            while (true) {
                const sql = sqlFromFeed(c.feed, c.start, SCHEMA, bookmark, 10000, factTypes, roleMap, idOrderValidated)!;
                await explain(client, sql.sql, sql.parameters, pw);
                const { rows } = await client.query(sql.sql, sql.parameters);
                statements++;
                paged.push(...rows.map(key));
                if (rows.length < 10000) break;
                bookmark = (rows[rows.length - 1].bookmark as number[]).join(".");
            }
            await client.query("COMMIT");
            const record = (variant: string, n: number, rows: number, w: Walk, same: string) => {
                appendFileSync(file, [c.name, c.size, variant, n, rows, w.buffers, round(w.ms), [...w.nodes].sort().join("|"), same].join(",") + "\n");
                console.log(`${c.name} ${variant}: ${n} statements, ${rows} rows, ${w.buffers} buffers, ${round(w.ms)} ms, ${[...w.nodes].sort().join("|")} ${same}`);
                if (plansDir && c.size >= 10000) writeFileSync(`${plansDir}/${c.name.replace(/ /g, "_")}.${variant}.txt`, w.text.join("\n\n-- next statement --\n\n") + "\n");
            };
            record("paged", statements, paged.length, pw, "");

            // After: the one statement, with and without the pinned methods.
            for (const [variant, settings] of [["one", COLLAPSE], ["pinned", PINNED]] as const) {
                await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
                await client.query(settings);
                const w: Walk = { buffers: 0, ms: 0, nodes: new Set(), text: [] };
                await explain(client, first.backfill.sql, first.backfill.parameters, w);
                const { rows } = await client.query(first.backfill.sql, first.backfill.parameters);
                await client.query("COMMIT");
                const keys = rows.map(key);
                const same = keys.length === paged.length && keys.every((k, i) => k === paged[i]) ? "same" : "DIFFERENT";
                record(variant, 1, keys.length, w, same);
            }
        }
    } finally {
        await client.end();
        await pool.end();
        await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
        await root.end();
    }
}
main().catch(e => { console.error(e); process.exit(1); });
