// What one read of a feed costs in the written join order and newest first,
// by how far the bookmark is behind the high-water mark. Statement level: each
// order is prepared and run as PostgresStore.feed runs it (join order pinned,
// generic plan; newest first with NEWEST_FIRST_SETTINGS), and measured with
// EXPLAIN (ANALYZE, BUFFERS). The bookmark is the single position mark - gap.
//
//   LOAD_TEMPLATE=loadtest_queue ./reset.sh && npx ts-node --transpile-only newest-first.ts
//
// Feeds: the completions feed of one queue of each size (queue-seed.ts), and
// the deletions feed of siteLivePosts for the blog seed's largest, median and
// smallest site. One row per (feed, instance, gap, order) in
// <out>/plans.csv: median execution ms of 7 runs, buffers, rows.
import { appendFileSync, existsSync, mkdirSync } from "fs";
import { Client, Pool } from "pg";
import { FactReference, Specification } from "jinaga";
import { PostgresStore, NEWEST_FIRST_SETTINGS } from "../../src/postgres/postgres-store";
import { sqlFromFeed } from "../../src/postgres/specification-sql";
import { ADMIN_URI, APP_URI, loadManifest, SCHEMA, SHAPES, T } from "./common";
import { feedName, loadQueues, queueFeeds, queueRef } from "./queue";

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const out = arg("out", `${__dirname}/results/completions`);
const gaps = arg("gaps", "0,10,100,1000,10000").split(",").map(Number);
const runs = Number(arg("runs", "7"));

const literal = (p: any) => Array.isArray(p) ? `'{${p.map(Number).join(",")}}'::integer[]`
    : typeof p === "number" ? String(p) : `'${String(p).replace(/'/g, "''")}'`;

async function main() {
    const pool = new Pool({ connectionString: APP_URI, max: 2 });
    const store = new PostgresStore(pool, SCHEMA);
    const admin = new Client({ connectionString: ADMIN_URI });
    await admin.connect();
    const mark = Number((await admin.query("SELECT max(fact_id) AS m FROM fact")).rows[0].m);

    const cases: { shape: string; instance: string; feed: Specification; start: FactReference[] }[] = [];
    const completions = queueFeeds.find(f => feedName(f) === "completions")!;
    const bySize = new Map<number, ReturnType<typeof loadQueues>[number]>();
    for (const q of loadQueues()) if (!bySize.has(q.size)) bySize.set(q.size, q);
    for (const [size, q] of [...bySize.entries()].sort((a, b) => a[0] - b[0])) {
        cases.push({ shape: "queue completions", instance: `${size} items`, feed: completions, start: [queueRef(q)] });
    }
    const deletions = SHAPES.siteLivePosts.feeds.find(f =>
        !f.matches.some(m => m.conditions.some(c => c.type === "existential")))!;
    const sites = [...loadManifest().sites].sort((a, b) => b.postCount - a.postCount);
    for (const s of [sites[0], sites[Math.floor(sites.length / 2)], sites[sites.length - 1]]) {
        cases.push({ shape: "siteLivePosts deletions", instance: `${s.postCount} posts`, feed: deletions, start: [{ type: T.site, hash: s.hash }] });
    }

    mkdirSync(out, { recursive: true });
    const file = `${out}/plans.csv`;
    const write = (row: Record<string, any>) => {
        if (!existsSync(file)) appendFileSync(file, Object.keys(row).join(",") + "\n");
        appendFileSync(file, Object.values(row).join(",") + "\n");
    };
    let n = 0;
    for (const c of cases) {
        const factTypes: any = await (store as any).loadFactTypesFromFeed(c.feed);
        const roleMap: any = await (store as any).loadRolesFromFeed(c.feed, factTypes);
        for (const gap of gaps) {
            const sql = sqlFromFeed(c.feed, c.start, SCHEMA, `${mark - gap}`, 100, factTypes, roleMap, true)!;
            for (const [order, text] of [["written", sql.sql], ["newest-first", sql.newestFirst?.sql]] as const) {
                if (!text) continue;
                await admin.query("BEGIN");
                await admin.query("SET LOCAL join_collapse_limit = 1");
                await admin.query("SET LOCAL from_collapse_limit = 1");
                await admin.query("SET LOCAL plan_cache_mode = force_generic_plan");
                if (order === "newest-first") await admin.query(NEWEST_FIRST_SETTINGS);
                const name = `nf${n++}`;
                await admin.query(`PREPARE ${name} AS ${text}`);
                const args = sql.parameters.map(literal).join(",");
                await admin.query(`EXECUTE ${name}(${args})`);
                const samples: { ms: number; buffers: number; rows: number }[] = [];
                for (let r = 0; r < runs; r++) {
                    const { rows } = await admin.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ${name}(${args})`);
                    const plan = rows[0]["QUERY PLAN"][0];
                    samples.push({
                        ms: plan["Execution Time"],
                        buffers: plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"],
                        rows: plan.Plan["Actual Rows"],
                    });
                }
                await admin.query("ROLLBACK");
                samples.sort((a, b) => a.ms - b.ms);
                const median = samples[Math.floor(samples.length / 2)];
                write({ shape: c.shape, instance: c.instance, gap, order, exec_ms: median.ms.toFixed(3), buffers: median.buffers, rows: median.rows });
                console.log(`${c.shape} ${c.instance} gap ${gap} ${order}: ${median.ms.toFixed(3)} ms, ${median.buffers} buffers, ${median.rows} rows`);
            }
        }
    }
    await admin.end();
    await pool.end();
}
main().catch(e => { console.error(e); process.exit(1); });
