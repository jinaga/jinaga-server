// Workers polling work queues through the real HTTP route, where writes are
// rare and nearly every poll finds nothing.
//
// The queues are queue-seed.ts's: items under a queue, each completed, so the
// open-work feed is empty while its history grows. Each of K workers per
// queue polls both feeds of the queue specification (GET /jinaga/feeds/:hash,
// one page, from its own bookmarks) every --period-s seconds, and drains a
// feed when a page is not empty. A producer adds items to each queue at
// --rate items per second (Poisson); the first worker that finds an item
// completes it, so the queue empties again. Workers start caught up, from a
// bookmark at the store's high-water mark: the five-minute reconnect of a
// worker that has been running.
//
// Time compression: --compress c divides the poll period and multiplies the
// write rate by c, so the ratio of polls to writes is the real one; for the
// cost-based trigger (mechanism log) the trigger's horizon and sweep are
// divided by c too. The server is worker-server.ts, a process of its own.
//
//   LOAD_TEMPLATE=loadtest_queue ./reset.sh
//   npx ts-node --transpile-only queue-worker.ts --mechanism fallback --history 10000 -K 5 --rate 0.000278 --compress 150
//
// mechanism: fallback | log-forced (--cache 0|1) | log (the cost-based
// trigger, after --settle-s). One row per run in <out>/runs.csv.
import { Client } from "pg";
import { spawn, ChildProcess } from "child_process";
import { appendFileSync, existsSync, mkdirSync } from "fs";
import * as http from "http";
import { performance } from "perf_hooks";
import { describeDeclaration, describeSpecification, FactReference } from "jinaga";
import { ADMIN_URI, latencySummary, postgresCpuSeconds, ref, Rng, round, sleep } from "./common";
import { feedName, loadQueues, mq, queueFeeds, queueRef, queueSpecification, Q } from "./queue";
import { keyOf } from "./mechanism";

function opt(name: string, def: string): string {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}
const num = (name: string, def: number) => Number(opt(name, String(def)));
const O = {
    mechanism: opt("--mechanism", "fallback"),
    cache: opt("--cache", "1"),
    history: num("--history", 1000),
    queues: num("--queues", 2),
    K: num("-K", 5),
    periodS: num("--period-s", 300),
    rate: num("--rate", 1 / 3600),           // nominal items / s / queue
    compress: num("--compress", 150),
    duration: num("--duration", 30),
    warmup: num("--warmup", 10),
    settleS: num("--settle-s", 0),
    pool: num("--pool", 10),
    port: num("--port", 8124),
    seed: num("--seed", 5),
    label: opt("--label", ""),
    rep: num("--rep", 1),
    trigger: opt("--trigger", "{}"),
    out: opt("--out", `${__dirname}/results/queue-worker`),
};
const rng = new Rng(O.seed);
const base = `http://127.0.0.1:${O.port}`;
const agent = new http.Agent({ keepAlive: true, maxSockets: 256 });

function request(method: string, path: string, body: string | null, contentType: string): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request(base + path, {
            method, agent,
            headers: { "Content-Type": contentType, Accept: "application/json", ...(body !== null ? { "Content-Length": Buffer.byteLength(body) } : {}) },
        }, res => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", c => text += c);
            res.on("end", () => resolve({ status: res.statusCode ?? 0, text }));
        });
        req.on("error", reject);
        if (body !== null) req.write(body);
        req.end();
    });
}
const getJson = async (path: string) => JSON.parse((await request("GET", path, null, "application/json")).text);
const postJson = async (path: string, body: any) => {
    const r = await request("POST", path, JSON.stringify(body), "application/json");
    if (r.status >= 300) throw new Error(`${path}: ${r.status} ${r.text.slice(0, 200)}`);
    return /^\s*[\[{]/.test(r.text) ? JSON.parse(r.text) : r.text;
};

let stopping = false;
async function startServer(trigger: string): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", `${__dirname}/worker-server.ts`,
        "--port", String(O.port), "--mechanism", O.mechanism, "--pool", String(O.pool), "--trigger", trigger, "--cache", O.cache],
        { cwd: __dirname, stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.on("data", d => process.stderr.write(`[server] ${d}`));
    await new Promise<void>((resolve, reject) => {
        child.stdout!.on("data", d => { if (String(d).includes("listening")) resolve(); });
        child.on("exit", code => reject(new Error(`server exited ${code}`)));
    });
    child.removeAllListeners("exit");
    child.on("exit", code => { if (!stopping) { console.error(`server exited ${code}`); process.exit(2); } });
    return child;
}

// ---------------------------------------------------------------- workload

interface Queue { ref: FactReference; hashes: string[]; created: Map<string, number>; }
let measuring = false;
const m = { polls: 0, empty: 0, pages: 0, items: 0, completions: 0, delivered: [] as number[], pollMs: [] as number[] };

async function poll(q: Queue, bookmarks: string[]) {
    for (let f = 0; f < q.hashes.length; f++) {
        while (true) {
            const t0 = performance.now();
            const page = await getJson(`/jinaga/feeds/${q.hashes[f]}?b=${encodeURIComponent(bookmarks[f])}`);
            if (measuring) { m.pages++; m.pollMs.push(performance.now() - t0); }
            bookmarks[f] = page.bookmark;
            const found: { type: string; hash: string }[] = page.references ?? [];
            if (found.length === 0) break;
            for (const r of found) {
                if (r.type !== Q.item) continue;
                const at = q.created.get(r.hash);
                if (at !== undefined) {
                    q.created.delete(r.hash);
                    if (measuring) m.delivered.push(performance.now() - at);
                    // Complete it: the queue empties again.
                    await postJson("/jinaga/save", { facts: [mq.completion({ type: Q.item, hash: r.hash })] });
                    if (measuring) m.completions++;
                }
            }
        }
        if (measuring) { m.polls++; }
    }
}

function worker(q: Queue, hwm: string, periodMs: number) {
    const bookmarks = q.hashes.map(() => hwm);
    let timer: NodeJS.Timeout;
    const tick = async () => {
        if (stopping) return;
        try { await poll(q, bookmarks); } catch (e) { if (!stopping) console.error(e); }
        if (!stopping) timer = setTimeout(tick, periodMs);
    };
    timer = setTimeout(tick, rng.next() * periodMs);
    return () => clearTimeout(timer);
}

function producer(q: Queue, ratePerS: number) {
    let timer: NodeJS.Timeout | undefined;
    if (ratePerS <= 0) return () => undefined;
    const next = () => {
        timer = setTimeout(async () => {
            if (stopping) return;
            const item = mq.item(q.ref, `w${Date.now()}-${rng.next()}`);
            q.created.set(item.hash, performance.now());
            try { await postJson("/jinaga/save", { facts: [item] }); if (measuring) m.items++; } catch (e) { if (!stopping) console.error(e); }
            next();
        }, rng.exp(1 / ratePerS) * 1000);
    };
    next();
    return () => timer && clearTimeout(timer);
}

async function pss(admin: Client) {
    const { rows } = await admin.query(`SELECT coalesce(sum(calls),0) c, coalesce(sum(total_exec_time + total_plan_time),0) ms,
        coalesce(sum(shared_blks_hit + shared_blks_read),0) blks
        FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid WHERE d.datname = current_database() AND s.query NOT ILIKE '%pg_stat%'`);
    return { calls: Number(rows[0].c), ms: Number(rows[0].ms), blocks: Number(rows[0].blks) };
}

async function main() {
    const queues = loadQueues().filter(q => q.size === O.history).slice(0, O.queues);
    if (queues.length === 0) throw new Error(`no queue of ${O.history} items`);
    // The trigger's horizon and sweep, compressed with time.
    const trigger = O.mechanism === "log"
        ? JSON.stringify({ horizonMs: 21_600_000 / O.compress, sweepMs: 60_000 / O.compress, ...JSON.parse(O.trigger) })
        : O.trigger;
    const server = await startServer(trigger);
    const admin = new Client({ connectionString: ADMIN_URI });
    await admin.connect();
    const stops: (() => void)[] = [];
    try {
        const qs: Queue[] = [];
        for (const q of queues) {
            const start = queueRef(q);
            const declaration = describeDeclaration([{ type: Q.queue, hash: q.hash } as any], [queueSpecification.given[0].label]);
            const r = await request("POST", "/jinaga/feeds", `${declaration}\n${describeSpecification(queueSpecification, 0)}`, "text/plain");
            if (r.status >= 300) throw new Error(`register: ${r.status} ${r.text}`);
            qs.push({ ref: start, hashes: JSON.parse(r.text).feeds, created: new Map() });
        }
        // Each feed hash is one of queueFeeds; the registration's order is the specification's feeds' order.
        let initMs = 0, forced = 0;
        const pinCpu0 = postgresCpuSeconds();
        if (O.mechanism === "log-forced") {
            const r = await postJson("/admin/force", { feeds: qs.flatMap(q => queueFeeds.map(f => ({ specification: f, start: [q.ref] }))) });
            initMs = r.ms; forced = r.ok;
        }
        const pinCpu = postgresCpuSeconds() - pinCpu0;
        const { hwm } = await getJson("/admin/hwm");

        const periodMs = O.periodS * 1000 / O.compress;
        for (const q of qs) {
            for (let k = 0; k < O.K; k++) stops.push(worker(q, String(hwm), periodMs));
            stops.push(producer(q, O.rate * O.compress));
        }
        await sleep((O.warmup + O.settleS) * 1000);

        await postJson("/admin/reset", {});
        await admin.query("SELECT pg_stat_statements_reset()");
        const cpu0 = postgresCpuSeconds();
        measuring = true;
        const t0 = performance.now();
        await sleep(O.duration * 1000);
        measuring = false;
        const wall = (performance.now() - t0) / 1000;
        const pgCpu = postgresCpuSeconds() - cpu0;
        const st = await getJson("/admin/stats");
        const statements = await pss(admin);

        const requests = m.pages;
        // Which queue and feed each log instance is.
        const names = new Map<string, string>();
        qs.forEach((q, i) => queueFeeds.forEach(f => names.set(keyOf(f, [q.ref]), `q${i}-${feedName(f)}`)));
        const p = st.pool;
        const allCheckouts = p.read.checkouts + p.write.checkouts + p.notify.checkouts + p.other.checkouts;
        const allHold = p.read.holdMs + p.write.holdMs + p.notify.holdMs + p.other.holdMs;
        const elapsedMs = st.elapsedMs;
        const lat = latencySummary(m.pollMs), del = latencySummary(m.delivered);
        const row = {
            at: new Date().toISOString(), label: O.label, rep: O.rep, mechanism: O.mechanism + (O.mechanism === "fallback" ? "" : O.cache === "0" ? "" : "+cache"),
            history: O.history, queues: qs.length, K: O.K, rate_per_h: round(O.rate * 3600, 4), compress: O.compress, period_s: O.periodS,
            wall_s: round(wall, 1), requests, req_per_s: round(requests / wall, 1), empty_frac: round(1 - m.delivered.length / Math.max(1, m.polls), 4),
            items: m.items, completions: m.completions,
            store_reads: st.counters.storeReads,
            checkouts_per_req: round(p.read.checkouts / requests, 3),
            hold_ms_per_req: round(p.read.holdMs / requests, 3),
            wait_ms_per_req: round(p.read.waitMs / requests, 3),
            all_checkouts_per_req: round(allCheckouts / requests, 3),
            all_hold_ms_per_req: round(allHold / requests, 3),
            occupancy_mean: round(allHold / elapsedMs, 3),
            occupancy_read_mean: round(p.read.holdMs / elapsedMs, 3),
            occupancy_max: st.connectionsHeldMax,
            pg_cpu_ms_per_req: round(pgCpu * 1000 / requests, 3),
            pg_cpu_pct: round(pgCpu / wall * 100, 1),
            stmt_ms_per_req: round(statements.ms / requests, 3), stmt_per_req: round(statements.calls / requests, 2),
            blocks_per_req: round(statements.blocks / requests, 1),
            server_cpu_ms_per_req: round(st.serverCpuS * 1000 / requests, 3),
            poll_p50_ms: round(lat.p50, 2), poll_p99_ms: round(lat.p99, 2),
            deliver_p50_ms: round(del.p50, 1), deliver_p99_ms: round(del.p99, 1),
            log_ready: st.log?.readyInstances ?? "", log_reads: st.log?.logReads ?? "", cached_reads: st.log?.cachedReads ?? "",
            fallback_reads: st.log?.fallbackReads ?? "", inits: st.log?.initializations ?? "",
            probes: st.log?.probes ?? "", probes_exceeded: st.log?.probesExceeded ?? "", probe_ms: round(st.log?.probeMsTotal ?? 0, 1),
            init_conn_ms: round(st.log?.initConnectionMsTotal ?? 0, 1),
            force_ms: round(initMs, 1), forced, pin_pg_cpu_s: round(pinCpu, 2),
            instances: st.log ? JSON.stringify(st.log.instances.map((i: any) => ({ id: names.get(i.instanceKey) ?? "?", s: i.status, r: round(i.reads, 1), f: i.fallbackMs === null ? null : round(i.fallbackMs, 2), l: i.logMs === null ? null : round(i.logMs, 2), n: round(i.net, 1), c: round(i.initCost ?? 0, 1), k: i.initCostKnown ?? null }))).replace(/,/g, ";") : "",
        };
        mkdirSync(O.out, { recursive: true });
        const file = `${O.out}/runs.csv`;
        if (!existsSync(file)) appendFileSync(file, Object.keys(row).join(",") + "\n");
        appendFileSync(file, Object.values(row).map(v => String(v)).join(",") + "\n");
        console.log(`${row.mechanism} h=${O.history} rate/h=${row.rate_per_h}: ${requests} req, ${row.checkouts_per_req} co/req, ${row.hold_ms_per_req} ms hold/req, occ ${row.occupancy_mean} (max ${row.occupancy_max}), pg ${row.pg_cpu_ms_per_req} ms/req, ready ${row.log_ready} cached ${row.cached_reads}`);
    }
    finally {
        stopping = true;
        stops.forEach(s => s());
        await admin.end();
        server.kill("SIGTERM");
        await new Promise(r => server.once("exit", r));
        agent.destroy();
    }
}
main().catch(e => { console.error(e); process.exit(1); });
