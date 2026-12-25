// Long-poll workers through the real HTTP streaming route.
//
// A worker holds one stream per feed of its specification
// (GET /jinaga/feeds/:hash, Accept: application/x-jinaga-feed-stream), keeps
// the bookmark each frame carries, and reopens the stream from that bookmark
// every --reconnect-s seconds (the server closes a stream after 5 minutes, so
// 300 s is what a real worker does). K workers per feed instance, N
// instances. Writers POST /jinaga/save facts that land in those instances
// (Poisson, --rate writes per second per instance), plus irrelevant
// background writes (--bg-posts posts to other sites, 2/s, --bg-comments comments, 0.2/s:
// a comment save costs ~60 ms of Postgres CPU with or without the log, so
// more of them would only add noise;
// per second). The server is worker-server.ts, a process of its own.
//
// Time compression: --compress c multiplies the write rate and divides the
// reconnect period by c, so the ratio of reconnects to wakes is the real
// one; background writes are not compressed. Per-hour figures are computed
// from per-wake and per-reconnect costs at the nominal (uncompressed) rates.
//
//   npx ts-node --transpile-only worker.ts --mechanism fallback --shape sitePosts -K 5 --instances 100 --rate 0.1
//
// One row per run in <out>/runs.csv (see README.md, "Long-poll workers").
import { Client } from "pg";
import { spawn, ChildProcess } from "child_process";
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "fs";
import * as http from "http";
import { performance } from "perf_hooks";
import { describeDeclaration, describeSpecification, FactRecord, FactReference } from "jinaga";
import {
    ADMIN_URI, latencySummary, loadManifest, mk, postgresCpuSeconds, ref, Rng, round, ShapeName, SHAPES, sleep
} from "./common";

function opt(names: string[], def: string): string {
    for (const n of names) {
        const i = process.argv.indexOf(n);
        if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
    }
    return def;
}
const num = (names: string[], def: number) => Number(opt(names, String(def)));
const O = {
    mechanism: opt(["--mechanism", "-m"], "fallback"),
    shape: opt(["--shape"], "sitePosts") as ShapeName,
    K: num(["-K", "--workers"], 1),
    instances: num(["--instances", "-N"], 100),
    history: num(["--history"], 50),           // sites nearest this many posts
    rate: num(["--rate"], 0.1),                // nominal landing writes / s / instance
    compress: num(["--compress"], 1),
    reconnectS: num(["--reconnect-s"], 300),   // nominal reconnect period
    bgPosts: num(["--bg-posts"], 2),
    bgComments: num(["--bg-comments"], 0.2),
    duration: num(["--duration", "-d"], 60),
    warmup: num(["--warmup"], 10),
    pool: num(["--pool"], 10),
    port: num(["--port"], 8123),
    seed: num(["--seed"], 11),
    label: opt(["--label"], ""),
    rep: num(["--rep"], 1),
    trigger: opt(["--trigger"], "{}"),
    out: opt(["--out"], `${__dirname}/results/worker`),
    deleteFraction: num(["--delete-fraction"], 0.25),
    settleS: num(["--settle-s"], 0),           // new-trigger runs: run this long before the window
};
const shape = SHAPES[O.shape];
const manifest = loadManifest();
const rng = new Rng(O.seed);
const base = `http://127.0.0.1:${O.port}`;
const streamAgent = new http.Agent({ keepAlive: false, maxSockets: Infinity });
const callAgent = new http.Agent({ keepAlive: true, maxSockets: 64 });

function request(method: string, path: string, body: string | null, contentType: string, accept = "application/json"): Promise<{ status: number; text: string }> {
    return new Promise((resolve, reject) => {
        const req = http.request(base + path, {
            method, agent: callAgent,
            headers: { "Content-Type": contentType, "Accept": accept, ...(body !== null ? { "Content-Length": Buffer.byteLength(body) } : {}) },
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
    return r.text ? JSON.parse(r.text) : null;
};

// ---------------------------------------------------------------- server process

async function startServer(): Promise<ChildProcess> {
    const child = spawn(process.execPath, ["-r", "ts-node/register/transpile-only", `${__dirname}/worker-server.ts`,
        "--port", String(O.port), "--mechanism", O.mechanism, "--pool", String(O.pool), "--trigger", O.trigger],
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
let stopping = false;

// ---------------------------------------------------------------- instances

interface Inst {
    index: number;
    site: FactRecord;
    live: FactReference[];        // posts that may be deleted
    feedHashes: string[];
}
const sitesBySize = manifest.sites.map((s, i) => i)
    .sort((a, b) => Math.abs(manifest.sites[a].postCount - O.history) - Math.abs(manifest.sites[b].postCount - O.history) || a - b);
const chosen = sitesBySize.slice(0, O.instances);
const chosenSet = new Set(chosen);
const users = manifest.users.map(h => ({ type: "Jinaga.User", hash: h }));
// The seed's site facts are rebuilt from the manifest the way seed.ts made them.
function siteRef(i: number): FactReference { return { type: "Blog.Site", hash: manifest.sites[i].hash }; }

// ---------------------------------------------------------------- deliveries

const sent = new Map<string, { t: number; done: number; inst: number }>();
const deliverLat: number[] = [];
const deliverAfterSaveLat: number[] = [];
let measuring = false;
let deliveries = 0;
let lateLogged = 0;

class Worker {
    bookmark = "";
    req: http.ClientRequest | null = null;
    synced = false;
    reconnects = 0;
    frames = 0;
    timer: NodeJS.Timeout | null = null;
    constructor(readonly inst: Inst, readonly feedHash: string, readonly seen: Set<string>) { }

    open() {
        const path = `/jinaga/feeds/${this.feedHash}?b=${encodeURIComponent(this.bookmark)}`;
        const req = http.get(base + path, { agent: streamAgent, headers: { Accept: "application/x-jinaga-feed-stream" } }, res => {
            if (res.statusCode !== 200) { console.error(`stream ${res.statusCode}`); }
            res.setEncoding("utf8");
            let buf = "";
            res.on("data", chunk => {
                buf += chunk;
                let i: number;
                while ((i = buf.indexOf("\n\n")) >= 0) {
                    const frame = buf.slice(0, i); buf = buf.slice(i + 2);
                    if (frame.trim().length > 0) this.onFrame(JSON.parse(frame));
                }
            });
            res.on("end", () => { if (this.req === req && !stopping) this.open(); });
        });
        req.on("error", () => { if (this.req === req && !stopping) setTimeout(() => this.open(), 100); });
        this.req = req;
    }
    reconnect() {
        const old = this.req;
        this.req = null;
        old?.destroy();
        if (measuring) this.reconnects++;
        this.open();
    }
    onFrame(f: { references: FactReference[]; bookmark: string }) {
        this.bookmark = f.bookmark;
        this.frames++;
        if (f.references.length === 0) { this.synced = true; return; }
        const now = performance.now();
        for (const r of f.references) {
            const s = sent.get(r.hash);
            // A fact is timed at its first delivery to this worker: a post
            // comes again with its deletion on the deletions feed.
            if (s && this.seen.has(r.hash)) continue;
            if (s) this.seen.add(r.hash);
            if (s && measuring) {
                deliveries++;
                if (now - s.t > 1000 && process.env.DEBUG_LATE && lateLogged++ < 20) console.error(`late ${Math.round(now - s.t)} ms: ${r.type} feed ${this.inst.feedHashes.indexOf(this.feedHash)} inst ${this.inst.index} refs ${f.references.length} frames ${this.frames}`);
                deliverLat.push(now - s.t);
                if (s.done > 0) deliverAfterSaveLat.push(now - s.done);
            }
        }
    }
    close() { if (this.timer) clearTimeout(this.timer); const r = this.req; this.req = null; r?.destroy(); }
}

// ---------------------------------------------------------------- writes

const saveLat: number[] = [];
let landing = 0, landingPosts = 0, landingDeletes = 0, bg = 0, writeErrors = 0;
let seq = 0;
async function save(fact: FactRecord, inst: number | null): Promise<void> {
    const t = performance.now();
    if (inst !== null) sent.set(fact.hash, { t, done: 0, inst });
    try {
        const r = await request("POST", "/jinaga/save", JSON.stringify({ facts: [fact] }), "application/json");
        if (r.status >= 300) throw new Error(`save ${r.status} ${r.text.slice(0, 200)}`);
        const done = performance.now();
        if (inst !== null) sent.get(fact.hash)!.done = done;
        if (measuring) saveLat.push(done - t);
    } catch (e: any) {
        writeErrors++;
        if (writeErrors < 5) console.error(e?.message ?? e);
    }
}
function landingWrite(inst: Inst) {
    const deleting = shape.negative && inst.live.length > 0 && rng.next() < O.deleteFraction;
    if (deleting) {
        const i = rng.int(inst.live.length);
        const post = inst.live[i];
        inst.live.splice(i, 1);
        if (measuring) { landing++; landingDeletes++; }
        return save(mk.postDeleted(post), inst.index);
    }
    const post = mk.post(ref(inst.site), `w-${O.seed}-${O.rep}-${seq++}`);
    inst.live.push(ref(post));
    if (measuring) { landing++; landingPosts++; }
    return save(post, inst.index);
}
function background() {
    if (measuring) bg++;
    if (rng.next() < O.bgPosts / Math.max(1e-9, O.bgPosts + O.bgComments)) {
        let s: number;
        do { s = rng.int(manifest.sites.length); } while (chosenSet.has(s));
        return save(mk.post(siteRef(s), `bg-${O.seed}-${O.rep}-${seq++}`), null);
    }
    const p = rng.int(manifest.posts.length);
    return save(mk.comment({ type: "Blog.Post", hash: manifest.posts[p].hash }, rng.pick(users), `c${seq}`, `bg-${seq++}`), null);
}
/** Poisson arrivals at `rate` per second until stopped. */
function poisson(rate: number, fire: () => Promise<void>) {
    if (rate <= 0) return;
    const tick = () => {
        if (stopping) return;
        setTimeout(() => { if (!stopping) { void fire(); tick(); } }, rng.exp(1000 / rate));
    };
    tick();
}

// ---------------------------------------------------------------- probes

async function pgActivity(admin: Client) {
    const { rows } = await admin.query(
        `SELECT state, count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND usename = 'dev' GROUP BY state`);
    const by: Record<string, number> = {};
    for (const r of rows) by[r.state ?? "null"] = r.n;
    return by;
}
async function pss(admin: Client) {
    const { rows } = await admin.query(`
        SELECT s.calls, s.total_exec_time, s.total_plan_time, regexp_replace(s.query, '\\s+', ' ', 'g') AS query
        FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
        WHERE d.datname = current_database() AND s.query NOT ILIKE '%pg_stat%'`);
    // Statement families by text: the fallback's feed query and its
    // high-water mark, the log's page, the log's write path, the save.
    const fam = (q: string) =>
        /feed_log_instance i LEFT JOIN LATERAL/.test(q) ? "logpage"
            : /feed_log_/.test(q) ? "logwrite"
                : /max\(.*fact_id|high/i.test(q) && !/INSERT/i.test(q) ? "hwm"
                    : /^\s*(INSERT|SELECT pg_advisory|WITH)/i.test(q) ? "save"
                        : /SELECT .*bookmark/i.test(q) ? "feed"
                            : "other";
    const out: Record<string, { calls: number; ms: number }> = {};
    for (const r of rows) {
        const f = fam(r.query);
        out[f] ??= { calls: 0, ms: 0 };
        out[f].calls += Number(r.calls);
        out[f].ms += Number(r.total_exec_time) + Number(r.total_plan_time);
    }
    return out;
}

// ---------------------------------------------------------------- main

async function main() {
    const server = await startServer();
    const admin = new Client({ connectionString: ADMIN_URI });
    await admin.connect();
    const insts: Inst[] = [];
    try {
        // Register the specification for each instance, as a client does.
        const specText = describeSpecification(shape.specification, 0);
        for (const [n, s] of chosen.entries()) {
            const site = { type: "Blog.Site", hash: manifest.sites[s].hash } as any as FactRecord;
            const decl = describeDeclaration([siteRef(s)], shape.specification.given.map(g => g.label));
            const r = await request("POST", "/jinaga/feeds", `${decl}\n${specText}`, "text/plain");
            if (r.status !== 200) throw new Error(`feeds ${r.status} ${r.text}`);
            const feeds: string[] = JSON.parse(r.text).feeds;
            const live = manifest.sites[s].posts.filter(p => !manifest.posts[p].deleted)
                .map(p => ({ type: "Blog.Post", hash: manifest.posts[p].hash }));
            insts.push({ index: n, site, live, feedHashes: feeds });
        }
        let initMs = 0, forced = 0;
        const pinCpu0 = postgresCpuSeconds();
        if (O.mechanism === "log-forced") {
            const r = await postJson("/admin/force", {
                feeds: chosen.flatMap(s => shape.feeds.map(f => ({ specification: f, start: [siteRef(s)] })))
            });
            initMs = r.ms; forced = r.ok;
        }
        const pinCpu = postgresCpuSeconds() - pinCpu0;

        // Open the streams; wait until every one has caught up (its first SYNC).
        const workers: Worker[] = [];
        for (const inst of insts) for (let k = 0; k < O.K; k++) {
            // One worker holds a stream per feed; a fact is timed once per worker.
            const seen = new Set<string>();
            for (const h of inst.feedHashes) workers.push(new Worker(inst, h, seen));
        }
        for (const [i, w] of workers.entries()) { w.open(); if (i % 50 === 49) await sleep(20); }
        const t0 = Date.now();
        while (workers.some(w => !w.synced)) {
            if (Date.now() - t0 > 120_000) throw new Error(`${workers.filter(w => !w.synced).length} streams never synced`);
            await sleep(200);
        }

        // Reconnects at a random phase of the (compressed) period.
        const period = O.reconnectS * 1000 / O.compress;
        for (const w of workers) {
            const schedule = (delay: number) => { w.timer = setTimeout(() => { if (!stopping) { w.reconnect(); schedule(period); } }, delay); };
            if (period > 0 && period < 1e9) schedule(rng.next() * period);
        }
        for (const inst of insts) poisson(O.rate * O.compress, () => landingWrite(inst));
        poisson(O.bgPosts + O.bgComments, background);

        await sleep((O.warmup + O.settleS) * 1000);
        await postJson("/admin/reset", {});
        await admin.query("SELECT pg_stat_statements_reset()");
        const cpu0 = postgresCpuSeconds();
        const tStart = performance.now();
        measuring = true;
        const heldSamples: number[] = [], socketSamples: number[] = [], activeSamples: number[] = [], pgConnSamples: number[] = [];
        const end = tStart + O.duration * 1000;
        while (performance.now() < end) {
            await sleep(1000);
            const st = await getJson("/admin/stats");
            heldSamples.push(st.connectionsHeld);
            socketSamples.push(st.sockets);
            const act = await pgActivity(admin);
            activeSamples.push(act["active"] ?? 0);
            pgConnSamples.push(Object.values(act).reduce((a, b) => a + b, 0));
        }
        measuring = false;
        const elapsed = (performance.now() - tStart) / 1000;
        const pgCpu = postgresCpuSeconds() - cpu0;
        const st = await getJson("/admin/stats");
        const statements = await pss(admin);
        stopping = true;

        const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
        const reconnects = workers.reduce((a, w) => a + w.reconnects, 0);
        const c = st.counters;
        const wakesPerWrite = O.K * (landingPosts + 2 * landingDeletes) / Math.max(1, landing); // sessions woken
        const dl = latencySummary(deliverLat), dls = latencySummary(deliverAfterSaveLat), sl = latencySummary(saveLat);
        const readPool = st.pool.read, writePool = st.pool.write, notifyPool = st.pool.notify;
        const row: Record<string, any> = {
            at: new Date().toISOString(), label: O.label, rep: O.rep, mechanism: O.mechanism, shape: O.shape,
            K: O.K, N: O.instances, history: O.history, rate: O.rate, compress: O.compress, reconnect_s: O.reconnectS,
            duration_s: round(elapsed, 1), streams: workers.length,
            landing, landing_posts: landingPosts, landing_deletes: landingDeletes, bg, write_errors: writeErrors,
            reconnects, session_wakes: round(wakesPerWrite * landing, 0),
            session_queries: c.sessionQueries, store_reads: c.storeReads,
            merged_frac: round(1 - c.storeReads / Math.max(1, c.sessionQueries), 4),
            store_reads_per_write: round(c.storeReads / Math.max(1, landing), 3),
            session_queries_per_write: round(c.sessionQueries / Math.max(1, landing), 3),
            store_tuples: c.storeTuples, notify_reads: c.notifyReads, saves: c.saves,
            pg_cpu_s: round(pgCpu, 3), server_cpu_s: round(st.serverCpuS, 3),
            pg_cpu_ms_per_write: round(pgCpu * 1000 / Math.max(1, landing), 3),
            server_cpu_ms_per_write: round(st.serverCpuS * 1000 / Math.max(1, landing), 3),
            store_read_ms_mean: round(c.storeReadMs / Math.max(1, c.storeReads), 3),
            pool_read_checkouts: readPool.checkouts, pool_read_hold_ms: round(readPool.holdMs, 1), pool_read_wait_ms: round(readPool.waitMs, 1),
            pool_write_checkouts: writePool.checkouts, pool_write_hold_ms: round(writePool.holdMs, 1), pool_write_wait_ms: round(writePool.waitMs, 1),
            pool_notify_checkouts: notifyPool.checkouts, pool_notify_hold_ms: round(notifyPool.holdMs, 1),
            pool_other_checkouts: st.pool.other.checkouts, pool_other_hold_ms: round(st.pool.other.holdMs, 1),
            read_hold_ms_per_write: round(readPool.holdMs / Math.max(1, landing), 3),
            conns_held_mean: round(mean(heldSamples), 2), conns_held_max: st.connectionsHeldMax,
            pg_conns_mean: round(mean(pgConnSamples), 1), pg_active_mean: round(mean(activeSamples), 2),
            sockets_mean: round(mean(socketSamples), 0),
            deliveries, deliver_p50: round(dl.p50, 2), deliver_p99: round(dl.p99, 2), deliver_max: round(dl.max, 1),
            deliver_after_save_p50: round(dls.p50, 2), deliver_after_save_p99: round(dls.p99, 2),
            save_p50: round(sl.p50, 2), save_p99: round(sl.p99, 2),
            server_loop_p99: round(st.loopP99Ms, 1),
            pss_feed_ms: round(statements.feed?.ms ?? 0, 1), pss_feed_calls: statements.feed?.calls ?? 0,
            pss_hwm_ms: round(statements.hwm?.ms ?? 0, 1), pss_logpage_ms: round(statements.logpage?.ms ?? 0, 1),
            pss_logpage_calls: statements.logpage?.calls ?? 0,
            pss_logwrite_ms: round(statements.logwrite?.ms ?? 0, 1), pss_save_ms: round(statements.save?.ms ?? 0, 1),
            pss_other_ms: round(statements.other?.ms ?? 0, 1),
            log_ready: st.log?.readyInstances ?? "", log_reads: st.log?.logReads ?? "", log_fallback_reads: st.log?.fallbackReads ?? "",
            log_inits: st.log?.initializations ?? "", log_evictions: st.log?.evictions ?? "",
            log_appended: st.log?.appendedTuples ?? "", log_removed: st.log?.removedTuples ?? "",
            forced, force_ms: round(initMs, 1), pin_pg_cpu_s: round(pinCpu, 2),
            trigger: JSON.stringify(st.log?.trigger ?? null).replace(/,/g, ";"),
        };
        console.log(JSON.stringify(row, null, 1));
        mkdirSync(O.out, { recursive: true });
        const file = `${O.out}/runs.csv`;
        if (!existsSync(file)) appendFileSync(file, Object.keys(row).join(",") + "\n");
        appendFileSync(file, Object.values(row).map(v => String(v)).join(",") + "\n");
        if (st.log?.instances) writeFileSync(`${O.out}/last-instances.json`, JSON.stringify(st.log.instances));
        for (const w of workers) w.close();
    } finally {
        stopping = true;
        await admin.end();
        server.kill("SIGTERM");
        await sleep(300);
        server.kill("SIGKILL");
    }
}
main().then(() => process.exit(0), e => { console.error(e); stopping = true; process.exit(1); });
