// Feed load harness: readers page feeds through PostgresStore.feed holding
// their own bookmarks, writers save facts that land in those feeds, at a fixed
// read:write ratio (default 100:1). One process, one PostgresStore, one pool,
// as in a jinaga-server instance.
//
//   npx ts-node --transpile-only run.ts --mode matrix --mechanism fallback -R 50 -W 4
//   npx ts-node --transpile-only run.ts --mode sweep  --mechanism log-forced
//
// See README.md for every option and the CSV columns.
import { FactFeed, FactReference, Specification } from "jinaga";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { AsyncLocalStorage } from "async_hooks";
import { performance, monitorEventLoopDelay } from "perf_hooks";
import { Client, Pool } from "pg";
import {
    ADMIN_URI, APP_URI, latencySummary, loadManifest, Manifest, mk, postgresCpuSeconds, ref, Rng, round,
    Shape, ShapeName, SHAPES, sleep, T, Zipf
} from "./common";
import { createMechanism, keyOf, LogStats, Mechanism, MechanismName, MechanismUnavailable } from "./mechanism";

// ---------------------------------------------------------------- options

function opt(names: string[], def: string): string {
    for (const n of names) {
        const i = process.argv.indexOf(n);
        if (i >= 0 && i + 1 < process.argv.length) return process.argv[i + 1];
    }
    return def;
}
const num = (names: string[], def: number) => Number(opt(names, String(def)));

const O = {
    mode: opt(["--mode"], "matrix") as "matrix" | "sweep",
    mechanism: opt(["--mechanism", "-m"], "fallback") as MechanismName,
    readers: num(["--readers", "-R"], 10),
    writers: num(["--writers", "-W"], 1),
    duration: num(["--duration", "-d"], 60),
    warmup: num(["--warmup"], 15),
    pool: num(["--pool"], 20),
    ratio: num(["--ratio"], 100),
    instances: num(["--instances"], 100),
    readerZipf: num(["--reader-zipf"], 1.0),
    churn: num(["--churn"], 0.02),
    pollMs: num(["--poll-ms"], 0),
    coalesce: opt(["--coalesce"], "1") !== "0",
    writeNoise: num(["--write-noise"], 0.1),
    rates: opt(["--rates"], "0.1,0.5,1,2,5,10,20,50").split(",").map(Number),
    perRate: num(["--per-rate"], 2),
    clientsPerInstance: num(["--clients-per-instance"], 4),
    sweepShapes: opt(["--sweep-shapes"], "sitePosts,siteLivePosts,postComments").split(",") as ShapeName[],
    sweepSize: num(["--sweep-size"], 100),
    sweepWrites: opt(["--sweep-writes"], "proportional") as "proportional" | "uniform",
    // The log's trigger, as JSON for the controller (see mechanism.ts). The
    // three flags below are the read-rate window's, for older checkouts.
    logTrigger: opt(["--log-trigger"], "{}"),
    logInitReads: opt(["--log-init-reads"], ""),
    logWindowMs: opt(["--log-window-ms"], ""),
    logEvictReads: opt(["--log-evict-reads"], ""),
    seed: num(["--seed"], 7),
    out: opt(["--out"], `${__dirname}/results`),
    label: opt(["--label"], ""),
    // The watermark cache (checkouts that have one): 1 on, 0 off.
    cache: opt(["--cache"], "1") !== "0",
    // Sample pg_stat_activity every this many ms in the measured window (0: off).
    sampleWaitsMs: num(["--sample-waits-ms"], 0),
    // Sample how far the feed log's durable mark (feed_log_mark.high) lags
    // max(fact_id), in facts, every this many ms in the measured window (0:
    // off; a checkout without the mark reports nothing).
    sampleMarkMs: num(["--sample-mark-ms"], 0),
    // Also count backends idle in a transaction (waiting on their client).
    sampleIdleInTxn: opt(["--sample-idle-in-txn"], "0") === "1",
    // Writers save back to back instead of one per --ratio reads (a
    // diagnostic).
    ungated: opt(["--ungated"], "0") === "1",
};

// ---------------------------------------------------------------- state

interface Instance {
    id: number;
    shape: Shape;
    start: FactReference[];
    feedKeys: string[];
    site?: number;          // index into manifest.sites (site shapes)
    post?: number;          // index into world posts (postComments)
    history: number;        // tuples in the instance at seed time (approx.)
    targetRate: number;     // sweep only
    clients: ReaderClient[];
    // measured
    reads: number; storeReads: number; dropped: number; nonEmpty: number; tuples: number;
    lat: number[]; writes: number; errors: number;
}

interface ReaderClient { bookmarks: string[]; feed: number; busy: boolean; }

interface WorldPost { hash: string; site: number; live: boolean; lastTitle: string | null; }

const rng = new Rng(O.seed);
let measuring = false;
let stopped = false;
const metrics = {
    clientReads: 0, storeReads: 0, readErrors: 0, writeErrors: 0, writes: 0,
    tuples: 0, emptyPages: 0, readLat: [] as number[], writeLat: [] as number[],
};
// Pooled connections checked out on behalf of a write (the save and, with the
// log, its afterSave), and the wall time spent waiting for them: pool.connect
// is wrapped and attributed to the writer through async context.
const writerContext = new AsyncLocalStorage<boolean>();
const writePool = { acquisitions: 0, waitMs: 0 };
// Every checkout, by who asked (a writer's save, or anything else: reads,
// inits, sweeps), with the time it was held until release, and the most
// connections held at once.
const blankUse = () => ({ checkouts: 0, waitMs: 0, holdMs: 0 });
const poolUse = { write: blankUse(), read: blankUse() };
let held = 0, heldMax = 0, heldIntegral = 0, heldSince = 0;
function heldChange(delta: number) {
    const now = performance.now();
    if (measuring) heldIntegral += held * (now - heldSince);
    heldSince = now;
    held += delta;
    if (measuring) heldMax = Math.max(heldMax, held);
}
function instrumentPool(pool: Pool) {
    const connect = pool.connect.bind(pool) as (...a: any[]) => any;
    (pool as any).connect = (...args: any[]) => {
        if (args.length > 0) return connect(...args);
        const writer = !!writerContext.getStore();
        const t0 = performance.now();
        return (connect() as Promise<any>).then(client => {
            const t1 = performance.now();
            const counted = measuring;
            const use = writer ? poolUse.write : poolUse.read;
            if (counted) {
                use.checkouts++; use.waitMs += t1 - t0;
                if (writer) { writePool.acquisitions++; writePool.waitMs += t1 - t0; }
            }
            heldChange(+1);
            const release = client.release;
            let released = false;
            client.release = function (...a: any[]) {
                if (!released) {
                    released = true;
                    heldChange(-1);
                    if (counted) use.holdMs += performance.now() - t1;
                }
                client.release = release;
                return release.apply(client, a);
            };
            return client;
        });
    };
}
const errorSamples: string[] = [];
function noteError(kind: string, e: any) {
    if (errorSamples.length < 5) {
        errorSamples.push(`${kind}: ${e?.message ?? e}`);
        console.error(`[${kind} error] ${e?.stack ?? e}`);
    }
}

/** Releases one write per `ratio` client reads. */
class WriteGate {
    private reads = 0;
    private issued = 0;
    private waiters: ((ok: boolean) => void)[] = [];
    onRead() { this.reads++; this.release(); }
    private allowed() { return Math.floor(this.reads / O.ratio); }
    private release() {
        while (this.waiters.length > 0 && this.issued < this.allowed()) {
            this.issued++;
            this.waiters.shift()!(true);
        }
    }
    take(): Promise<boolean> {
        if (stopped) return Promise.resolve(false);
        if (this.waiters.length === 0 && this.issued < this.allowed()) { this.issued++; return Promise.resolve(true); }
        return new Promise(r => this.waiters.push(r));
    }
    close() { for (const w of this.waiters.splice(0)) w(false); }
}
const gate = new WriteGate();

// ---------------------------------------------------------------- feed reads

let mech: Mechanism;
const inFlight = new Map<string, Promise<FactFeed>>();

/** The server's feed read: AuthorizationKeystore.feedOnce coalesces identical in-flight reads. */
function feedRead(inst: Instance, feedIndex: number, bookmark: string): Promise<FactFeed> {
    const feed = inst.shape.feeds[feedIndex];
    const doRead = () => {
        if (measuring) { metrics.storeReads++; inst.storeReads++; }
        return mech.store.feed(feed, inst.start, bookmark);
    };
    if (!O.coalesce) return doRead();
    const key = `${inst.feedKeys[feedIndex]}|${bookmark}`;
    const existing = inFlight.get(key);
    if (existing) return existing;
    const read = doRead();
    inFlight.set(key, read);
    const forget = () => { if (inFlight.get(key) === read) inFlight.delete(key); };
    read.then(forget, forget);
    return read;
}

function newClient(inst: Instance): ReaderClient {
    return { bookmarks: inst.shape.feeds.map(() => ""), feed: 0, busy: false };
}

/**
 * One client read: one page of the client's current feed. A client pages a
 * feed until it returns an empty page, then moves to the next feed; after the
 * last feed's empty page it has caught up (returns true) and polls from the
 * first feed again. On catching up it may be replaced by a new client with
 * empty bookmarks (churn), which then reads the whole history.
 */
async function readStep(inst: Instance, client: ReaderClient): Promise<boolean> {
    const i = client.feed;
    const t0 = performance.now();
    let caughtUp = false;
    try {
        const page = await feedRead(inst, i, client.bookmarks[i]);
        const dt = performance.now() - t0;
        client.bookmarks[i] = page.bookmark;
        if (page.tuples.length === 0) {
            client.feed = (i + 1) % inst.shape.feeds.length;
            caughtUp = client.feed === 0;
        }
        if (measuring) {
            metrics.clientReads++; inst.reads++;
            metrics.readLat.push(dt); inst.lat.push(dt);
            metrics.tuples += page.tuples.length; inst.tuples += page.tuples.length;
            if (page.tuples.length === 0) metrics.emptyPages++; else inst.nonEmpty++;
        }
    }
    catch (e) {
        if (measuring) { metrics.readErrors++; inst.errors++; }
        noteError("read", e);
    }
    gate.onRead();
    if (caughtUp && rng.next() < O.churn) {
        client.bookmarks = inst.shape.feeds.map(() => "");
    }
    return caughtUp;
}

// ---------------------------------------------------------------- writes

let manifest: Manifest;
let world: WorldPost[];
let liveBySite: number[][];
let writeCounter = 0;
const writeEpoch = Date.now();

function freshDate() { return new Date(writeEpoch + (writeCounter++)).toISOString(); }

function writePost(site: number) {
    const post = mk.post({ type: T.site, hash: manifest.sites[site].hash }, freshDate());
    world.push({ hash: post.hash, site, live: true, lastTitle: null });
    liveBySite[site].push(world.length - 1);
    return post;
}
function writeTitle(p: number) {
    const wp = world[p];
    const title = mk.title({ type: T.post, hash: wp.hash }, `Title w${writeCounter++}`,
        wp.lastTitle ? [{ type: T.title, hash: wp.lastTitle }] : []);
    wp.lastTitle = title.hash;
    return title;
}
function writeComment(p: number) {
    const author = { type: T.user, hash: manifest.users[rng.int(manifest.users.length)] };
    return mk.comment({ type: T.post, hash: world[p].hash }, author, `comment w${writeCounter}`, freshDate());
}
function writeDelete(site: number) {
    const live = liveBySite[site];
    if (live.length === 0) return writePost(site);
    const p = live.splice(rng.int(live.length), 1)[0];
    world[p].live = false;
    return mk.postDeleted({ type: T.post, hash: world[p].hash });
}

function writeFor(inst: Instance | null) {
    const r = rng.next();
    if (inst === null) {                     // background noise anywhere
        const p = rng.int(world.length);
        return r < 0.5 ? writeComment(p) : r < 0.8 ? writeTitle(p) : writePost(world[p].site);
    }
    if (inst.post !== undefined) {
        return r < 0.85 ? writeComment(inst.post) : writeTitle(inst.post);
    }
    const site = inst.site!;
    if (r < 0.6) return writePost(site);
    if (r < 0.85) return writeDelete(site);
    const live = liveBySite[site];
    return live.length ? writeTitle(live[rng.int(live.length)]) : writePost(site);
}

async function writerLoop(pickTarget: () => Instance | null) {
    while (!stopped) {
        if (O.ungated ? stopped : !await gate.take()) break;
        const inst = pickTarget();
        const record = writeFor(inst);
        const t0 = performance.now();
        try {
            await writerContext.run(true, () => mech.store.save([{ fact: record, signatures: [] }]));
            if (measuring) {
                metrics.writes++; metrics.writeLat.push(performance.now() - t0);
                if (inst) inst.writes++;
            }
        }
        catch (e) {
            if (measuring) metrics.writeErrors++;
            noteError("write", e);
        }
    }
}

// ---------------------------------------------------------------- instances

function makeInstance(id: number, shape: Shape, index: number, targetRate: number): Instance {
    const isPost = shape.givenType === T.post;
    const start = [isPost ? { type: T.post, hash: world[index].hash } : { type: T.site, hash: manifest.sites[index].hash }];
    const site = isPost ? undefined : index;
    const history = isPost ? manifest.posts[index].comments
        : shape.negative ? manifest.sites[index].posts.filter(p => !manifest.posts[p].deleted).length
            : manifest.sites[index].postCount;
    const inst: Instance = {
        id, shape, start, feedKeys: shape.feeds.map(f => keyOf(f, start)),
        site, post: isPost ? index : undefined, history, targetRate, clients: [],
        reads: 0, storeReads: 0, dropped: 0, nonEmpty: 0, tuples: 0, lat: [], writes: 0, errors: 0,
    };
    return inst;
}

/** Weighted sampling without replacement (by weight), deterministic. */
function sampleDistinct(weights: number[], used: Set<number>): number {
    let total = 0;
    for (let i = 0; i < weights.length; i++) if (!used.has(i)) total += weights[i];
    let u = rng.next() * total;
    for (let i = 0; i < weights.length; i++) {
        if (used.has(i)) continue;
        u -= weights[i];
        if (u <= 0) { used.add(i); return i; }
    }
    throw new Error("no candidates left");
}

function matrixInstances(): Instance[] {
    const order: ShapeName[] = ["sitePosts", "siteLivePosts", "postComments"];
    const usedSites: Record<string, Set<number>> = { sitePosts: new Set(), siteLivePosts: new Set() };
    const usedPosts = new Set<number>();
    const siteW = manifest.sites.map(s => s.postCount);
    const postW = manifest.posts.map(p => p.comments + 0.5);
    const out: Instance[] = [];
    for (let i = 0; i < O.instances; i++) {
        const shape = SHAPES[order[i % order.length]];
        const index = shape.givenType === T.post
            ? sampleDistinct(postW, usedPosts)
            : sampleDistinct(siteW, usedSites[shape.name]);
        out.push(makeInstance(i, shape, index, 0));
    }
    return out;
}

function sweepInstances(): Instance[] {
    const usedSites = new Set<number>();
    const usedPosts = new Set<number>();
    const sitesBySize = manifest.sites.map((s, i) => i)
        .sort((a, b) => Math.abs(manifest.sites[a].postCount - O.sweepSize) - Math.abs(manifest.sites[b].postCount - O.sweepSize) || a - b);
    const postsByComments = manifest.posts.map((p, i) => i)
        .sort((a, b) => manifest.posts[b].comments - manifest.posts[a].comments || a - b);
    const out: Instance[] = [];
    for (const name of O.sweepShapes) {
        const shape = SHAPES[name];
        for (const rate of O.rates) {
            for (let k = 0; k < O.perRate; k++) {
                let index: number;
                if (shape.givenType === T.post) {
                    index = postsByComments.find(p => !usedPosts.has(p))!; usedPosts.add(index);
                } else {
                    index = sitesBySize.find(s => !usedSites.has(s))!; usedSites.add(index);
                }
                out.push(makeInstance(out.length, shape, index, rate));
            }
        }
    }
    return out;
}

// ---------------------------------------------------------------- probes

async function dbStats(admin: Client) {
    const { rows } = await admin.query(
        `SELECT blks_read, blks_hit, tup_returned, tup_fetched, xact_commit FROM pg_stat_database WHERE datname = current_database()`);
    const r = rows[0];
    return Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Number(v)])) as Record<string, number>;
}

async function statementStats(admin: Client) {
    const { rows } = await admin.query(`
        SELECT s.calls, s.total_exec_time, s.mean_exec_time, s.total_plan_time, s.rows,
               s.shared_blks_hit, s.shared_blks_read, regexp_replace(s.query, '\\s+', ' ', 'g') AS query
        FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
        WHERE d.datname = current_database() AND s.query NOT ILIKE '%pg_stat_statements%'
        ORDER BY s.total_exec_time DESC`);
    const sum = (k: string) => rows.reduce((a, r) => a + Number(r[k]), 0);
    const where = (re: RegExp, k: string) => rows.filter(r => re.test(r.query)).reduce((a, r) => a + Number(r[k]), 0);
    // CALL is a call of one of the functions setup.sql defines: the save's
    // `jinaga_insert_under_save_lock`, which takes the save lock and runs the
    // insert inside it, and the feed log's `jinaga_feed_log_append`,
    // `_remove` and `_evict`, which lock instance rows and then write. With
    // `pg_stat_statements.track = all` the queries inside them are counted as
    // statements of their own (the lock and the insert by LOCK and SAVE, the
    // append's insert by APPEND), so the calls are left out of the totals
    // rather than counted twice.
    const COMMIT = /^\s*COMMIT/i, SAVE = /inserted_fact/, APPEND = /INSERT INTO \S*feed_log_tuple/, LOCK = /pg_advisory/i,
        CALL = /jinaga_insert_under_save_lock|jinaga_feed_log_(append|remove|evict)/;
    const outer = (k: string) => where(CALL, k);
    return {
        top: rows.slice(0, 25),
        commitCalls: where(COMMIT, "calls"), commitMs: where(COMMIT, "total_exec_time"),
        saveCalls: where(SAVE, "calls"), saveMs: where(SAVE, "total_exec_time"),
        appendCalls: where(APPEND, "calls"), appendMs: where(APPEND, "total_exec_time"),
        lockCalls: where(LOCK, "calls"), lockMs: where(LOCK, "total_exec_time"),
        callCalls: outer("calls"), callMs: outer("total_exec_time"),
        calls: sum("calls") - outer("calls"), execMs: sum("total_exec_time") - outer("total_exec_time"), planMs: sum("total_plan_time"),
        rows: sum("rows"), blksHit: sum("shared_blks_hit"), blksRead: sum("shared_blks_read"),
    };
}

async function relationSizes(admin: Client, patterns: string[]) {
    const { rows } = await admin.query(`
        SELECT c.relname, pg_total_relation_size(c.oid) AS bytes
        FROM pg_class c
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relname LIKE ANY($1)
        ORDER BY c.relname`, [patterns]);
    const db = await admin.query(`SELECT pg_database_size(current_database()) AS bytes`);
    return {
        total: rows.reduce((a, r) => a + Number(r.bytes), 0),
        detail: rows.map(r => `${r.relname}=${r.bytes}`).join(";"),
        dbBytes: Number(db.rows[0].bytes),
    };
}

/**
 * What active backends of the load database are doing, sampled: counts by
 * wait event (or "cpu" when not waiting) and statement kind. A commit that
 * NOTIFYs takes a database-wide lock (Lock:object); the save lock is an
 * advisory lock (Lock:advisory).
 */
/**
 * Sample max(fact_id) − feed_log_mark.high every `everyMs`: the facts a
 * restart would rerun. Resolves to the samples' median, p99 and max, or null
 * where the schema has no mark.
 */
function startMarkSampler(admin: Client, everyMs: number) {
    const lags: number[] = [];
    let stop = false, missing = false;
    const loop = (async () => {
        while (!stop && !missing) {
            try {
                const { rows } = await admin.query(
                    `SELECT (SELECT max(fact_id) FROM fact) - (SELECT high FROM feed_log_mark) AS lag`);
                if (rows[0].lag !== null) lags.push(Number(rows[0].lag));
            }
            catch {
                missing = true;
            }
            await sleep(everyMs);
        }
    })();
    return async () => {
        stop = true;
        await loop;
        if (lags.length === 0) return null;
        lags.sort((a, b) => a - b);
        const at = (q: number) => lags[Math.min(lags.length - 1, Math.floor(q * lags.length))];
        return { samples: lags.length, p50: at(0.5), p99: at(0.99), max: lags[lags.length - 1] };
    };
}

function startWaitSampler(admin: Client, everyMs: number) {
    const counts = new Map<string, number>();
    let samples = 0, stop = false;
    const kind = (q: string) => /^\s*COMMIT/i.test(q) ? "commit"
        : /jinaga_feed_log_(append|remove|evict)/.test(q) ? "log-write"
        : /feed_log_tuple|feed_log_instance/.test(q) ? (/INSERT|UPDATE|DELETE/i.test(q) ? "log-write" : "log-read")
            : /INSERT INTO\s+\S*fact\b|inserted_fact|jinaga_insert_under_save_lock/i.test(q) ? "save"
                : /pg_advisory/i.test(q) ? "save-lock"
                    : /^\s*(BEGIN|ROLLBACK)/i.test(q) ? "txn" : "other";
    const loop = (async () => {
        while (!stop) {
            const t = performance.now();
            try {
                const { rows } = await admin.query(`SELECT state, wait_event_type, wait_event, query FROM pg_stat_activity
                    WHERE datname = current_database() AND pid <> pg_backend_pid()
                      AND (state = 'active' OR ($1 AND state = 'idle in transaction'))`, [O.sampleIdleInTxn]);
                samples++;
                // Who holds the save lock, and whether it is working or
                // waiting for its client (idle in its transaction).
                const holders = await admin.query(`SELECT a.state FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
                    WHERE l.locktype = 'advisory' AND l.granted AND l.classid::bigint = 1263186513 AND a.datname = current_database()`);
                for (const h of holders.rows) {
                    const k = `lock-holder@${h.state === 'active' ? "active" : h.state === 'idle in transaction' ? "idle-in-txn" : h.state}`;
                    counts.set(k, (counts.get(k) ?? 0) + 1);
                }
                for (const r of rows) {
                    // Idle in a transaction: the backend waits for the client's
                    // next statement, holding whatever locks it took.
                    const k = r.state !== "active" ? `${kind(r.query ?? "")}@idle-in-txn`
                        : `${kind(r.query ?? "")}@${r.wait_event_type ? `${r.wait_event_type}:${r.wait_event}` : "cpu"}`;
                    counts.set(k, (counts.get(k) ?? 0) + 1);
                }
            } catch { /* keep sampling */ }
            await sleep(Math.max(0, everyMs - (performance.now() - t)));
        }
    })();
    return async () => {
        stop = true; await loop;
        const top = [...counts.entries()].sort((a, b) => b[1] - a[1]);
        return { samples, text: top.map(([k, v]) => `${k}=${(v / Math.max(1, samples)).toFixed(3)}`).join(";") };
    };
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
    // Columns follow the file's header; a column the header lacks is added at
    // the end, and earlier rows are padded, so files stay rectangular when the
    // harness gains a column between runs.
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
    manifest = loadManifest();
    world = manifest.posts.map(p => ({ hash: p.hash, site: p.site, live: !p.deleted, lastTitle: p.lastTitle }));
    liveBySite = manifest.sites.map(s => s.posts.filter(p => !manifest.posts[p].deleted));

    const pool = new Pool({ connectionString: APP_URI, max: O.pool, idleTimeoutMillis: 0 });
    instrumentPool(pool);
    const admin = new Client({ connectionString: ADMIN_URI });
    await admin.connect();
    try {
        const n = (v: string) => v === "" ? undefined : Number(v);
        mech = createMechanism(pool, O.mechanism, {
            ...JSON.parse(O.logTrigger),
            initReads: n(O.logInitReads), windowMs: n(O.logWindowMs), evictReads: n(O.logEvictReads),
        } as Record<string, number>);
    }
    catch (e) {
        if (e instanceof MechanismUnavailable) { console.error(e.message); await admin.end(); await pool.end(); process.exit(3); }
        throw e;
    }

    {
        const controller: any = (mech.store as any).feedLogController;
        if (controller && typeof controller.setWatermarkCache === "function") controller.setWatermarkCache(O.cache);
        else if (!O.cache && O.mechanism !== "fallback") { console.error("this checkout has no watermark cache to turn off"); process.exit(3); }
    }
    const instances = O.mode === "sweep" ? sweepInstances() : matrixInstances();
    let pinPgCpuS = 0;
    if (O.mechanism === "log-forced") {
        const tf = performance.now();
        const pinCpu0 = postgresCpuSeconds();
        for (const inst of instances) for (const f of inst.shape.feeds) await mech.force(f, inst.start, "log");
        pinPgCpuS = postgresCpuSeconds() - pinCpu0;
        console.log(`forced ${instances.length} instances into log mode in ${((performance.now() - tf) / 1000).toFixed(1)} s`);
    }

    const shape = O.mode === "sweep" ? `I${instances.length}` : `R${O.readers}`;
    const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}_${O.mode}_${O.mechanism}_${shape}_W${O.writers}${O.label ? "_" + O.label : ""}`;
    console.log(`run ${runId}: ${instances.length} instances, warm-up ${O.warmup}s, measure ${O.duration}s`);

    const loops: Promise<void>[] = [];
    let pickTarget: () => Instance | null;

    if (O.mode === "matrix") {
        const zipf = new Zipf(instances.length, O.readerZipf);
        const assignment: Instance[] = [];
        for (let r = 0; r < O.readers; r++) {
            const inst = instances[zipf.sample(rng)];
            const client = newClient(inst);
            inst.clients.push(client);
            assignment.push(inst);
            loops.push((async () => {
                while (!stopped) {
                    const caughtUp = await readStep(inst, client);
                    if (caughtUp && O.pollMs > 0) await sleep(O.pollMs);
                    else await new Promise<void>(res => setImmediate(res));
                }
            })());
        }
        pickTarget = () => rng.next() < O.writeNoise ? null : assignment[rng.int(assignment.length)];
    }
    else {
        // Open-loop Poisson arrivals at each instance's target rate.
        const totalRate = instances.reduce((a, i) => a + i.targetRate, 0);
        for (const inst of instances) {
            for (let c = 0; c < O.clientsPerInstance; c++) inst.clients.push(newClient(inst));
            loops.push((async () => {
                let next = performance.now() + rng.exp(1000 / inst.targetRate);
                let rr = 0;
                while (!stopped) {
                    const wait = next - performance.now();
                    if (wait > 0) await sleep(Math.min(wait, 1000));
                    if (stopped) break;
                    if (performance.now() < next) continue;
                    next += rng.exp(1000 / inst.targetRate);
                    let client: ReaderClient | undefined;
                    for (let k = 0; k < inst.clients.length && !client; k++) {
                        const c = inst.clients[(rr + k) % inst.clients.length];
                        if (!c.busy) client = c;
                    }
                    rr++;
                    if (!client) { if (measuring) inst.dropped++; continue; }
                    const c = client;
                    c.busy = true;
                    readStep(inst, c).finally(() => { c.busy = false; });
                }
            })());
        }
        pickTarget = () => {
            if (O.sweepWrites === "uniform") return instances[rng.int(instances.length)];
            let u = rng.next() * totalRate;
            for (const inst of instances) { u -= inst.targetRate; if (u <= 0) return inst; }
            return instances[instances.length - 1];
        };
    }
    for (let w = 0; w < O.writers; w++) loops.push(writerLoop(() => pickTarget()));

    // Warm-up, then the measured window.
    await sleep(O.warmup * 1000);
    const eld = monitorEventLoopDelay({ resolution: 10 });
    eld.enable();
    await admin.query("SELECT pg_stat_statements_reset()");
    const db0 = await dbStats(admin);
    const log0 = mech.stats();
    const pgCpu0 = postgresCpuSeconds();
    const cpu0 = process.cpuUsage();
    const samplerClient = O.sampleWaitsMs > 0 ? new Client({ connectionString: ADMIN_URI }) : null;
    if (samplerClient) await samplerClient.connect();
    const sampler = samplerClient ? startWaitSampler(samplerClient, O.sampleWaitsMs) : null;
    const markClient = O.sampleMarkMs > 0 ? new Client({ connectionString: ADMIN_URI }) : null;
    if (markClient) await markClient.connect();
    const markSampler = markClient ? startMarkSampler(markClient, O.sampleMarkMs) : null;
    const t0 = performance.now();
    heldChange(0);
    measuring = true;

    await sleep(O.duration * 1000);

    heldChange(0);
    measuring = false;
    const elapsed = (performance.now() - t0) / 1000;
    const cpu1 = process.cpuUsage(cpu0);
    const pgCpu = postgresCpuSeconds() - pgCpu0;
    eld.disable();
    const log1 = mech.stats();
    const waits = sampler ? await sampler() : null;
    if (samplerClient) await samplerClient.end();
    const mark = markSampler ? await markSampler() : null;
    if (markClient) await markClient.end();
    const pss = await statementStats(admin);
    const rel = await relationSizes(admin, mech.logTablePatterns);

    stopped = true;
    gate.close();
    let drainTimer: NodeJS.Timeout | undefined;
    await Promise.race([Promise.allSettled(loops), new Promise<void>(r => { drainTimer = setTimeout(r, 30000); })]);
    clearTimeout(drainTimer);
    await pool.end();
    await sleep(200);
    const db1 = await dbStats(admin);

    const d = (k: keyof LogStats) => log1 && log0 ? Number(log1[k]) - Number(log0[k]) : "";
    const rl = latencySummary(metrics.readLat);
    const wl = latencySummary(metrics.writeLat);
    const loadgenCpu = (cpu1.user + cpu1.system) / 1e6;
    const row = {
        run_id: runId, timestamp: new Date().toISOString(), mode: O.mode, mechanism: O.mechanism,
        readers: O.mode === "sweep" ? instances.length * O.clientsPerInstance : O.readers, writers: O.writers,
        label: O.label, rates: O.mode === "sweep" ? O.rates.join(" ") : "", pool: O.pool, duration_s: round(elapsed, 1), warmup_s: O.warmup, ratio: O.ratio,
        coalesce: O.coalesce ? 1 : 0, churn: O.churn, poll_ms: O.pollMs, instances: instances.length,
        log_init_reads: O.logInitReads, log_window_ms: O.logWindowMs, log_evict_reads: O.logEvictReads,
        log_trigger: O.logTrigger.replace(/,/g, ";"),
        client_reads: metrics.clientReads, store_reads: metrics.storeReads,
        reads_per_s: round(metrics.clientReads / elapsed, 1), writes: metrics.writes,
        writes_per_s: round(metrics.writes / elapsed, 2),
        achieved_ratio: round(metrics.clientReads / Math.max(1, metrics.writes), 1),
        read_errors: metrics.readErrors, write_errors: metrics.writeErrors,
        tuples_returned: metrics.tuples, empty_pages: metrics.emptyPages,
        read_p50_ms: round(rl.p50), read_p95_ms: round(rl.p95), read_p99_ms: round(rl.p99),
        read_max_ms: round(rl.max), read_mean_ms: round(rl.mean),
        write_p50_ms: round(wl.p50), write_p95_ms: round(wl.p95), write_p99_ms: round(wl.p99), write_max_ms: round(wl.max),
        pg_cpu_s: round(pgCpu, 2), pg_cpu_ms_per_read: round(pgCpu * 1000 / Math.max(1, metrics.clientReads), 4),
        loadgen_cpu_s: round(loadgenCpu, 2), loadgen_cpu_pct: round(100 * loadgenCpu / elapsed, 1),
        eventloop_p99_ms: round(eld.percentile(99) / 1e6, 2),
        db_blks_read: db1.blks_read - db0.blks_read, db_blks_hit: db1.blks_hit - db0.blks_hit,
        db_tup_returned: db1.tup_returned - db0.tup_returned, db_tup_fetched: db1.tup_fetched - db0.tup_fetched,
        db_xact_commit: db1.xact_commit - db0.xact_commit,
        pss_calls: pss.calls, pss_exec_ms: round(pss.execMs, 1), pss_plan_ms: round(pss.planMs, 1),
        pss_blks_hit: pss.blksHit, pss_blks_read: pss.blksRead, pss_rows: pss.rows,
        log_inits: d("initializations"), log_inits_total: log1 ? log1.initializations : "",
        log_init_failed: log1 ? log1.failedInitializations : "", log_evictions: d("evictions"),
        log_ready_instances: log1 ? log1.readyInstances : "",
        log_reads: d("logReads"), log_fallback_reads: d("fallbackReads"),
        log_appended: d("appendedTuples"), log_removed: d("removedTuples"),
        log_init_ms_total: log1 ? round(log1.initMsTotal, 1) : "",
        log_init_ms_max: log1 ? round(log1.initMsMax, 1) : "",
        log_init_ms_window: d("initMsTotal") === "" ? "" : round(Number(d("initMsTotal")), 1),
        log_backfilled_total: log1 ? log1.backfilledTuples : "",
        log_pin_pg_cpu_s: O.mechanism === "log-forced" ? round(pinPgCpuS, 3) : "",
        log_backfilled_window: d("backfilledTuples"),
        write_conns_per_save: round(writePool.acquisitions / Math.max(1, metrics.writes), 3),
        write_pool_wait_ms_per_save: round(writePool.waitMs / Math.max(1, metrics.writes), 3),
        aftersave_ms_per_save: d("afterSaves") === "" ? "" : round(Number(d("afterSaveMs")) / Math.max(1, Number(d("afterSaves"))), 3),
        aftersave_conns_per_save: d("afterSaves") === "" ? "" : round(Number(d("afterSaveAcquisitions")) / Math.max(1, Number(d("afterSaves"))), 3),
        aftersave_pool_wait_ms_per_save: d("afterSaves") === "" ? "" : round(Number(d("afterSavePoolWaitMs")) / Math.max(1, Number(d("afterSaves"))), 3),
        log_rel_bytes: rel.total, log_rels: rel.detail, db_bytes: rel.dbBytes,
        cache: O.mechanism === "fallback" ? "" : O.cache ? 1 : 0,
        read_checkouts: poolUse.read.checkouts, read_hold_ms: round(poolUse.read.holdMs, 1), read_pool_wait_ms: round(poolUse.read.waitMs, 1),
        write_checkouts: poolUse.write.checkouts, write_hold_ms: round(poolUse.write.holdMs, 1), write_pool_wait_ms: round(poolUse.write.waitMs, 1),
        read_checkouts_per_read: round(poolUse.read.checkouts / Math.max(1, metrics.clientReads), 4),
        read_hold_ms_per_read: round(poolUse.read.holdMs / Math.max(1, metrics.clientReads), 4),
        write_hold_ms_per_save: round(poolUse.write.holdMs / Math.max(1, metrics.writes), 3),
        conns_held_mean: round(heldIntegral / (elapsed * 1000), 2), conns_held_max: heldMax,
        pss_commit_calls: pss.commitCalls, pss_commit_ms: round(pss.commitMs, 1),
        pss_save_calls: pss.saveCalls, pss_save_ms: round(pss.saveMs, 1),
        pss_append_calls: pss.appendCalls, pss_append_ms: round(pss.appendMs, 1),
        pss_lock_calls: pss.lockCalls, pss_lock_ms: round(pss.lockMs, 1),
        pss_call_calls: pss.callCalls, pss_call_ms: round(pss.callMs, 1),
        wait_samples: waits ? waits.samples : "", waits: waits ? waits.text : "",
        mark_lag_samples: mark ? mark.samples : "", mark_lag_p50: mark ? mark.p50 : "",
        mark_lag_p99: mark ? mark.p99 : "", mark_lag_max: mark ? mark.max : "",
        top_statement: pss.top[0] ? String(pss.top[0].query).slice(0, 160) : "",
        error_sample: errorSamples[0] ?? "",
    };
    appendCsv("runs.csv", row);

    pss.top.forEach((s, i) => appendCsv("statements.csv", {
        run_id: runId, rank: i + 1, calls: s.calls, total_exec_ms: round(Number(s.total_exec_time), 1),
        mean_exec_ms: round(Number(s.mean_exec_time), 3), total_plan_ms: round(Number(s.total_plan_time), 1),
        rows: s.rows, shared_blks_hit: s.shared_blks_hit, shared_blks_read: s.shared_blks_read,
        query: String(s.query).slice(0, 400),
    }));

    for (const inst of instances) {
        if (O.mode === "matrix" && inst.clients.length === 0) continue;
        const l = latencySummary(inst.lat);
        appendCsv("instances.csv", {
            run_id: runId, mode: O.mode, mechanism: O.mechanism, instance: inst.id, shape: inst.shape.name,
            negative: inst.shape.negative ? 1 : 0, given: inst.start[0].hash.slice(0, 12), history_tuples: inst.history,
            clients: inst.clients.length, target_rate: inst.targetRate, achieved_rate: round(inst.reads / elapsed, 3),
            reads: inst.reads, store_reads: inst.storeReads, dropped: inst.dropped, errors: inst.errors,
            nonempty_pages: inst.nonEmpty, tuples: inst.tuples, writes: inst.writes,
            p50_ms: round(l.p50), p95_ms: round(l.p95), p99_ms: round(l.p99), max_ms: round(l.max), mean_ms: round(l.mean),
            read_ms_per_s: round(l.sum / elapsed, 3),
        });
    }

    await admin.end();
    console.log(JSON.stringify(row, null, 1));
    const raw: any = (mech.store as any).feedLogController?.stats?.();
    if (raw) {
        const byStatus: Record<string, number> = {};
        for (const i of raw.instances) byStatus[i.status] = (byStatus[i.status] ?? 0) + 1;
        console.error(`[log] instances by status: ${JSON.stringify(byStatus)}; harness feed instances: ${instances.reduce((a, i) => a + i.feedKeys.length, 0)}`);
        const ready = new Set(raw.instances.filter((i: any) => i.status === "ready").map((i: any) => i.instanceKey));
        for (const inst of instances) {
            const flags = inst.feedKeys.map(k => ready.has(k) ? "log" : "fallback");
            if (inst.id < 6 || flags.includes("fallback")) console.error(`[log] ${inst.shape.name} #${inst.id}: ${flags.join(",")}`);
        }
    }
    if (errorSamples.length) console.error("errors:", errorSamples);
}

main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
