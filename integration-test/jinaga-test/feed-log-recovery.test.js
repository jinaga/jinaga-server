const { Pool } = require('pg');
const { buildFeeds, buildModel, dehydrateFact, dehydrateReference, SpecificationParser, Trace, User } = require('jinaga');
const { defaultTrigger, PostgresStore } = require('./jinaga-server');
const fs = require('fs');
const path = require('path');

// Crash recovery of the feed log (jinaga-spec's FeedLogRecovery.lean): a
// durable mark m below which every fact's log work has committed, the work
// of the facts above it rerun at startup, generations noted before the
// inverse queries, and an epoch that fences the saves of a process that
// died.
//
// A crash is simulated by abandoning a store: its pool hands out nothing
// more, every statement it sends from then on never completes, and its
// backends are terminated. A restart is a new store on the same schema.
//
// The suite runs on the `alt` schema, which no other suite keeps feed logs
// in: m and the epoch are per schema, and a store that keeps logs in a
// schema owns them (one process per database).

const connectionString = process.env.JINAGA_TEST_CONNECTION ||
    "postgresql://dev:devpw@db:5432/integrationtest";
// FEED_LOG_RECOVERY_SCHEMA runs it elsewhere, such as `public` of a database
// of its own.
const schema = process.env.FEED_LOG_RECOVERY_SCHEMA || "alt";

const admin = new Pool({ connectionString, max: 4 });
const pools = [];
// The backends of the pools this file opens for its stores and their inserts.
const filePids = new Set();
function newPool(options) {
    const pool = new Pool(options);
    pool.on('error', () => undefined);
    pool.on('connect', client => filePids.add(client.processID));
    pools.push(pool);
    return pool;
}

afterAll(async () => {
    // A crashed store's pool keeps the clients it never released; their
    // backends are terminated, so ending it is not awaited.
    pools.forEach(p => p.end().catch(() => undefined));
    await admin.end();
});

Trace.off();

const suffix = Math.random().toString(36).slice(2, 10);
const siteType = `FR${suffix}.Site`;
const postType = `FR${suffix}.Post`;
const deletedType = `FR${suffix}.Post.Deleted`;
const itemType = `FR${suffix}.Item`;

class Site {
    constructor(creator, domain) {
        this.type = siteType;
        this.creator = creator;
        this.domain = domain;
    }
}
Site.Type = siteType;

class Post {
    constructor(site, createdAt) {
        this.type = postType;
        this.site = site;
        this.createdAt = createdAt;
    }
}
Post.Type = postType;

class PostDeleted {
    constructor(post) {
        this.type = deletedType;
        this.post = post;
    }
}
PostDeleted.Type = deletedType;

// An item of a site, and the item it supersedes, if any.
class Item {
    constructor(site, name, prev) {
        this.type = itemType;
        this.site = site;
        this.name = name;
        if (prev) {
            this.prev = prev;
        }
    }
}
Item.Type = itemType;

buildModel(b => b
    .type(User)
    .type(Site, m => m.predecessor("creator", User))
    .type(Post, m => m.predecessor("site", Site))
    .type(PostDeleted, m => m.predecessor("post", Post))
    .type(Item, m => m.predecessor("site", Site).predecessor("prev", Item))
);

function parse(text) {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

function excludingFeedOf(specification) {
    return buildFeeds(specification).find(feed =>
        feed.matches.some(match => match.conditions.some(c => c.type === "existential")));
}

// The posts of a site that no deletion excludes: a tuple is a post.
const postFeed = excludingFeedOf(parse(`(site: ${siteType}) {
    post: ${postType} [
        post->site: ${siteType} = site
        !E { d: ${deletedType} [ d->post: ${postType} = post ] }
    ]
} => post`));

// The items of a site that no later item supersedes: an item is a tuple and
// the witness that excludes the item it supersedes.
const itemFeed = excludingFeedOf(parse(`(site: ${siteType}) {
    item: ${itemType} [
        item->site: ${siteType} = site
        !E { next: ${itemType} [ next->prev: ${itemType} = item ] }
    ]
} => item`));

const thresholds = { ...defaultTrigger, initCostMs: 1e12 };

function envelopes(fact) {
    return dehydrateFact(fact).map(record => ({ fact: record, signatures: [] }));
}

function hashOf(fact) {
    return dehydrateReference(fact).hash;
}

function sorted(xs) {
    return [...xs].sort();
}

// ---- Stores that can crash ----

// A store on its own pool. `intercept(sql, params, send)` may answer a
// statement itself (hold it, fail it, or send it and change the answer);
// returning undefined sends it as is. `crash()` abandons the store.
function openStore({ log = true, intercept = null, trigger = thresholds } = {}) {
    const real = newPool({ connectionString, max: 10 });
    const state = { dead: false, intercept, pids: new Set() };
    const never = () => new Promise(() => undefined);
    const wrapper = {
        async connect() {
            if (state.dead) {
                return never();
            }
            const client = await real.connect();
            if (!client.quietErrors) {
                client.quietErrors = true;
                client.on('error', () => undefined);
            }
            state.pids.add(client.processID);
            const query = client.query.bind(client);
            return {
                processID: client.processID,
                query(text, params) {
                    if (state.dead) {
                        return never();
                    }
                    const sql = typeof text === 'string' ? text : text.text;
                    const values = typeof text === 'string' ? params : text.values;
                    if (state.intercept) {
                        const answer = state.intercept(sql, values, () => query(text, params));
                        if (answer) {
                            return answer;
                        }
                    }
                    return query(text, params);
                },
                release(err) {
                    return client.release(err);
                }
            };
        }
    };
    const store = new PostgresStore(wrapper, schema, "named", log ? trigger : null);
    const controller = store.feedLogController;
    return {
        store,
        log: controller,
        state,
        async crash() {
            state.dead = true;
            if (controller) {
                controller.markIntervalMs = Infinity;
            }
            await admin.query(`SELECT pg_terminate_backend(pid) FROM unnest($1::int[]) AS pid`, [[...state.pids]]);
        }
    };
}

const opened = [];
function open(options) {
    const s = openStore(options);
    opened.push(s);
    return s;
}

afterEach(async () => {
    // Every store a test opened is gone before the next test starts, so no
    // store but the next test's keeps the schema's logs.
    await Promise.allSettled(opened.splice(0).map(s => s.crash()));
});

// A hold on a statement: `reached` resolves once the statement is held,
// and `release()` sends it.
function hold() {
    let reach, release;
    const reached = new Promise(resolve => reach = resolve);
    const released = new Promise(resolve => release = resolve);
    return {
        reached,
        release,
        answer(send) {
            reach();
            return released.then(send);
        }
    };
}

// ---- Reading the log and the feed ----

const fallback = new PostgresStore(admin, schema, "named");

async function newSite(store) {
    const creator = new User(`creator-${Math.random()}`);
    const site = new Site(creator, `site-${Math.random()}`);
    await store.save(envelopes(site));
    return { site, start: [dehydrateReference(site)] };
}

function tupleKey(tuple) {
    return tuple.facts.map(f => f.hash).join(",");
}

async function drain(store, feed, start, bookmark) {
    const delivered = [];
    for (let pages = 0; pages < 1000; pages++) {
        const page = await store.feed(feed, start, bookmark);
        delivered.push(...page.tuples.map(tupleKey));
        bookmark = page.bookmark;
        if (page.tuples.length === 0) {
            return { delivered, bookmark };
        }
    }
    throw new Error("The feed did not run dry.");
}

// What a fresh backfill holds: the feed query's tuples.
async function feedResults(feed, start) {
    return sorted((await drain(fallback, feed, start, "")).delivered);
}

function describeFeed(feed) {
    return require('jinaga').describeSpecification(feed, 0);
}

async function instanceRow(feed, start) {
    const { rows } = await admin.query(
        `SELECT instance_id, generation, state, watermark FROM ${schema}.feed_log_instance
         WHERE specification = $1 AND givens->0->>'hash' = $2`,
        [describeFeed(feed), start[0].hash]);
    return rows[0];
}

// The log's rows: positioned ones in position order, and the removed ones.
async function logRows(feed, start) {
    const instance = await instanceRow(feed, start);
    if (!instance) {
        return { state: null, served: [], rows: [], removed: [] };
    }
    const { rows } = await admin.query(
        `SELECT position, hashes, removed FROM ${schema}.feed_log_tuple WHERE instance_id = $1
         ORDER BY position NULLS LAST`, [instance.instance_id]);
    const positioned = rows.filter(r => r.position !== null);
    return {
        state: instance.state,
        served: positioned.filter(r => !r.removed).map(r => r.hashes.join(",")),
        rows: positioned.map(r => ({ key: r.hashes.join(","), position: Number(r.position) })),
        removed: rows.filter(r => r.removed).map(r => r.hashes.join(","))
    };
}

// A ready log holds what a fresh backfill would.
async function expectExact(feed, start) {
    const log = await logRows(feed, start);
    expect(log.state).toBe("ready");
    expect(sorted(log.served)).toEqual(await feedResults(feed, start));
}

async function markOf() {
    try {
        const { rows } = await admin.query(`SELECT high FROM ${schema}.feed_log_mark`);
        return rows.length === 0 || rows[0].high === null ? null : Number(rows[0].high);
    }
    catch (e) {
        // A checkout before the mark existed.
        return null;
    }
}

async function factId(fact) {
    const { rows } = await admin.query(
        `SELECT f.fact_id FROM ${schema}.fact f JOIN ${schema}.fact_type t ON t.fact_type_id = f.fact_type_id
         WHERE t.name = $1 AND f.hash = $2`, [fact.type, hashOf(fact)]);
    return rows.length === 0 ? null : Number(rows[0].fact_id);
}

async function advance(log) {
    if (typeof log.advanceMark === 'function') {
        return await log.advanceMark();
    }
    return null;
}

// Wait until this many of this file's sessions wait for a lock. Other files
// run beside this one and save to the same schema, so only the sessions of
// this file's pools count. pg_stat_activity announces no event, so this
// polls it.
async function lockWaiters(n) {
    for (let polls = 0; polls < 100000; polls++) {
        const { rows } = await admin.query(
            `SELECT count(*) AS n FROM pg_stat_activity
             WHERE pid = ANY($1::int[]) AND wait_event_type = 'Lock'`, [[...filePids]]);
        if (Number(rows[0].n) >= n) {
            return;
        }
    }
    throw new Error(`Fewer than ${n} sessions ever waited for a lock.`);
}

const appendCall = sql => sql.includes("jinaga_feed_log_append");
const removeCall = sql => sql.includes("jinaga_feed_log_remove");
const evictCall = sql => sql.includes("jinaga_feed_log_evict");
const insertCall = sql => sql.includes("jinaga_insert_under_save_lock");
const lookupCall = sql => sql.includes("AS v (name, hash)") || sql.includes("jinaga_revoke_save");
const tuplesOf = params => params ? params[params.length - 1] : "";

describe("feed log crash recovery", () => {
    it("reruns at startup the append a crash cut off after the save committed", async () => {
        const held = hold();
        const a = open({ intercept: (sql, params, send) => appendCall(sql) && a.cut ? held.answer(send) : undefined });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        await a.store.save(envelopes(new Post(site, "before")));
        const reader = await drain(a.store, postFeed, start, "");
        expect(reader.bookmark).toMatch(/^L/);

        a.cut = true;
        const lost = new Post(site, "lost");
        a.store.save(envelopes(lost)).catch(() => undefined);
        await held.reached;
        const markAtCrash = await advance(a.log);
        await a.crash();

        const b = open();
        await b.store.ready();
        expect(await b.log.force(postFeed, start, "log")).toBe(true);
        await b.log.idle();
        await expectExact(postFeed, start);
        // The reader holding a bookmark from before the crash is served the
        // tuple the crash cut off.
        const resumed = await drain(b.store, postFeed, start, reader.bookmark);
        expect(resumed.delivered).toEqual([hashOf(lost)]);
        if (markAtCrash !== null) {
            expect(markAtCrash).toBeLessThan(await factId(lost));
            expect(await advance(b.log)).toBeGreaterThanOrEqual(await factId(lost));
        }
    });

    it("reruns at startup the removal a crash cut off", async () => {
        const held = hold();
        const a = open({ intercept: (sql, params, send) => removeCall(sql) && a.cut ? held.answer(send) : undefined });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        const post = new Post(site, "deleted");
        await a.store.save(envelopes(post));
        expect((await logRows(postFeed, start)).served).toEqual([hashOf(post)]);

        a.cut = true;
        a.store.save(envelopes(new PostDeleted(post))).catch(() => undefined);
        await held.reached;
        await advance(a.log);
        await a.crash();

        const b = open();
        await b.store.ready();
        expect(await b.log.force(postFeed, start, "log")).toBe(true);
        await b.log.idle();
        await expectExact(postFeed, start);
        expect((await logRows(postFeed, start)).served).toEqual([]);
    });

    it("keeps a fact pending, and the log converges, when its append fails and so does the eviction meant to recover it", async () => {
        let failing = true;
        let evictFailed;
        const evictFailedOnce = new Promise(resolve => evictFailed = resolve);
        const a = open({
            intercept: (sql) => {
                if (failing && a.armed && appendCall(sql)) {
                    return Promise.reject(new Error("injected append failure"));
                }
                if (failing && a.armed && evictCall(sql)) {
                    evictFailed();
                    return Promise.reject(new Error("injected eviction failure"));
                }
                return undefined;
            }
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);

        a.armed = true;
        const post = new Post(site, "failing");
        await a.store.save(envelopes(post));
        if (a.log.stats().recovery) {
            // The save returned, and its fact's work has not committed.
            expect(a.log.stats().recovery.pending).toBeGreaterThanOrEqual(1);
            expect(await advance(a.log)).toBeLessThan(await factId(post));
        }
        await evictFailedOnce;
        failing = false;
        await a.log.idle();

        // No permanent gap: the log, ready or built again, holds the post.
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        await expectExact(postFeed, start);
        expect(sorted((await drain(a.store, postFeed, start, "")).delivered)).toEqual(await feedResults(postFeed, start));
        if (a.log.stats().recovery) {
            expect(a.log.stats().recovery.pending).toBe(0);
            expect(await advance(a.log)).toBeGreaterThanOrEqual(await factId(post));
        }
    });

    it("keeps the mark below a save that commits first and completes last, and recovery restores it", async () => {
        const held = hold();
        const a = open({
            intercept: (sql, params, send) =>
                appendCall(sql) && a.target && tuplesOf(params).includes(a.target) ? held.answer(send) : undefined
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);

        const earlier = new Post(site, "earlier");
        a.target = hashOf(earlier);
        a.store.save(envelopes(earlier)).catch(() => undefined);
        await held.reached;
        const later = new Post(site, "later");
        await a.store.save(envelopes(later));
        expect(await factId(later)).toBeGreaterThan(await factId(earlier));
        const markAtCrash = await advance(a.log);
        await a.crash();

        const b = open();
        await b.store.ready();
        expect(await b.log.force(postFeed, start, "log")).toBe(true);
        await b.log.idle();
        await expectExact(postFeed, start);
        expect(sorted((await logRows(postFeed, start)).served)).toEqual(sorted([hashOf(earlier), hashOf(later)]));
        if (markAtCrash !== null) {
            expect(markAtCrash).toBeLessThan(await factId(earlier));
        }
    });

    it("logs the facts of a save whose insert committed and whose reply was lost", async () => {
        const held = hold();
        const a = open({
            intercept: (sql, params, send) => {
                if (insertCall(sql) && a.loseReply) {
                    a.loseReply = false;
                    // The call commits; the connection resets before its reply.
                    return send().then(() => { throw new Error("Connection terminated unexpectedly"); });
                }
                if (lookupCall(sql) && a.holdLookup) {
                    a.holdLookup = false;
                    return held.answer(send);
                }
                return undefined;
            }
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);

        const post = new Post(site, "reply lost");
        a.loseReply = true;
        a.holdLookup = true;
        await expect(a.store.save(envelopes(post))).rejects.toThrow("Connection terminated unexpectedly");
        expect(await factId(post)).not.toBeNull();
        if (typeof a.log.advanceMark === 'function') {
            // While its facts are not looked up, the save's floor holds the
            // mark below them.
            await held.reached;
            expect(await a.log.advanceMark()).toBeLessThan(await factId(post));
            held.release();
        }
        // The client retries: the fact is stored already, so this save
        // inserts nothing.
        expect(await a.store.save(envelopes(post))).toEqual([]);
        await a.log.idle();

        await expectExact(postFeed, start);
        expect((await logRows(postFeed, start)).served).toEqual([hashOf(post)]);
        if (typeof a.log.advanceMark === 'function') {
            expect(await advance(a.log)).toBeGreaterThanOrEqual(await factId(post));
        }
    });

    // A save fails on the client while its insert still waits for the save
    // lock (jinaga-spec's assumption 9). The insert is sent on a session of
    // its own, as the save's backend keeps running when its client gives up.
    it("settles a failed save whose insert still waits at the save lock before looking its facts up", async () => {
        const side = newPool({ connectionString, max: 1 });
        let outcome;
        let inserted;
        const a = open({
            intercept: (sql, params) => {
                if (insertCall(sql) && a.detach) {
                    a.detach = false;
                    inserted = side.query(sql, params).then(
                        () => { outcome = "committed"; },
                        e => { outcome = e.code || e.message; });
                    return Promise.reject(new Error("Connection terminated unexpectedly"));
                }
                return undefined;
            }
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        await a.log.idle();

        const blocker = await admin.connect();
        try {
            await blocker.query("BEGIN");
            await blocker.query(`SELECT pg_advisory_xact_lock(1263186513, hashtext(lower($1)))`, [schema]);
            const waiting = new Post(site, "waiting");
            a.detach = true;
            await expect(a.store.save(envelopes(waiting))).rejects.toThrow("Connection terminated unexpectedly");
            await lockWaiters(1);
            // The failure path runs: it either queues behind the insert for
            // the save lock, or (without the settlement) looks up at once.
            const second = lockWaiters(2);
            second.catch(() => undefined);
            await Promise.race([a.log.idle(), second]);
            await blocker.query("COMMIT");
            await inserted;

            // A later save raises what the process knows; the mark may then
            // pass the waiting fact only if its tuple is logged.
            await a.store.save(envelopes(new Post(site, "after")));
            await a.log.idle();
            const mark = await advance(a.log);
            await expectExact(postFeed, start);
            const id = await factId(waiting);
            expect(outcome === "committed" ? id : null).toBe(id);
            if (id !== null && mark !== null) {
                expect((await logRows(postFeed, start)).served).toContain(hashOf(waiting));
            }
        }
        finally {
            await blocker.query("ROLLBACK").catch(() => undefined);
            blocker.release();
        }
    });

    it("refuses the insert of a failed save that reaches the database only after its failure was settled", async () => {
        const side = newPool({ connectionString, max: 1 });
        let late;
        const a = open({
            intercept: (sql, params) => {
                if (insertCall(sql) && a.detach) {
                    a.detach = false;
                    // The insert is delayed in the network; the client gives up first.
                    late = () => side.query(sql, params);
                    return Promise.reject(new Error("Connection terminated unexpectedly"));
                }
                return undefined;
            }
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        await a.log.idle();

        const delayed = new Post(site, "delayed");
        a.detach = true;
        await expect(a.store.save(envelopes(delayed))).rejects.toThrow("Connection terminated unexpectedly");
        await a.log.idle();
        const outcome = await late().then(() => "committed", e => e.code || e.message);

        await a.store.save(envelopes(new Post(site, "after")));
        await a.log.idle();
        await advance(a.log);
        await expectExact(postFeed, start);
        expect(outcome).toBe("JF002");
        expect(await factId(delayed)).toBeNull();
    });

    it("recovers a save of a dead process that takes the save lock ahead of the new process's startup", async () => {
        let outcome;
        let settle;
        const settled = new Promise(resolve => settle = resolve);
        const a = open({
            intercept: (sql, params, send) => insertCall(sql) && a.watch
                ? send().then(r => { outcome = "committed"; settle(); return r; },
                    e => { outcome = e.code || e.message; settle(); throw e; })
                : undefined
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        await a.log.idle();

        // A third session holds the save lock. The old process's insert
        // queues for it first, then the new process's startup.
        const blocker = await admin.connect();
        try {
            await blocker.query("BEGIN");
            await blocker.query(`SELECT pg_advisory_xact_lock(1263186513, hashtext(lower($1)))`, [schema]);
            a.watch = true;
            const early = new Post(site, "early");
            a.store.save(envelopes(early)).catch(() => undefined);
            await lockWaiters(1);
            // The old process dies; its backend still waits at the lock.
            a.state.dead = true;
            const b = open();
            const recovering = b.store.ready();
            if (typeof b.log.start === 'function') {
                await lockWaiters(2);
            }
            await blocker.query("COMMIT");
            await recovering;
            await settled;
            expect(outcome).toBe("committed");

            // The new process saves; the mark may pass the early fact only
            // once its tuple is logged.
            await b.store.save(envelopes(new Post(site, "later")));
            await b.log.idle();
            expect(await b.log.force(postFeed, start, "log")).toBe(true);
            await b.log.idle();
            await advance(b.log);
            await expectExact(postFeed, start);
            expect((await logRows(postFeed, start)).served).toContain(hashOf(early));
        }
        finally {
            await blocker.query("ROLLBACK").catch(() => undefined);
            blocker.release();
        }
    });

    it("refuses a save of a dead process that reaches the save lock after a new process recovered", async () => {
        let outcome;
        let settle;
        const settled = new Promise(resolve => settle = resolve);
        const a = open({
            intercept: (sql, params, send) => insertCall(sql) && a.watch
                ? send().then(r => { outcome = "committed"; settle(); return r; },
                    e => { outcome = e.code || e.message; settle(); throw e; })
                : undefined
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        await a.log.idle();

        // A third session holds the save lock. The new process's startup
        // queues for it first, then the old process's insert.
        const blocker = await admin.connect();
        try {
            await blocker.query("BEGIN");
            await blocker.query(`SELECT pg_advisory_xact_lock(1263186513, hashtext(lower($1)))`, [schema]);
            const b = open();
            const recovering = b.store.ready();
            const recovers = typeof b.log.start === 'function';
            if (recovers) {
                await lockWaiters(1);
            }
            a.watch = true;
            const late = new Post(site, "late");
            a.store.save(envelopes(late)).catch(() => undefined);
            await lockWaiters(recovers ? 2 : 1);
            // The old process dies; its backend still waits at the lock.
            a.state.dead = true;
            await blocker.query("COMMIT");
            await recovering;
            await settled;

            await b.log.idle();
            expect(await b.log.force(postFeed, start, "log")).toBe(true);
            await b.log.idle();
            // Whatever is committed, the log holds: the late save never
            // commits a fact the recovery did not count.
            await expectExact(postFeed, start);
            expect(outcome).toBe("JF001");
            expect(await factId(late)).toBeNull();
        }
        finally {
            await blocker.query("ROLLBACK").catch(() => undefined);
            blocker.release();
        }
    });

    it("never writes a tuple queried against one generation into the next", async () => {
        const held = hold();
        const a = open({
            intercept: (sql, params, send) =>
                appendCall(sql) && a.target && tuplesOf(params).includes(a.target) ? held.answer(send) : undefined
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        const generation = (await instanceRow(postFeed, start)).generation;

        // The post's add is queried; its append waits.
        const post = new Post(site, "stale");
        a.target = hashOf(post);
        const saving = a.store.save(envelopes(post));
        await held.reached;
        // The deletion that excludes it commits, then the log is evicted and
        // built again: its backfill leaves the post out.
        await a.store.save(envelopes(new PostDeleted(post)));
        await a.log.force(postFeed, start, "fallback");
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        expect((await instanceRow(postFeed, start)).generation).toBe(generation + 1);
        // Now the add is written.
        held.release();
        await saving;
        await a.log.idle();

        expect((await logRows(postFeed, start)).served).toEqual([]);
        await expectExact(postFeed, start);
        expect((await drain(a.store, postFeed, start, "")).delivered).toEqual([]);
    });

    it("evicts at startup an initialization a crash interrupted, so it can be built again", async () => {
        const held = hold();
        const a = open({
            intercept: (sql, params, send) => a.cut && sql.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ")
                ? (a.cut = false, held.answer(send)) : undefined
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        await a.store.save(envelopes(new Post(site, "history")));
        a.cut = true;
        a.log.force(postFeed, start, "log").catch(() => undefined);
        await held.reached;
        expect((await instanceRow(postFeed, start)).state).toBe("initializing");
        await a.crash();

        const b = open();
        await b.store.ready();
        await b.log.idle();
        expect((await instanceRow(postFeed, start)).state).toBe("evicted");
        expect(await b.log.force(postFeed, start, "log")).toBe(true);
        await expectExact(postFeed, start);
    });

    it("adopts a log an earlier run left ready without recording an init, and serves its readers from it", async () => {
        const a = open();
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        await a.store.save(envelopes(new Post(site, "one")));
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        expect(a.log.stats().initializations).toBe(1);
        const reader = await drain(a.store, postFeed, start, "");
        await a.store.save(envelopes(new Post(site, "two")));
        await a.log.idle();
        await a.crash();

        const b = open();
        await b.store.ready();
        expect(await b.log.force(postFeed, start, "log")).toBe(true);
        const stats = b.log.stats();
        expect(stats.initializations).toBe(0);
        const instance = stats.instances.find(i => i.status === "ready");
        expect(instance.initCostKnown).toBe(false);
        const resumed = await drain(b.store, postFeed, start, reader.bookmark);
        expect(resumed.delivered.length).toBe(1);
        expect(resumed.bookmark).toMatch(/^L/);
    });

    it("serves an L-bookmark from a stored ready log at the first read after a restart", async () => {
        const a = open();
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        await a.store.save(envelopes(new Post(site, "one")));
        const reader = await drain(a.store, postFeed, start, "");
        await a.log.idle();
        await a.crash();

        const b = open();
        await b.store.ready();
        const page = await b.store.feed(postFeed, start, reader.bookmark);
        expect(page.tuples).toEqual([]);
        expect(page.bookmark).toBe(reader.bookmark);
        expect(b.log.stats().logReads).toBe(1);
    });
});

// The feed log beside a purge, a failed save's retry, a restart's budget of
// logs, and a store that closes.
describe("feed log upkeep", () => {
    const purgeCall = sql => sql.includes("purge_root");

    // Whether the fact is still in the database. A purge's deletes announce
    // no event, so a test waiting for them polls this.
    async function stored(fact) {
        return (await factId(fact)) !== null;
    }

    it("serves no tuple of a purged fact once the purge has committed, while other log work is held", async () => {
        const held = hold();
        let failed = false;
        const a = open({
            intercept: (sql, params, send) => {
                if (appendCall(sql) && a.target && tuplesOf(params).includes(a.target)) {
                    if (!failed) {
                        failed = true;
                        return Promise.reject(new Error("injected append failure"));
                    }
                    return held.answer(send);
                }
                return undefined;
            }
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        const kept = new Post(site, "kept");
        const purged = new Post(site, "purged");
        await a.store.save(envelopes(kept));
        await a.store.save(envelopes(purged));
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        expect(sorted((await drain(a.store, postFeed, start, "")).delivered)).toEqual(sorted([hashOf(kept), hashOf(purged)]));

        // Log work of another site's item, whose save's append fails and
        // whose retry is held: background work a purge must not wait behind.
        const other = await newSite(a.store);
        expect(await a.log.force(itemFeed, other.start, "log")).toBe(true);
        const item = new Item(other.site, "held");
        a.target = hashOf(item);
        await a.store.save(envelopes(item));
        await held.reached;

        // Purge every descendant of the site but the kept post.
        const purging = a.store.purgeDescendants(dehydrateReference(site), [dehydrateReference(kept)]);
        let done = false;
        purging.then(() => done = true, () => done = true);
        for (let polls = 0; !done && await stored(purged); polls++) {
            if (polls > 100000) {
                throw new Error("The purge never deleted the post.");
            }
        }
        expect(await stored(purged)).toBe(false);

        const delivered = (await drain(a.store, postFeed, start, "")).delivered;
        expect(delivered).not.toContain(hashOf(purged));
        expect(delivered).toEqual([hashOf(kept)]);

        held.release();
        await purging;
        await a.log.idle();
    });

    it("leaves no ready log holding a purged tuple when the process crashes during the purge", async () => {
        const held = hold();
        const a = open({
            intercept: (sql, params, send) => evictCall(sql) && a.purging ? held.answer(send) : undefined
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        const kept = new Post(site, "kept");
        await a.store.save(envelopes(kept));
        await a.store.save(envelopes(new Post(site, "purged")));
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        await a.log.idle();

        a.purging = true;
        a.store.purgeDescendants(dehydrateReference(site), [dehydrateReference(kept)]).catch(() => undefined);
        await held.reached;
        await a.crash();

        const b = open();
        await b.store.ready();
        await b.log.idle();
        const log = await logRows(postFeed, start);
        if (log.state === "ready") {
            expect(sorted(log.served)).toEqual(await feedResults(postFeed, start));
        }
        expect(sorted((await drain(b.store, postFeed, start, "")).delivered)).toEqual(await feedResults(postFeed, start));
    });

    it("serves no purged tuple from a log kept before a store with the log off purged", async () => {
        // A feed given the purge root: every one of its tuples is a
        // descendant of the root, and it has no condition on the trigger, so
        // the purge deletes the tuples themselves and no rerun of a fact
        // above the mark removes them.
        const a = open();
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        const kept = new Post(site, "kept");
        await a.store.save(envelopes(kept));
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        const reader = await drain(a.store, postFeed, start, "");
        expect(reader.bookmark).toMatch(/^L/);
        expect(reader.delivered).toEqual([hashOf(kept)]);
        const purged = new Post(site, "purged");
        await a.store.save(envelopes(purged));
        await a.log.idle();
        await expectExact(postFeed, start);
        await advance(a.log);
        await a.store.close();

        const b = open({ log: false });
        expect(await b.store.purgeDescendants(dehydrateReference(site), [dehydrateReference(kept)])).toBeGreaterThan(0);
        expect(await factId(purged)).toBeNull();

        const c = open();
        await c.store.ready();
        const read = await drain(c.store, postFeed, start, reader.bookmark);
        expect(read.delivered).not.toContain(hashOf(purged));
        expect(sorted(read.delivered)).toEqual(await feedResults(postFeed, start));
        expect(c.log.stats().recovery.evictedAtStartup).toBe(true);
        expect(await markOf()).not.toBeNull();
    });

    it("serves a reader woken by a save the tuple the save completes, while its failed append waits to be retried", async () => {
        const held = hold();
        let failed = false;
        const a = open({
            intercept: (sql, params, send) => {
                if (appendCall(sql) && a.target && tuplesOf(params).includes(a.target)) {
                    if (!failed) {
                        failed = true;
                        return Promise.reject(new Error("injected append failure"));
                    }
                    return held.answer(send);
                }
                return undefined;
            }
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        await a.store.save(envelopes(new Post(site, "before")));
        expect(await a.log.force(postFeed, start, "log")).toBe(true);
        const reader = await drain(a.store, postFeed, start, "");
        expect(reader.bookmark).toMatch(/^L/);

        // The save returns, and its listeners are notified, with its append
        // failed and the retry not yet committed.
        const post = new Post(site, "after");
        a.target = hashOf(post);
        await a.store.save(envelopes(post));
        await held.reached;

        // A listener woken by the save reads from its bookmark.
        const woken = await drain(a.store, postFeed, start, reader.bookmark);
        expect(woken.delivered).toContain(hashOf(post));

        held.release();
        await a.log.idle();
        await expectExact(postFeed, start);
        const caughtUp = await drain(a.store, postFeed, start, woken.bookmark);
        expect(caughtUp.bookmark).toMatch(/^L/);
    });

    it("counts the ready logs an earlier run left against maxLogs, read or not", async () => {
        const a = open();
        await a.store.ready();
        const starts = [];
        for (let i = 0; i < 3; i++) {
            const { site, start } = await newSite(a.store);
            await a.store.save(envelopes(new Post(site, `post-${i}`)));
            expect(await a.log.force(postFeed, start, "log")).toBe(true);
            starts.push(start);
        }
        const { start: unlogged } = await newSite(a.store);
        await a.log.idle();
        await a.crash();

        const b = open({ trigger: { ...thresholds, maxLogs: 1 } });
        await b.store.ready();
        // A read of an instance with no log runs the sweep.
        await b.store.feed(postFeed, unlogged, "");
        await b.log.idle();

        const states = await Promise.all(starts.map(async start => (await instanceRow(postFeed, start)).state));
        expect(states.filter(state => state === "ready").length).toBeLessThanOrEqual(1);
        // Each one evicted is served exactly by the fallback.
        for (const start of starts) {
            expect(sorted((await drain(b.store, postFeed, start, "")).delivered)).toEqual(await feedResults(postFeed, start));
        }
    });

    it("stops retrying a failed save's log work when the store closes", async () => {
        let retriedAfterClose;
        const retried = new Promise(resolve => retriedAfterClose = resolve);
        const a = open({
            intercept: (sql) => {
                if (a.armed && appendCall(sql)) {
                    if (a.closed) {
                        retriedAfterClose("retried after close");
                    }
                    return Promise.reject(new Error("injected append failure"));
                }
                return undefined;
            }
        });
        await a.store.ready();
        const { site, start } = await newSite(a.store);
        expect(await a.log.force(postFeed, start, "log")).toBe(true);

        a.armed = true;
        await a.store.save(envelopes(new Post(site, "failing")));
        await a.store.close();
        a.closed = true;

        // Closed, the log has no work left: it does not try again.
        const outcome = await Promise.race([a.log.idle().then(() => "idle"), retried]);
        expect(outcome).toBe("idle");
    });
});

describe("feed log bookmarks with the log turned off", () => {
    it("replays a log bookmark from the start", async () => {
        const store = new PostgresStore(admin, schema, "named");
        const { site, start } = await newSite(store);
        await store.save(envelopes(new Post(site, "one")));
        await store.save(envelopes(new Post(site, "two")));
        const fromStart = await store.feed(postFeed, start, "");
        const fromLog = await store.feed(postFeed, start, "L3:1");
        expect(fromLog).toEqual(fromStart);
        expect(fromLog.tuples.length).toBe(2);
    });
});

// ---- jinaga-spec's feed-log-recovery vectors, against this server ----
//
// Each vector's events drive real saves. A save's insert is held from its
// `issue` until its `save`, then sent on a session of its own (as a backend
// runs on when its process dies), and its reply is held until `ret` or
// `lost`. Each step of a fact's work waits at the feed log's test seam
// (`onStep`) for the vector to release it. A vector fact is a post or an item
// of a fresh site (an item, with the item it supersedes, when some fact is
// both a tuple and a witness), a deletion when it is only a witness.
//
// The server's startup is the model's `fence` and `recover` at once (the
// epoch bump and the read of max(fact_id) under one save lock), so `fence`
// starts a store and `recover` is no step of its own. `deploy` clears the
// mark (high is null, as no server that kept logs has run), so the startup
// evicts every log, and the log is initialized
// again once it has. Recovery and a failed call rerun their pending facts in
// one batch, so a vector's steps after either run as that batch's steps, at
// the first event that names each (a reordering `content_perm` covers).

const vectorDir = path.join(__dirname, "jinaga-server", "feed-log-recovery");
const vectors = fs.existsSync(vectorDir)
    ? fs.readdirSync(vectorDir).filter(f => f.endsWith(".json")).sort()
        .map(f => JSON.parse(fs.readFileSync(path.join(vectorDir, f), "utf8")))
    : [];

function stepOf(event) {
    const kind = Object.keys(event)[0];
    return { kind, ...event[kind] };
}

class Harness {
    constructor(vector) {
        this.vector = vector;
        const facts = new Set(vector.feed.flatMap(t => t.facts));
        const witnesses = new Set(vector.feed.flatMap(t => t.witnesses.flat()));
        this.items = [...facts].some(f => witnesses.has(f));
        this.feed = this.items ? itemFeed : postFeed;
        this.objects = new Map();
        this.serverIds = new Map();
        this.saves = new Map();
        this.factOfSave = new Map(vector.steps.map(stepOf).filter(e => e.kind === "save").map(e => [e.save, e.fact]));
        this.readers = new Map();
        this.store = null;
        this.side = newPool({ connectionString, max: 4 });
        this.parked = [];
        this.waiters = [];
        this.lost = 0;
    }

    tupleOfFact(f) {
        return this.vector.feed.findIndex(t => t.facts.includes(f));
    }

    tupleWitnessed(f) {
        return this.vector.feed.findIndex(t => t.witnesses.some(w => w.includes(f)));
    }

    objectOf(f) {
        if (!this.objects.has(f)) {
            const tuple = this.tupleOfFact(f);
            const witnessed = this.tupleWitnessed(f);
            const prey = witnessed >= 0 ? this.objectOf(this.vector.feed[witnessed].facts[0]) : null;
            let object;
            if (this.items) {
                object = new Item(this.site, `v${f}`, prey);
            }
            else if (tuple >= 0) {
                object = new Post(this.site, `v${f}`);
            }
            else {
                object = new PostDeleted(prey);
            }
            this.objects.set(f, object);
        }
        return this.objects.get(f);
    }

    keyOfTuple(t) {
        return hashOf(this.objectOf(this.vector.feed[t].facts[0]));
    }

    tupleOfKey(key) {
        return this.vector.feed.findIndex((t, i) => this.keyOfTuple(i) === key);
    }

    async open() {
        const s = open({
            intercept: (sql, params) => {
                if (!insertCall(sql) || this.setup) {
                    return undefined;
                }
                // The save's insert, held until the vector's `save`.
                return new Promise((resolve, reject) => {
                    this.inserts.push({ sql, params, resolve, reject, store: s });
                    this.notify();
                });
            }
        });
        this.store = s;
        this.inserts = [];
        s.log.markIntervalMs = Infinity;
        s.log.onStep = (step, ids) => {
            if (this.setup || step === "ret") {
                return;
            }
            if (step === "done" || step === "failed") {
                this.notify();
                return;
            }
            if (step === "lost") {
                this.lost++;
                this.notify();
                return;
            }
            return new Promise((resolve, reject) => {
                this.parked.push({ step, ids, resolve, reject, store: s });
                this.notify();
            });
        };
        await s.store.ready();
    }

    notify() {
        const waiters = this.waiters;
        this.waiters = [];
        waiters.forEach(w => w());
    }

    changed() {
        return new Promise(resolve => this.waiters.push(resolve));
    }

    async until(condition) {
        for (;;) {
            const value = condition();
            if (value) {
                return value;
            }
            await this.changed();
        }
    }

    parkOf(f) {
        const id = this.serverIds.get(f);
        return this.parked.find(p => p.store === this.store && p.ids.includes(id));
    }

    isPending(f) {
        return this.store.log.pending.has(this.serverIds.get(f));
    }

    // Release a parked step and wait for the work to park again or finish.
    async release(park, how = "resolve") {
        this.parked.splice(this.parked.indexOf(park), 1);
        const next = this.changed();
        if (how === "resolve") {
            park.resolve();
        }
        else {
            park.reject(new Error("injected failure"));
        }
        await next;
    }

    // Wait until fact f's work parks at a step, unless it is not pending.
    async parked_(f) {
        return await this.until(() => this.parkOf(f) || (!this.isPending(f) && "none"));
    }

    async run() {
        const v = this.vector;
        this.setup = true;
        await this.open();
        const { site, start } = await newSite(this.store.store);
        this.site = site;
        this.start = start;
        expect(await this.store.log.force(this.feed, start, "log")).toBe(true);
        await this.store.log.idle();
        this.baseline = await this.store.log.advanceMark();
        this.setup = false;
        for (const event of v.steps) {
            await this.apply(stepOf(event));
        }
        return await this.observe();
    }

    async apply(e) {
        const log = () => this.store.log;
        switch (e.kind) {
            case "issue": {
                // A save the vector never commits saves a fact outside the feed.
                const fact = this.factOfSave.get(e.save);
                const object = fact === undefined
                    ? new Site(new User(`unsaved-${Math.random()}`), "unsaved")
                    : this.objectOf(fact);
                const held = this.inserts.length;
                this.store.store.save(envelopes(object)).catch(() => undefined);
                await this.until(() => this.inserts.length > held);
                this.saves.set(e.save, { insert: this.inserts[this.inserts.length - 1] });
                return;
            }
            case "save": {
                const save = this.saves.get(e.save);
                try {
                    const result = await this.side.query(save.insert.sql, save.insert.params);
                    save.result = result;
                    this.serverIds.set(e.fact, result.rows[0].fact_id);
                }
                catch (error) {
                    save.error = error;
                }
                return;
            }
            case "ret":
            case "lost": {
                const save = this.saves.get(e.save);
                const fact = this.factOfSave.get(e.save);
                if (e.kind === "ret" && save.result) {
                    // The store takes the reply, makes the fact pending, and
                    // its work parks at its first step.
                    save.insert.resolve(save.result);
                    await this.until(() => this.isPending(fact));
                }
                else {
                    const lost = this.lost;
                    save.insert.reject(save.error ?? new Error("Connection terminated unexpectedly"));
                    await this.until(() => this.lost > lost);
                }
                return;
            }
            case "generation":
            case "query":
            case "remove":
            case "append": {
                if (!this.serverIds.has(e.fact)) {
                    return;
                }
                const park = await this.parked_(e.fact);
                if (park !== "none" && park.step === e.kind) {
                    await this.release(park);
                }
                return;
            }
            case "fail": {
                const park = this.parkOf(e.fact);
                if (park && park.step !== "generation") {
                    await this.release(park, "reject");
                }
                return;
            }
            case "advance":
                await log().advanceMark();
                return;
            case "crash":
                await this.store.crash();
                return;
            case "deploy":
                // As before the first server that kept logs: no mark.
                await admin.query(`UPDATE ${schema}.feed_log_mark SET high = NULL`);
                this.deployed = true;
                return;
            case "fence":
                await this.open();
                if (this.deployed) {
                    this.deployed = false;
                    await this.until(() => this.store.log.stats().recovery.evictedAtStartup);
                    expect(await log().force(this.feed, this.start, "log")).toBe(true);
                    this.readers.clear();
                }
                return;
            case "recover":
                return;
            case "reinit":
                await log().force(this.feed, this.start, "fallback");
                expect(await log().force(this.feed, this.start, "log")).toBe(true);
                this.readers.clear();
                return;
            case "read": {
                const reader = this.readers.get(e.reader) ?? { bookmark: "", got: [] };
                const page = await this.store.store.feed(this.feed, this.start, reader.bookmark);
                for (const tuple of page.tuples) {
                    reader.got.push({ tuple: this.tupleOfKey(tupleKey(tuple)), position: Number(tuple.bookmark.split(":")[1]) });
                }
                reader.bookmark = page.bookmark;
                this.readers.set(e.reader, reader);
                return;
            }
            default:
                throw new Error(`Event ${e.kind} is not mapped.`);
        }
    }

    async observe() {
        const rows = await logRows(this.feed, this.start);
        const reader = this.readers.get(0);
        // The vector's facts that are committed, by their server ids.
        const facts = [];
        for (const [f, object] of [...this.objects.entries()].sort((x, y) => x[0] - y[0])) {
            const id = await factId(object);
            if (id !== null) {
                facts.push({ f, id });
            }
        }
        return {
            served: rows.served.map(k => this.tupleOfKey(k)),
            rows: rows.rows.map(r => ({ tuple: this.tupleOfKey(r.key), position: r.position })),
            removed: sorted(new Set(rows.removed.map(k => this.tupleOfKey(k)))),
            reader: reader
                ? { got: reader.got, bookmark: Number(reader.bookmark.split(":")[1] ?? 0) }
                : { got: [], bookmark: 0 },
            high: await markOf(),
            facts
        };
    }
}

describe("jinaga-spec feed-log-recovery vectors", () => {
    it("has the vectors", () => {
        expect(vectors.length).toBe(17);
    });

    for (const vector of vectors) {
        it(`${vector.name}: ${vector.description}`, async () => {
            const harness = new Harness(vector);
            const got = await harness.run();
            const expected = vector.expected;
            expect(got.facts.map(x => x.f)).toEqual(expected.facts);
            expect(got.served).toEqual(expected.served);
            // The positioned rows, less those of removed tuples. An add
            // inverse from jinaga's invertSpecification does not check the
            // negative condition on the fact it pins (at a fact's arrival
            // nothing can name it yet), so a rerun add of a tuple whose
            // witness is already stored positions its tombstone, which stays
            // removed: a row the model, whose add checks every witness, does
            // not have. No reader is served it.
            const removed = new Set(got.removed);
            expect(got.rows.filter(r => !removed.has(r.tuple))).toEqual(expected.rows.filter(r => !removed.has(r.tuple)));
            expect(got.removed).toEqual(sorted(new Set(expected.removed)));
            expect(got.reader).toEqual(expected.reader);
            // m in the server's fact ids: at or above the id of every
            // committed fact at or below the vector's mark, and below the id
            // of every one above it.
            for (const { f, id } of got.facts) {
                if (f <= expected.high) {
                    expect(got.high).toBeGreaterThanOrEqual(id);
                }
                else {
                    expect(got.high).toBeLessThan(id);
                }
            }
        });
    }
});
