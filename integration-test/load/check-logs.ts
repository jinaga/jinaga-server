// Check every ready feed log in the load database against the feed query.
//
// For each instance whose row is `ready`, a fresh store adopts the existing log
// (force "log" finds the row ready and builds nothing) and pages it from the
// start; a store without the log pages the feed query. The two sets of tuples
// must be equal. Run it once the run's process has stopped (one process per
// database), to show that every save reached the logs; the fresh store
// adopts them as a restarted server would.
//
//   npx ts-node --transpile-only check-logs.ts [--limit N] [--out results/x]
//
// Prints one line per mismatching instance and a JSON summary; appends the
// summary to <out>/check-logs.csv when --out is given. Exit 1 on a mismatch.
import { FactReference, SpecificationParser } from "jinaga";
import { appendFileSync, existsSync, mkdirSync } from "fs";
import { Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { feedLogTrigger } from "../../src/feeds/feed-log/config";
import { APP_URI, SCHEMA } from "./common";

function opt(name: string, def: string): string {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

async function drain(store: PostgresStore, feed: any, start: FactReference[]): Promise<{ tuples: Set<string>; fromLog: boolean }> {
    const tuples = new Set<string>();
    let bookmark = "";
    let fromLog = false;
    for (let pages = 0; pages < 100000; pages++) {
        const page = await store.feed(feed, start, bookmark);
        if (page.bookmark.startsWith("L")) fromLog = true;
        page.tuples.forEach(t => tuples.add(t.facts.map(f => f.hash).join(",")));
        if (page.tuples.length === 0) return { tuples, fromLog };
        bookmark = page.bookmark;
    }
    throw new Error("the feed did not run dry");
}

async function main() {
    const limit = Number(opt("--limit", "100000"));
    const out = opt("--out", "");
    const label = opt("--label", "");
    const pool = new Pool({ connectionString: APP_URI, max: 4 });
    const logStore = new PostgresStore(pool, SCHEMA, undefined,
        feedLogTrigger({ enabled: true, initCostMs: 1e12, readSavingMs: 0 }));
    const fallback = new PostgresStore(pool, SCHEMA);
    const controller = logStore.feedLogController!;
    const { rows } = await pool.query(
        `SELECT instance_key, specification, givens FROM ${SCHEMA}.feed_log_instance` +
        ` WHERE state = 'ready' ORDER BY instance_id LIMIT $1`, [limit]);
    let checked = 0, mismatched = 0, notServed = 0, tuples = 0, missing = 0, extra = 0;
    for (const row of rows) {
        const parser = new SpecificationParser(row.specification);
        parser.skipWhitespace();
        const feed = parser.parseSpecification();
        const start: FactReference[] = row.givens;
        if (!await controller.force(feed, start, "log")) { notServed++; continue; }
        const log = await drain(logStore, feed, start);
        const expected = (await drain(fallback, feed, start)).tuples;
        if (!log.fromLog && expected.size > 0) { notServed++; continue; }
        checked++;
        tuples += expected.size;
        const miss = [...expected].filter(t => !log.tuples.has(t)).length;
        const ext = [...log.tuples].filter(t => !expected.has(t)).length;
        if (miss > 0 || ext > 0) {
            mismatched++;
            missing += miss;
            extra += ext;
            console.log(`MISMATCH ${row.instance_key.slice(0, 60)}: expected ${expected.size}, log ${log.tuples.size}, missing ${miss}, extra ${ext}`);
        }
    }
    const summary = { label, ready: rows.length, checked, not_served: notServed, tuples, mismatched, missing, extra };
    console.log(JSON.stringify(summary));
    if (out) {
        mkdirSync(out, { recursive: true });
        const path = `${out}/check-logs.csv`;
        if (!existsSync(path)) appendFileSync(path, Object.keys(summary).join(",") + "\n");
        appendFileSync(path, Object.values(summary).join(",") + "\n");
    }
    await pool.end();
    process.exit(mismatched > 0 ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(2); });
