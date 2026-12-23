// The Node process's peak resident memory during one feed log init.
//
//   ./init-cost-seed.sh        # once: template loadtest_initcost
//   npx ts-node --transpile-only init-rss.ts --case "queue-done 100000 completions" [--reps 3]
//
// Per repetition, in a fresh process of its own (the script re-runs itself),
// copies the template into database initrss, prewarms it, builds a store with
// the log forced, as init-cost.ts does. Then it forces the log and samples the RSS every
// 5 ms until the init is done. Prints one line per repetition: RSS before the
// init, the highest sample, the process's own peak (`maxRSS`), and the init's
// connection ms. Run it from each checkout to compare them.
import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { Client, Pool } from "pg";
import { round, SCHEMA, SEED_DIR, SHAPES, T } from "./common";
import { createMechanism } from "./mechanism";
import { feedName, Q, queueFeeds } from "./queue";

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const name = arg("case", "queue-done 100000 completions");
const reps = Number(arg("reps", "3"));
const PORT = process.env.LOAD_PGPORT ?? "5432";
const DB = "initrss";

function find() {
    const entries: { kind: string; hash: string; size: number }[] = JSON.parse(readFileSync(`${SEED_DIR}/init-cost-manifest.json`, "utf8"));
    for (const e of entries) {
        if (e.kind === "queue-done" || e.kind === "queue-open") {
            for (const feed of queueFeeds) {
                if (`${e.kind} ${e.size} ${feedName(feed)}` === name) return { feed, start: [{ type: Q.queue, hash: e.hash }] };
            }
        } else if (e.kind === "site" && `site ${e.size} sitePosts` === name) {
            return { feed: SHAPES.sitePosts.feeds[0], start: [{ type: T.site, hash: e.hash }] };
        }
    }
    throw new Error(`no case ${name}`);
}

async function once() {
    const root = new Client({ connectionString: `postgresql://postgres@localhost:${PORT}/postgres` });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
    await root.query(`CREATE DATABASE ${DB} TEMPLATE loadtest_initcost`);
    const admin = new Client({ connectionString: `postgresql://postgres@localhost:${PORT}/${DB}` });
    await admin.connect();
    await admin.query("CREATE EXTENSION IF NOT EXISTS pg_prewarm");
    await admin.query(`SELECT pg_prewarm(c.oid) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind IN ('r', 'i')`);
    await admin.end();
    const pool = new Pool({ connectionString: `postgresql://dev:devpw@localhost:${PORT}/${DB}`, max: 4 });
    const mech = createMechanism(pool, "log-forced");
    const { feed, start } = find();
    try {
        (global as any).gc?.();
        const before = process.memoryUsage().rss;
        let peak = before;
        const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
        await mech.force(feed, start, "log");
        clearInterval(timer);
        peak = Math.max(peak, process.memoryUsage().rss);
        const last = (mech.store as any).feedLogController.stats().lastInit;
        const mb = (b: number) => round(b / 1048576, 1);
        console.log(`${name}: ${last.tuples} tuples, ${last.pages} statements, conn ${round(last.connectionMs)} ms;` +
            ` rss before ${mb(before)} MB, peak ${mb(peak)} MB (+${mb(peak - before)}), maxRSS ${mb(process.resourceUsage().maxRSS * 1024)} MB`);
    } finally {
        await pool.end();
        await root.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
        await root.end();
    }
}

if (process.argv.includes("--once")) {
    once().catch(e => { console.error(e); process.exit(1); });
} else {
    for (let rep = 0; rep < reps; rep++) {
        process.stdout.write(execFileSync("npx", ["ts-node", "--transpile-only", __filename, ...process.argv.slice(2), "--once"],
            { cwd: __dirname, encoding: "utf8" }));
    }
}
