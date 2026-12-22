// Write-cost microbenchmark of the feed log: no readers, closed-loop writers.
//
// One process logs k instances of each chosen shape (every feed of the
// shape), then, for each writer count W and each fact type, runs W writers
// saving facts of that one type for a warm-up and a measured window. Every
// segment writes one row to writecost.csv: save latency, Postgres CPU per save
// (/proc, whole cluster), pg_stat_statements sums by statement category, and
// the log's own breakdown of afterSave (FeedLogController.stats().write).
//
//   npx ts-node --transpile-only writecost.ts --shapes sitePosts --k 10
//   npx ts-node --transpile-only writecost.ts --mechanism fallback
//
// Write targets are uniform over the population (sites for posts, posts for
// titles and comments, live posts for deletions), so a fraction k/N of the
// relevant saves lands in a logged instance.
import { FactRecord, FactReference, Specification } from "jinaga";
import { performance } from "perf_hooks";
import { Client, Pool } from "pg";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { shapeKey } from "../../src/feeds/feed-identity";
import {
    ADMIN_URI, APP_URI, DB, latencySummary, loadManifest, mk, postgresCpuSeconds, Rng, round, ShapeName, SHAPES, sleep, T
} from "./common";
import { createMechanism, MechanismName } from "./mechanism";

function opt(name: string, def: string): string {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}

const O = {
    mechanism: opt("--mechanism", "log") as MechanismName,
    shapes: opt("--shapes", "").split(",").filter(s => s.length > 0) as ShapeName[],
    k: opt("--k", "0"),
    writers: opt("--writers", "1,4,16").split(",").map(Number),
    types: opt("--types", "title,post,comment,deletion").split(","),
    duration: Number(opt("--duration", "10")),
    warmup: Number(opt("--warmup", "2")),
    idle: Number(opt("--idle", "4")),
    pool: Number(opt("--pool", "20")),
    pinConcurrency: Number(opt("--pin-concurrency", "8")),
    rep: Number(opt("--rep", "1")),
    seed: Number(opt("--seed", "11")),
    label: opt("--label", ""),
    // Every post goes to the first site pinned, so every relevant save lands
    // in one logged instance: W writers contend for its lock.
    hot: process.argv.includes("--hot"),
    out: opt("--out", `${__dirname}/results`),
};

type FactType = "title" | "post" | "comment" | "deletion";

// ---------------------------------------------------------------- statements

/** Statement categories, first match wins. Anything else is the save's own work. */
const CATEGORIES: [string, RegExp][] = [
    ["txctl", /^(BEGIN|COMMIT|ROLLBACK)$/i],
    // Since the shape set moved into the database: one read per save.
    ["shapes", /FROM public\.feed_log_shape/],
    // Before the write-path fixes the lookup selected by fact type; since, by instance key.
    ["lookup", /FROM public\.feed_log_instance WHERE (state <> \S+ AND fact_types|instance_key = ANY)/],
    ["factid", /AS v \(name, hash\)/],
    // The append in one transaction: its instance lock and its insert.
    ["append", /^SELECT instance_id, next_position, watermark FROM .* FOR UPDATE|^WITH x AS .* fresh AS/],
    ["remove", /^SELECT instance_id, generation FROM public\.feed_log_instance .* FOR UPDATE/],
    ["reserve", /SELECT instance_id, generation, next_position FROM|SET next_position|INSERT INTO public\.feed_log_reservation/],
    ["remove", /INSERT INTO public\.feed_log_tuple .*removed\)/],
    ["insert", /UPDATE public\.feed_log_reservation r SET status|INSERT INTO public\.feed_log_tuple/],
    ["resolve", /next_position, watermark FROM|DELETE FROM public\.feed_log_reservation|FROM public\.feed_log_reservation WHERE|SET watermark/],
    // Feed SQL (sqlFromFeed) selects hashN/idN columns of joined facts; the
    // save's statements do not. Only inverses run feed SQL in this benchmark.
    ["inverse", /^SELECT f\d+\.hash as hash\d+/i],
];
const CATEGORY_NAMES = [...CATEGORIES.map(c => c[0]), "save"];

function categorize(query: string): string {
    for (const [name, re] of CATEGORIES) if (re.test(query)) return name;
    return "save";
}

async function statementsByCategory(admin: Client) {
    const { rows } = await admin.query(`
        SELECT s.calls, s.plans, s.total_exec_time, s.total_plan_time, regexp_replace(s.query, '\\s+', ' ', 'g') AS query
        FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
        WHERE d.datname = current_database() AND s.query NOT ILIKE '%pg_stat_statements%'`);
    const out: Record<string, { calls: number; plans: number; ms: number; planMs: number }> = {};
    for (const c of CATEGORY_NAMES) out[c] = { calls: 0, plans: 0, ms: 0, planMs: 0 };
    for (const r of rows) {
        const c = categorize(String(r.query).trim());
        out[c].calls += Number(r.calls);
        out[c].plans += Number(r.plans);
        out[c].ms += Number(r.total_exec_time);
        out[c].planMs += Number(r.total_plan_time);
    }
    return { out, rows };
}

// ---------------------------------------------------------------- CSV

function csvCell(v: any): string {
    if (v === null || v === undefined) return "";
    const s = String(v).replace(/\s*\n\s*/g, " ");
    return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function appendCsv(file: string, row: Record<string, any>) {
    mkdirSync(O.out, { recursive: true });
    const path = `${O.out}/${file}`;
    if (!existsSync(path)) appendFileSync(path, Object.keys(row).join(",") + "\n");
    const text = readFileSync(path, "utf8");
    const newline = text.indexOf("\n");
    let header = text.slice(0, newline).split(",");
    const extra = Object.keys(row).filter(k => !header.includes(k));
    if (extra.length > 0) {
        const body = text.slice(newline + 1).split("\n").filter(l => l.length > 0);
        header = [...header, ...extra];
        writeFileSync(path, [header.join(","), ...body.map(l => l + ",".repeat(extra.length))].join("\n") + "\n");
    }
    appendFileSync(path, header.map(k => csvCell(row[k] ?? "")).join(",") + "\n");
}

// ---------------------------------------------------------------- main

async function main() {
    const manifest = loadManifest();
    const rng = new Rng(O.seed * 1000 + O.rep);
    const posts = manifest.posts.map(p => ({ hash: p.hash, site: p.site, lastTitle: p.lastTitle as string | null }));
    const live = manifest.posts.map((p, i) => p.deleted ? -1 : i).filter(i => i >= 0);
    let counter = 0;
    const epoch = Date.now();
    const fresh = () => new Date(epoch + counter++).toISOString();
    let hotSite = -1;

    const make: Record<FactType, () => FactRecord> = {
        post: () => {
            const site = hotSite >= 0 ? hotSite : rng.int(manifest.sites.length);
            const f = mk.post({ type: T.site, hash: manifest.sites[site].hash }, fresh());
            posts.push({ hash: f.hash, site, lastTitle: null });
            live.push(posts.length - 1);
            return f;
        },
        title: () => {
            const p = posts[rng.int(posts.length)];
            const f = mk.title({ type: T.post, hash: p.hash }, `Title c${counter++}`,
                p.lastTitle ? [{ type: T.title, hash: p.lastTitle }] : []);
            p.lastTitle = f.hash;
            return f;
        },
        comment: () => {
            const p = posts[rng.int(posts.length)];
            const author = { type: T.user, hash: manifest.users[rng.int(manifest.users.length)] };
            return mk.comment({ type: T.post, hash: p.hash }, author, `comment c${counter}`, fresh());
        },
        deletion: () => {
            const p = live.splice(rng.int(live.length), 1)[0];
            return mk.postDeleted({ type: T.post, hash: posts[p].hash });
        },
    };

    const pool = new Pool({ connectionString: APP_URI, max: O.pool, idleTimeoutMillis: 0 });
    const admin = new Client({ connectionString: ADMIN_URI });
    await admin.connect();
    // Planning time per statement, for this database only (reset.sh recreates
    // it). Set before the pool's first connection, so every session has it.
    await admin.query(`ALTER DATABASE ${DB} SET pg_stat_statements.track_planning = on`);
    // log-forced: default mode "log" would log an instance at its first read;
    // there are no reads here, so the mode only matters for pins.
    const mech = createMechanism(pool, O.mechanism === "fallback" ? "fallback" : "log-forced");
    const ctl: any = O.mechanism === "fallback" ? null : (mech.store as any).feedLogController;

    // Pin k instances of each shape, every feed of the shape on the same givens.
    const feedNames = new Map<string, string>();
    let pinned = 0;
    let pinMs = 0;
    for (const name of O.shapes) {
        const shape = SHAPES[name];
        shape.feeds.forEach((f, i) => feedNames.set(shapeKey(f), shape.feeds.length > 1 ? `${name}.${i}` : name));
        const population = shape.givenType === T.post ? manifest.posts.length : manifest.sites.length;
        const k = O.k === "all" ? population : Math.min(population, Number(O.k));
        const order = Array.from({ length: population }, (_, i) => i);
        for (let i = 0; i < k; i++) {               // partial Fisher-Yates
            const j = i + rng.int(population - i);
            [order[i], order[j]] = [order[j], order[i]];
        }
        if (O.hot && hotSite < 0 && shape.givenType === T.site && k > 0) hotSite = order[0];
        const starts: FactReference[][] = order.slice(0, k).map(i => [shape.givenType === T.post
            ? { type: T.post, hash: manifest.posts[i].hash }
            : { type: T.site, hash: manifest.sites[i].hash }]);
        const jobs: [Specification, FactReference[]][] = starts.flatMap(s => shape.feeds.map(f => [f, s] as [Specification, FactReference[]]));
        const t0 = performance.now();
        let next = 0;
        await Promise.all(Array.from({ length: O.pinConcurrency }, async () => {
            while (next < jobs.length) {
                const [f, s] = jobs[next++];
                await mech.force(f, s, "log");
            }
        }));
        pinMs += performance.now() - t0;
        pinned += jobs.length;
    }
    if (ctl) {
        const st = ctl.stats();
        if (st.readyInstances !== pinned) throw new Error(`pinned ${pinned} feed instances but ${st.readyInstances} are ready`);
    }
    const kLabel = O.mechanism === "fallback" ? "off" : O.k;
    const shapesLabel = O.shapes.length ? O.shapes.join("+") : "none";
    console.log(`pinned ${pinned} feed instances (${shapesLabel}, k=${kLabel}) in ${(pinMs / 1000).toFixed(1)} s`);
    // Statistics for the log tables as pinned, as autovacuum would give a
    // running server: otherwise a statement prepared while they were empty
    // keeps a plan that scans them whole until autovacuum analyzes them.
    await admin.query("ANALYZE public.feed_log_instance, public.feed_log_tuple, public.feed_log_shape");
    await admin.query("CHECKPOINT");

    // Background CPU of the cluster with no load.
    const idle0 = postgresCpuSeconds();
    const ti = performance.now();
    await sleep(O.idle * 1000);
    const idleCpuPerS = (postgresCpuSeconds() - idle0) / ((performance.now() - ti) / 1000);

    const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}_writecost_${O.mechanism}_${shapesLabel}_k${kLabel}_rep${O.rep}${O.label ? "_" + O.label : ""}`;
    for (const W of O.writers) {
        for (const type of O.types as FactType[]) {
            let measuring = false;
            let stop = false;
            const lat: number[] = [];
            let saves = 0;
            let errors = 0;
            const writer = async () => {
                while (!stop) {
                    const f = make[type]();
                    const t0 = performance.now();
                    try {
                        await mech.store.save([{ fact: f, signatures: [] }]);
                        if (measuring) { lat.push(performance.now() - t0); saves++; }
                    }
                    catch (e: any) {
                        errors++;
                        if (errors < 3) console.error(`[write] ${e?.stack ?? e}`);
                    }
                }
            };
            const loops = Array.from({ length: W }, writer);
            await sleep(O.warmup * 1000);
            await admin.query("SELECT pg_stat_statements_reset()");
            const w0 = ctl ? ctl.stats() : null;
            const cpu0 = postgresCpuSeconds();
            const node0 = process.cpuUsage();
            const t0 = performance.now();
            measuring = true;
            await sleep(O.duration * 1000);
            measuring = false;
            const elapsed = (performance.now() - t0) / 1000;
            const pgCpu = postgresCpuSeconds() - cpu0;
            const node = process.cpuUsage(node0);
            const w1 = ctl ? ctl.stats() : null;
            const pss = await statementsByCategory(admin);
            stop = true;
            await Promise.all(loops);

            const l = latencySummary(lat);
            const per = (x: number) => round(x / Math.max(1, saves), 4);
            const row: Record<string, any> = {
                run_id: runId, timestamp: new Date().toISOString(), mechanism: O.mechanism, shapes: shapesLabel,
                k: kLabel, feed_instances: pinned, rep: O.rep, label: O.label, writers: W, fact_type: type,
                duration_s: round(elapsed, 2), saves, errors, saves_per_s: round(saves / elapsed, 1),
                lat_p50_ms: round(l.p50), lat_p95_ms: round(l.p95), lat_p99_ms: round(l.p99), lat_mean_ms: round(l.mean),
                pg_cpu_s: round(pgCpu, 2), idle_cpu_per_s: round(idleCpuPerS, 4),
                pg_cpu_ms_per_save: per(pgCpu * 1000),
                pg_cpu_ms_per_save_net: per((pgCpu - idleCpuPerS * elapsed) * 1000),
                node_cpu_ms_per_save: per((node.user + node.system) / 1000),
                pin_s: round(pinMs / 1000, 2),
            };
            for (const c of CATEGORY_NAMES) {
                row[`pss_${c}_calls_per_save`] = per(pss.out[c].calls);
                row[`pss_${c}_ms_per_save`] = per(pss.out[c].ms);
                row[`pss_${c}_plan_ms_per_save`] = per(pss.out[c].planMs);
                row[`pss_${c}_plans_per_save`] = per(pss.out[c].plans);
            }
            if (w0 && w1) {
                const a = w0.write, b = w1.write;
                const d = (k: string) => b[k] - a[k];
                row.as_saves = d("saves");
                row.as_with_logged = d("savesWithLogged");
                // reserve/insert/resolve: #158's three transactions (before the
                // append in one transaction); append: the one transaction.
                for (const k of ["totalMs", "lookupMs", "factIdMs", "removeMs", "reserveMs", "insertMs", "resolveMs", "appendMs"]) {
                    row[`as_${k.replace(/Ms$/, "")}_ms_per_save`] = b[k] === undefined ? "" : per(d(k));
                }
                for (const k of ["lookupStatements", "factIdStatements", "removeStatements", "reserveStatements", "insertStatements", "resolveStatements", "appendStatements"]) {
                    row[`as_${k.replace(/Statements$/, "")}_stmts_per_save`] = b[k] === undefined ? "" : per(d(k));
                }
                row.as_legacy_evictions = b.legacyEvictions === undefined ? "" : d("legacyEvictions");
                row.as_lookup_rows_per_save = per(d("lookupRows"));
                // Counters added with the write-path fixes; absent (NaN → "") before.
                row.as_skipped_per_save = b.savesSkipped === undefined ? "" : per(d("savesSkipped"));
                row.as_lookup_keys_per_save = b.lookupKeys === undefined ? "" : per(d("lookupKeys"));
                row.as_acquisitions_per_save = b.acquisitions === undefined ? "" : per(d("acquisitions"));
                row.as_pool_wait_ms_per_save = b.poolWaitMs === undefined ? "" : per(d("poolWaitMs"));
                row.as_shapes_ms_per_save = b.shapesMs === undefined ? "" : per(d("shapesMs"));
                row.as_shapes_stmts_per_save = b.shapesStatements === undefined ? "" : per(d("shapesStatements"));
                row.as_appends_per_save = per(d("appends"));
                row.appended_per_save = per(w1.appendedTuples - w0.appendedTuples);
                row.removed_per_save = per(w1.removedTuples - w0.removedTuples);
                let invMs = 0, invStmts = 0, invRows = 0, invMatched = 0;
                const detail: string[] = [];
                for (const [key, v] of Object.entries<any>(b.inverses)) {
                    const before = a.inverses[key] ?? { ms: 0, statements: 0, rows: 0, matched: 0 };
                    const ms = v.ms - before.ms, st = v.statements - before.statements;
                    invMs += ms; invStmts += st; invRows += v.rows - before.rows; invMatched += v.matched - before.matched;
                    if (st > 0) detail.push(`${feedNames.get(key) ?? key.slice(0, 8)}=${round(ms / Math.max(1, saves), 3)}ms/${round(st / Math.max(1, saves), 2)}q`);
                }
                row.as_inverse_ms_per_save = per(invMs);
                row.as_inverse_stmts_per_save = per(invStmts);
                row.as_inverse_rows_per_save = per(invRows);
                row.as_inverse_matched_per_save = per(invMatched);
                row.as_inverse_by_feed = detail.join(";");
            }
            appendCsv("writecost.csv", row);
            if (W === O.writers[0]) {
                for (const r of pss.rows) appendCsv("writecost-statements.csv", {
                    run_id: runId, writers: W, fact_type: type, category: categorize(String(r.query).trim()),
                    calls: r.calls, plans: r.plans, total_exec_ms: round(Number(r.total_exec_time), 2),
                    total_plan_ms: round(Number(r.total_plan_time), 2), query: String(r.query).slice(0, 300),
                });
            }
            console.log(`W=${W} ${type}: ${saves} saves, p50 ${round(l.p50)} ms, pg ${row.pg_cpu_ms_per_save_net} ms/save` +
                (row.as_total_ms_per_save !== undefined ? `, afterSave ${row.as_total_ms_per_save} ms (lookup ${row.as_lookup_ms_per_save}, inverse ${row.as_inverse_ms_per_save}, reserve/insert/resolve ${row.as_reserve_ms_per_save}/${row.as_insert_ms_per_save}/${row.as_resolve_ms_per_save}, append ${row.as_append_ms_per_save})` : ""));
        }
    }
    await admin.end();
    await pool.end();
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
