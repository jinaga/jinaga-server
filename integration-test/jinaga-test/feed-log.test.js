const { Client, Pool } = require('pg');
const { buildFeeds, buildModel, dehydrateFact, dehydrateReference, SpecificationParser, Trace, User } = require('jinaga');
const { defaultTrigger, PostgresStore } = require('./jinaga-server');

// The feed log (JinagaServerConfig.feedLog, jinaga-spec#158) against the feed
// query it stands in for. Every save goes through a store with the log, so
// the write path keeps the logs; reads compare that store with one that has
// no log on the same database.
//
// The connection string can be overridden to run this file against a local
// cluster outside docker compose.

const connectionString = process.env.JINAGA_TEST_CONNECTION ||
    "postgresql://dev:devpw@db:5432/integrationtest";

const pool = new Pool({ connectionString, max: 20 });

afterAll(async () => {
    await pool.end();
});

Trace.off();

// Each run uses its own type names, so one run's facts are not another's.
const suffix = Math.random().toString(36).slice(2, 10);
const siteType = `FL${suffix}.Site`;
const postType = `FL${suffix}.Post`;
const titleType = `FL${suffix}.Title`;
const deletedType = `FL${suffix}.Post.Deleted`;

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

class Title {
    constructor(post, value) {
        this.type = titleType;
        this.post = post;
        this.value = value;
    }
}
Title.Type = titleType;

class PostDeleted {
    constructor(post) {
        this.type = deletedType;
        this.post = post;
    }
}
PostDeleted.Type = deletedType;

buildModel(b => b
    .type(User)
    .type(Site, m => m.predecessor("creator", User))
    .type(Post, m => m.predecessor("site", Site))
    .type(Title, m => m.predecessor("post", Post))
    .type(PostDeleted, m => m.predecessor("post", Post))
);

function parse(text) {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

// Posts that are not deleted, with their titles. buildFeeds makes an
// excluding feed of it, with one negative level, and a feed of deletions.
const specification = parse(`(site: ${siteType}) {
    post: ${postType} [
        post->site: ${siteType} = site
        !E { d: ${deletedType} [ d->post: ${postType} = post ] }
    ]
    title: ${titleType} [ title->post: ${postType} = post ]
} => { post = post title = title }`);
const feeds = buildFeeds(specification);
const excludingFeed = feeds.find(feed =>
    feed.matches.some(match => match.conditions.some(c => c.type === "existential")));

// A trigger that never initializes on its own: the tests pin what they log.
const thresholds = { ...defaultTrigger, initCostMs: 1e12 };

function envelopes(fact) {
    return dehydrateFact(fact).map(record => ({ fact: record, signatures: [] }));
}

function tupleKey(tuple) {
    return tuple.facts.map(f => f.hash).join(",");
}

// Page from a bookmark until an empty page, the way a client catches up.
async function drain(store, feed, start, bookmark) {
    const delivered = new Set();
    for (let pages = 0; pages < 10000; pages++) {
        const page = await store.feed(feed, start, bookmark);
        page.tuples.forEach(t => delivered.add(tupleKey(t)));
        bookmark = page.bookmark;
        if (page.tuples.length === 0) {
            return { delivered, bookmark };
        }
    }
    throw new Error("The feed did not run dry.");
}

async function fullRead(store, feed, start) {
    return (await drain(store, feed, start, "")).delivered;
}

function sorted(set) {
    return [...set].sort();
}

let seed = 4242;
function random() {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed / 0x7fffffff;
}

async function newSite(store) {
    const creator = new User(`creator-${Math.random()}`);
    const site = new Site(creator, `site-${Math.random()}`);
    await store.save(envelopes(site));
    return { site, start: [dehydrateReference(site)] };
}

// Polling the store for a state the listener reaches on its own
// connection, which no event of the store's announces.
async function listening(controller) {
    for (let i = 0; i < 100 && !(controller.stats().watermarkCache || {}).live; i++) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
}

// Read until the tuple shows up. Another process's notification reaches this
// one's listener in its own time, announced by no event this test can await,
// so the reads are spaced by a short sleep. Every empty answer must keep the
// bookmark, so that the read after it still finds the tuple.
async function readUntil(store, feed, start, bookmark, found) {
    for (let attempt = 0; attempt < 300; attempt++) {
        const page = await store.feed(feed, start, bookmark);
        if (page.tuples.some(found)) {
            return page;
        }
        if (page.tuples.length === 0) {
            expect(page.bookmark).toBe(bookmark);
        }
        bookmark = page.bookmark;
        await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error("The tuple was never read.");
}

describe("feed log", () => {
    let logStore;
    let fallbackStore;

    beforeEach(() => {
        logStore = new PostgresStore(pool, "public", "named", thresholds);
        logStore.feedLogController.setDefaultMode("log");
        fallbackStore = new PostgresStore(pool, "public", "named");
    });

    afterEach(async () => {
        await logStore.feedLogController.idle();
        await logStore.close();
    });

    it("serves the same tuples as the feed query through interleaved saves and paged reads", async () => {
        const { site, start } = await newSite(logStore);
        const posts = [];
        // Enough history for the backfill and the reads to page.
        for (let i = 0; i < 120; i++) {
            const post = new Post(site, `seed-${i}`);
            posts.push(post);
            await logStore.save([...envelopes(post), ...envelopes(new Title(post, `t${i}`))]);
        }
        for (const feed of feeds) {
            expect(await logStore.feedLogController.force(feed, start, "log")).toBe(true);
        }

        // Incremental readers on the log, some starting from a fallback
        // bookmark taken at random, so that they cross from one path to the other.
        const readers = [];
        for (const feed of feeds) {
            for (let r = 0; r < 4; r++) {
                let bookmark = "";
                if (r > 0) {
                    const page = await fallbackStore.feed(feed, start, "");
                    const tuples = page.tuples;
                    bookmark = tuples.length > 0
                        ? tuples[Math.floor(random() * tuples.length)].bookmark
                        : page.bookmark;
                }
                const startedFrom = bookmark;
                const owed = (await drain(fallbackStore, feed, start, startedFrom)).delivered;
                readers.push({ feed, bookmark, startedFrom, owed, delivered: new Set() });
            }
        }

        for (let step = 0; step < 150; step++) {
            const action = random();
            if (action < 0.3) {
                const post = new Post(site, `step-${step}`);
                posts.push(post);
                await logStore.save(envelopes(post));
            }
            else if (action < 0.6) {
                const post = posts[Math.floor(random() * posts.length)];
                await logStore.save(envelopes(new Title(post, `s${step}`)));
            }
            else if (action < 0.7) {
                const post = posts[Math.floor(random() * posts.length)];
                await logStore.save(envelopes(new PostDeleted(post)));
            }
            else {
                const reader = readers[Math.floor(random() * readers.length)];
                const page = await logStore.feed(reader.feed, start, reader.bookmark);
                page.tuples.forEach(t => reader.delivered.add(tupleKey(t)));
                reader.bookmark = page.bookmark;
            }

            if (step % 25 === 0) {
                for (const feed of feeds) {
                    expect(sorted(await fullRead(logStore, feed, start)))
                        .toEqual(sorted(await fullRead(fallbackStore, feed, start)));
                }
            }
        }

        for (const feed of feeds) {
            expect(sorted(await fullRead(logStore, feed, start)))
                .toEqual(sorted(await fullRead(fallbackStore, feed, start)));
        }

        // No reader missed a tuple. A reader owes every tuple the feed query
        // held past its starting bookmark that is still in the feed, and
        // every tuple that arrived since.
        for (const reader of readers) {
            const rest = await drain(logStore, reader.feed, start, reader.bookmark);
            rest.delivered.forEach(t => reader.delivered.add(t));
            const now = await fullRead(fallbackStore, reader.feed, start);
            const sinceStart = (await drain(fallbackStore, reader.feed, start, reader.startedFrom)).delivered;
            for (const tuple of sinceStart) {
                if (now.has(tuple)) {
                    expect(reader.delivered.has(tuple)).toBe(true);
                }
            }
        }
        expect(logStore.feedLogController.stats().logReads).toBeGreaterThan(0);
    });

    it("makes no tuple visible behind a reader's bookmark while writers run concurrently", async () => {
        const { site, start } = await newSite(logStore);
        const seedPost = new Post(site, "seed");
        await logStore.save([...envelopes(seedPost), ...envelopes(new Title(seedPost, "seed"))]);
        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);

        const writers = 8;
        const savesPerWriter = 15;
        let writing = true;
        const writes = Promise.all([...Array(writers).keys()].map(async w => {
            for (let i = 0; i < savesPerWriter; i++) {
                const post = new Post(site, `w${w}-${i}`);
                await logStore.save([...envelopes(post), ...envelopes(new Title(post, `w${w}-${i}`))]);
            }
        })).finally(() => { writing = false; });

        // Each reader polls while the writers run, remembering every position
        // it has been handed. A tuple that later appears at or below a
        // bookmark the reader already passed, and was not delivered to it,
        // would be the failure.
        const readers = [...Array(4).keys()].map(async () => {
            let bookmark = "";
            const delivered = new Set();
            let passed = 0;
            while (writing) {
                const page = await logStore.feed(excludingFeed, start, bookmark);
                page.tuples.forEach(t => delivered.add(tupleKey(t)));
                const position = Number(page.bookmark.split(":")[1]);
                expect(position).toBeGreaterThanOrEqual(passed);
                passed = position;
                bookmark = page.bookmark;
            }
            return { bookmark, delivered, passed };
        });
        await writes;
        const results = await Promise.all(readers);

        const expected = await fullRead(fallbackStore, excludingFeed, start);
        expect(expected.size).toBe(1 + writers * savesPerWriter);
        expect(sorted(await fullRead(logStore, excludingFeed, start))).toEqual(sorted(expected));

        const positions = await pool.query(
            `SELECT t.position, t.hashes FROM public.feed_log_tuple t
             JOIN public.feed_log_instance i ON i.instance_id = t.instance_id
             WHERE i.specification = $1 AND i.givens->0->>'hash' = $2 AND t.position IS NOT NULL`,
            [describe_(excludingFeed), start[0].hash]);
        for (const result of results) {
            // Everything at or below the bookmark it held was delivered to it.
            for (const row of positions.rows) {
                if (Number(row.position) <= result.passed) {
                    expect(result.delivered.has(row.hashes.join(","))).toBe(true);
                }
            }
            // And the rest arrives from that bookmark.
            const rest = await drain(logStore, excludingFeed, start, result.bookmark);
            rest.delivered.forEach(t => result.delivered.add(t));
            expect(sorted(result.delivered)).toEqual(sorted(expected));
        }
    });

    it("backfills while writers save, with no tuple lost or doubled", async () => {
        const { site, start } = await newSite(logStore);
        for (let i = 0; i < 50; i++) {
            const post = new Post(site, `pre-${i}`);
            await logStore.save([...envelopes(post), ...envelopes(new Title(post, `pre-${i}`))]);
        }
        const writes = Promise.all([...Array(6).keys()].map(async w => {
            for (let i = 0; i < 10; i++) {
                const post = new Post(site, `during-${w}-${i}`);
                await logStore.save([...envelopes(post), ...envelopes(new Title(post, `during-${w}-${i}`))]);
            }
        }));
        const initialized = logStore.feedLogController.force(excludingFeed, start, "log");
        await writes;
        expect(await initialized).toBe(true);

        const expected = await fullRead(fallbackStore, excludingFeed, start);
        expect(expected.size).toBe(110);
        const page = await drain(logStore, excludingFeed, start, "");
        expect(sorted(page.delivered)).toEqual(sorted(expected));

        const { rows } = await pool.query(
            `SELECT count(*) AS n FROM public.feed_log_tuple t
             JOIN public.feed_log_instance i ON i.instance_id = t.instance_id
             WHERE i.givens->0->>'hash' = $1 AND i.specification = $2 AND t.position IS NOT NULL AND NOT t.removed`,
            [start[0].hash, describe_(excludingFeed)]);
        expect(Number(rows[0].n)).toBe(110);
    });

    it("removes a tuple when its negative condition becomes true, leaving its position a gap", async () => {
        const { site, start } = await newSite(logStore);
        const kept = new Post(site, "kept");
        const doomed = new Post(site, "doomed");
        await logStore.save([...envelopes(kept), ...envelopes(new Title(kept, "kept"))]);
        await logStore.save([...envelopes(doomed), ...envelopes(new Title(doomed, "doomed"))]);
        // Excluded before the log exists: the backfill never holds it.
        const early = new Post(site, "early");
        await logStore.save([...envelopes(early), ...envelopes(new Title(early, "early"))]);
        await logStore.save(envelopes(new PostDeleted(early)));

        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
        const before = await drain(logStore, excludingFeed, start, "");
        expect(before.delivered.size).toBe(2);
        const doomedHash = dehydrateReference(doomed).hash;
        expect([...before.delivered].some(t => t.startsWith(doomedHash))).toBe(true);

        await logStore.save(envelopes(new PostDeleted(doomed)));
        const after = await drain(logStore, excludingFeed, start, "");
        expect(sorted(after.delivered)).toEqual(sorted(await fullRead(fallbackStore, excludingFeed, start)));
        expect(after.delivered.size).toBe(1);
        expect([...after.delivered].some(t => t.startsWith(doomedHash))).toBe(false);
        // The bookmark did not move back, and a reader at it has nothing new.
        expect(after.bookmark).toBe(before.bookmark);

        // A title added to the deleted post later is not logged either.
        await logStore.save(envelopes(new Title(doomed, "too late")));
        const later = await drain(logStore, excludingFeed, start, "");
        expect(sorted(later.delivered)).toEqual(sorted(await fullRead(fallbackStore, excludingFeed, start)));
    });

    it("initializes a log on demand and evicts it when demand falls", async () => {
        const controller = logStore.feedLogController;
        controller.setDefaultMode("auto");
        // A fallback read saves what it cost (a log read is priced at
        // nothing), and an init costs 2.5 fallback reads: the trigger logs the
        // instance after a few reads, from their observed cost.
        controller.setTrigger({ logReadMs: 0, initCostMs: 0, initReadRatio: 2.5, hitCostMs: 1, shapeCostMs: 0 });
        const { site, start } = await newSite(logStore);
        const post = new Post(site, "demand");
        await logStore.save([...envelopes(post), ...envelopes(new Title(post, "demand"))]);

        let reads = 0;
        while (controller.stats().readyInstances === 0 && reads < 20) {
            expect((await logStore.feed(excludingFeed, start, "")).bookmark).not.toMatch(/^L/);
            reads++;
            await controller.idle();
        }
        expect(reads).toBeGreaterThanOrEqual(3);
        expect(reads).toBeLessThan(20);
        const ready = controller.stats().instances.find(i => i.status === "ready");
        expect(ready.fallbackMs).toBeGreaterThan(0);
        const page = await logStore.feed(excludingFeed, start, "");
        expect(page.bookmark).toMatch(/^L1:/);
        expect(page.tuples.length).toBe(1);

        // A write that lands in the log is counted; once a landing write
        // costs more than the reads saved, the sweep evicts the log.
        const another = new Post(site, "landing");
        await logStore.save([...envelopes(another), ...envelopes(new Title(another, "landing"))]);
        const instance = controller.stats().instances.find(i => i.status === "ready");
        expect(instance.writes).toBeCloseTo(1, 3);
        controller.setTrigger({ hitCostMs: 1e9 });
        await controller.sweep();
        expect(controller.stats().readyInstances).toBe(0);
        expect((await logStore.feed(excludingFeed, start, page.bookmark)).bookmark).not.toMatch(/^L/);
    });

    it("carries a reader across eviction and re-initialization without a miss", async () => {
        const { site, start } = await newSite(logStore);
        for (let i = 0; i < 5; i++) {
            const post = new Post(site, `e-${i}`);
            await logStore.save([...envelopes(post), ...envelopes(new Title(post, `e-${i}`))]);
        }
        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
        const first = await drain(logStore, excludingFeed, start, "");
        expect(first.bookmark).toMatch(/^L1:/);

        await logStore.feedLogController.force(excludingFeed, start, "fallback");
        const post = new Post(site, "while-evicted");
        await logStore.save([...envelopes(post), ...envelopes(new Title(post, "while-evicted"))]);
        // A log bookmark on an instance with no log reads the fallback from the start.
        const fallback = await drain(logStore, excludingFeed, start, first.bookmark);
        expect(fallback.delivered.size).toBe(6);
        expect(fallback.bookmark).not.toMatch(/^L/);

        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
        const another = new Post(site, "after");
        await logStore.save([...envelopes(another), ...envelopes(new Title(another, "after"))]);
        // A fact-id bookmark crosses onto the log, and a stale generation reads it from the start.
        const crossed = await drain(logStore, excludingFeed, start, fallback.bookmark);
        expect([...crossed.delivered].some(t => t.startsWith(dehydrateReference(another).hash))).toBe(true);
        expect(crossed.bookmark).toMatch(/^L2:/);
        const stale = await drain(logStore, excludingFeed, start, first.bookmark);
        expect(stale.delivered.size).toBe(7);
    });

    it("reads only the logged instances a save's inverses name, and none for a type no logged shape pins", async () => {
        const sites = [];
        for (let i = 0; i < 4; i++) {
            const { site, start } = await newSite(logStore);
            expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
            sites.push({ site, start });
        }
        const write = () => logStore.feedLogController.stats().write;

        // A post with its title lands in one of the four logs. The save reads
        // that one instance row, not every logged instance of its types.
        const before = write();
        const post = new Post(sites[0].site, "lands");
        await logStore.save([...envelopes(post), ...envelopes(new Title(post, "lands"))]);
        const after = write();
        expect(after.lookupRows - before.lookupRows).toBe(1);
        expect(sorted(await fullRead(logStore, excludingFeed, sites[0].start)))
            .toEqual(sorted(await fullRead(fallbackStore, excludingFeed, sites[0].start)));
        expect((await fullRead(logStore, excludingFeed, sites[0].start)).size).toBe(1);

        // A site is a given of the shape, never pinned by an inverse: its save
        // looks up nothing.
        await newSite(logStore);
        const afterSite = write();
        expect(afterSite.lookupStatements - after.lookupStatements).toBe(0);
        expect(afterSite.lookupRows - after.lookupRows).toBe(0);
    });

    it("agrees with the fallback when a save's predecessors commit in another process while it waits for the save lock", async () => {
        // jinaga-server#385 resolves a reference to a stored predecessor
        // inside the insert statement, so that a predecessor another save
        // commits while this one waits for the save lock still gets its edge
        // and ancestors. The log's inverses read those edges after the commit,
        // on the same connection; this checks they see them, for an add and
        // for a removal, by holding the save lock while both saves queue.
        const otherPool = new Pool({ connectionString, max: 5 });
        const other = new PostgresStore(otherPool, "public", "named", thresholds);
        const holder = await pool.connect();
        try {
            const { site, start } = await newSite(logStore);
            expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
            // Every type and role stored already, so that neither save waits
            // on the other's uncommitted fact_type or role row.
            const warm = new Post(site, "warm");
            await logStore.save([...envelopes(new Title(warm, "warm")), ...envelopes(new PostDeleted(warm))]);
            const kept = new Post(site, "kept");
            const excluded = new Post(site, "excluded");

            await holder.query("BEGIN");
            await holder.query("SELECT pg_advisory_xact_lock($1::integer, hashtext(lower($2::text)))", [1263186513, "public"]);
            // Polls pg_locks, which announces no event, for each save to
            // queue on the lock behind the holder; lock waiters are granted
            // in queue order, so the predecessors commit first.
            const waiting = async n => {
                for (let i = 0; i < 500; i++) {
                    const { rows } = await pool.query("SELECT count(*)::integer AS n FROM pg_locks" +
                        " WHERE locktype = 'advisory' AND NOT granted AND classid::bigint = 1263186513");
                    if (rows[0].n >= n) return;
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                throw new Error(`${n} saves never queued on the save lock.`);
            };
            const predecessors = other.save([...envelopes(kept), ...envelopes(excluded)]);
            await waiting(1);
            // The successors' own existence check runs now, before their
            // predecessors commit; only the insert statement can find them.
            const successors = logStore.save([
                { fact: dehydrateFact(new Title(kept, "kept")).pop(), signatures: [] },
                { fact: dehydrateFact(new Title(excluded, "excluded")).pop(), signatures: [] },
                { fact: dehydrateFact(new PostDeleted(excluded)).pop(), signatures: [] }
            ]);
            await waiting(2);
            await holder.query("COMMIT");
            await predecessors;
            expect((await successors).length).toBe(3);

            const expected = await fullRead(fallbackStore, excludingFeed, start);
            expect(expected.size).toBe(1);
            const page = await logStore.feed(excludingFeed, start, "");
            expect(page.bookmark).toMatch(/^L/);
            expect(sorted(await fullRead(logStore, excludingFeed, start))).toEqual(sorted(expected));
        }
        finally {
            holder.release();
            await other.close();
            await otherPool.end();
        }
    });

    it("keeps a tuple removed when its removal commits between the inverse that found it and its append", async () => {
        // The titles of a post, a second logged shape that pins titles. Its
        // instance is created first, so its id is lower, and an append to
        // both instances locks it first.
        const titlesFeed = buildFeeds(parse(`(post: ${postType}) {
            title: ${titleType} [ title->post: ${postType} = post ]
        } => title`))[0];
        const holder = await pool.connect();
        try {
            const { site, start } = await newSite(logStore);
            const post = new Post(site, "raced");
            await logStore.save(envelopes(post));
            const postStart = [dehydrateReference(post)];
            expect(await logStore.feedLogController.force(titlesFeed, postStart, "log")).toBe(true);
            expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);

            // Hold the titles instance's row, so that the title's append,
            // after its inverses have found the tuple, waits before it locks
            // the site's instance.
            await holder.query("BEGIN");
            const { rows } = await holder.query(
                `SELECT instance_id FROM public.feed_log_instance WHERE givens = $1::jsonb AND state = 'ready' FOR UPDATE`,
                [JSON.stringify(postStart.map(r => ({ type: r.type, hash: r.hash })))]);
            expect(rows.length).toBe(1);
            const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
            const titled = logStore.save(envelopes(new Title(post, "raced")).slice(-1));
            // Polls pg_stat_activity, which announces no event, until the
            // append waits on the held row.
            let waiting = false;
            for (let i = 0; i < 500 && !waiting; i++) {
                const { rows } = await pool.query(
                    "SELECT count(*)::integer AS n FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [pid]);
                waiting = rows[0].n > 0;
                if (!waiting) await new Promise(resolve => setTimeout(resolve, 10));
            }
            expect(waiting).toBe(true);

            // The deletion's removal finds no positioned row and leaves a
            // tombstone, which the title's append then meets.
            await logStore.save(envelopes(new PostDeleted(post)).slice(-1));
            await holder.query("COMMIT");
            await titled;

            const expected = await fullRead(fallbackStore, excludingFeed, start);
            expect(expected.size).toBe(0);
            expect((await logStore.feed(excludingFeed, start, "")).bookmark).toMatch(/^L/);
            expect(sorted(await fullRead(logStore, excludingFeed, start))).toEqual(sorted(expected));
        }
        finally {
            await holder.query("ROLLBACK").catch(() => undefined);
            holder.release();
        }
    });

    it("does not log an instance whose given is not stored", async () => {
        // A given saved later is not an output of its feed, so no inverse
        // appends what its arrival completes (jinaga-spec#146).
        const creator = new User(`creator-${Math.random()}`);
        const site = new Site(creator, `unsaved-${Math.random()}`);
        const start = [dehydrateReference(site)];
        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(false);
        const page = await logStore.feed(excludingFeed, start, "");
        expect(page.bookmark).not.toMatch(/^L/);
    });

    it("survives an eviction that fails during a sweep", async () => {
        // A sweep starts its evictions without awaiting them. One that
        // rejected with nothing to handle it was an unhandled rejection,
        // which ends a Node process by default.
        const failingPool = new Pool({ connectionString, max: 5 });
        const connect = failingPool.connect.bind(failingPool);
        let failing = false;
        failingPool.connect = (...args) => failing
            ? Promise.reject(new Error("injected connection failure"))
            : connect(...args);
        const store = new PostgresStore(failingPool, "public", "named", thresholds);
        const unhandled = [];
        const onUnhandled = reason => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);
        try {
            const { site, start } = await newSite(store);
            const post = new Post(site, "swept");
            await store.save([...envelopes(post), ...envelopes(new Title(post, "swept"))]);
            const controller = store.feedLogController;
            expect(await controller.force(excludingFeed, start, "log")).toBe(true);
            await controller.force(excludingFeed, start, "auto");
            // A read starts a sweep once sweepMs has passed, and the sweep
            // evicts the log, which is over the budget of none.
            controller.setTrigger({ maxLogs: 0, sweepMs: 1 });
            await new Promise(resolve => setTimeout(resolve, 5)); // past sweepMs

            failing = true;
            await expect(store.feed(excludingFeed, start, "")).rejects.toThrow("injected");
            // Node reports an unhandled rejection once the microtask queue
            // has drained.
            await new Promise(resolve => setImmediate(resolve));
            await new Promise(resolve => setImmediate(resolve));
            failing = false;
            await controller.idle();
            expect(unhandled).toEqual([]);
            // The reads that follow are still exact.
            expect(sorted(await fullRead(store, excludingFeed, start)))
                .toEqual(sorted(await fullRead(fallbackStore, excludingFeed, start)));
        }
        finally {
            process.off("unhandledRejection", onUnhandled);
            failing = false;
            await store.feedLogController.evictAll();
            await store.close();
            await failingPool.end();
        }
    });

    it("appends a save committed by another process to this process's log", async () => {
        // Two stores on two pools: two processes sharing the database, each
        // with its own demand, routing and caches.
        const otherPool = new Pool({ connectionString, max: 5 });
        // The same feed under its own label names, so a shape no other test
        // has logged: the other process has never seen it logged when it
        // first saves.
        const feed = buildFeeds(parse(`(s: ${siteType}) {
            p: ${postType} [
                p->site: ${siteType} = s
                !E { del: ${deletedType} [ del->post: ${postType} = p ] }
            ]
            t: ${titleType} [ t->post: ${postType} = p ]
        } => { p = p t = t }`)).find(f =>
            f.matches.some(match => match.conditions.some(c => c.type === "existential")));
        try {
            const other = new PostgresStore(otherPool, "public", "named", thresholds);
            const { site, start } = await newSite(logStore);
            // The other process saves before the log exists, and again after.
            const early = new Post(site, "early");
            await other.save([...envelopes(early), ...envelopes(new Title(early, "early"))]);
            expect(await logStore.feedLogController.force(feed, start, "log")).toBe(true);

            const added = new Post(site, "added-elsewhere");
            await other.save([...envelopes(added), ...envelopes(new Title(added, "added-elsewhere"))]);
            await other.save(envelopes(new PostDeleted(early)));

            const page = await drain(logStore, feed, start, "");
            expect(page.bookmark).toMatch(/^L1:/);
            expect(sorted(page.delivered)).toEqual(sorted(await fullRead(fallbackStore, feed, start)));
            expect(page.delivered.size).toBe(1);
            expect([...page.delivered][0].startsWith(dehydrateReference(added).hash)).toBe(true);
        }
        finally {
            await otherPool.end();
        }
    });

    it("checks out one pooled connection for a save that lands in a log", async () => {
        const countingPool = new Pool({ connectionString, max: 5 });
        const connect = countingPool.connect.bind(countingPool);
        let checkouts = 0;
        countingPool.connect = (...args) => { checkouts++; return connect(...args); };
        try {
            const store = new PostgresStore(countingPool, "public", "named", thresholds);
            const { site, start } = await newSite(store);
            expect(await store.feedLogController.force(excludingFeed, start, "log")).toBe(true);
            const before = store.feedLogController.stats();

            checkouts = 0;
            const post = new Post(site, "one connection");
            await store.save([...envelopes(post), ...envelopes(new Title(post, "one connection"))]);
            expect(checkouts).toBe(1);
            expect(store.feedLogController.stats().appendedTuples - before.appendedTuples).toBe(1);

            checkouts = 0;
            await store.save(envelopes(new PostDeleted(post)));
            expect(checkouts).toBe(1);
            expect(store.feedLogController.stats().removedTuples - before.removedTuples).toBe(1);
        }
        finally {
            await countingPool.end();
        }
    });

    // The append in one transaction (jinaga-spec's FeedLog.lean). These call
    // the log's own append, removal and eviction, the mechanisms the proof
    // is about, on instances of their own.

    async function instanceRow(feed, start) {
        const { rows } = await pool.query(
            `SELECT instance_id, generation, state, next_position, watermark FROM public.feed_log_instance
             WHERE specification = $1 AND givens->0->>'hash' = $2`,
            [describe_(feed), start[0].hash]);
        return rows[0];
    }

    async function positionsOf(instanceId) {
        const { rows } = await pool.query(
            `SELECT position, hashes FROM public.feed_log_tuple
             WHERE instance_id = $1 AND position IS NOT NULL ORDER BY position`,
            [instanceId]);
        return rows.map(r => ({ position: Number(r.position), key: r.hashes.join(",") }));
    }

    function synthetic(i) {
        return { hashes: [`p${i}`, `t${i}`], factBookmark: [2 * i + 1, 2 * i] };
    }

    it("keeps positions dense, 1 to W, through concurrent appends that share tuples", async () => {
        const { start } = await newSite(logStore);
        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
        const { instance_id: instanceId } = await instanceRow(excludingFeed, start);
        const log = logStore.feedLogController;

        // Twelve appends of eight tuples each, drawn from thirty, so most
        // tuples are appended more than once, by appends that overlap.
        const batches = [...Array(12).keys()].map(() => {
            const picked = new Set();
            while (picked.size < 8) {
                picked.add(Math.floor(random() * 30));
            }
            return [...picked].map(synthetic);
        });
        const union = new Set(batches.flat().map(t => t.hashes.join(",")));
        await Promise.all(batches.map(tuples =>
            log.append([{ instanceId, tuples }], log.host.connectionFactory)));

        const { watermark } = await instanceRow(excludingFeed, start);
        const rows = await positionsOf(instanceId);
        expect(rows.map(r => r.position)).toEqual([...Array(Number(watermark)).keys()].map(i => i + 1));
        expect(sorted(new Set(rows.map(r => r.key)))).toEqual(sorted(union));
        expect(rows.length).toBe(union.size);
    });

    it("leaves no gap when an append rolls back", async () => {
        const { start } = await newSite(logStore);
        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
        const { instance_id: instanceId } = await instanceRow(excludingFeed, start);
        const log = logStore.feedLogController;
        const append = tuples => log.append([{ instanceId, tuples }], log.host.connectionFactory);

        await append([synthetic(1)]);
        // A tuple with no hashes violates NOT NULL, so its append fails after
        // positions were taken for both of its tuples.
        await expect(append([synthetic(2), { hashes: null, factBookmark: [0] }])).rejects.toThrow();
        await append([synthetic(3)]);

        const rows = await positionsOf(instanceId);
        expect(rows).toEqual([
            { position: 1, key: synthetic(1).hashes.join(",") },
            { position: 2, key: synthetic(3).hashes.join(",") }
        ]);
        expect(Number((await instanceRow(excludingFeed, start)).watermark)).toBe(2);
    });

    it("does not append behind rows a stranded reservation left above the watermark", async () => {
        // A writer of #158's three transactions reserved positions 1 to 101,
        // inserted 100 tuples at 2 to 101 (position 1 a duplicate, so
        // empty), committed, and crashed before it resolved: W is still 0.
        const { site, start } = await newSite(logStore);
        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
        const { instance_id: instanceId, generation } = await instanceRow(excludingFeed, start);
        for (let i = 0; i < 100; i++) {
            const post = new Post(site, `stranded-${i}`);
            // The store with no log: these saves append nothing.
            await fallbackStore.save([...envelopes(post), ...envelopes(new Title(post, `stranded-${i}`))]);
        }
        const strandedTuples = [...await fullRead(fallbackStore, excludingFeed, start)];
        expect(strandedTuples.length).toBe(100);
        await pool.query(
            `INSERT INTO public.feed_log_tuple (instance_id, generation, position, hashes, fact_bookmark)
             SELECT $1, $2, 1 + ordinality, string_to_array(key, ','), ARRAY[0]
             FROM unnest($3::text[]) WITH ORDINALITY AS u(key, ordinality)`,
            [instanceId, generation, strandedTuples]);
        await pool.query(
            `INSERT INTO public.feed_log_reservation (instance_id, generation, first_position, last_position, status)
             VALUES ($1, $2, 1, 101, 'committed')`,
            [instanceId, generation]);
        await pool.query(`UPDATE public.feed_log_instance SET next_position = 102 WHERE instance_id = $1`, [instanceId]);

        // Saves that land in the instance, by the append in one transaction.
        const save = async label => {
            const post = new Post(site, label);
            await logStore.save([...envelopes(post), ...envelopes(new Title(post, label))]);
        };
        for (let i = 0; i < 51; i++) {
            await save(`merged-${i}`);
        }
        const first = await drain(logStore, excludingFeed, start, "");
        for (let i = 0; i < 60; i++) {
            await save(`later-${i}`);
        }
        const rest = await drain(logStore, excludingFeed, start, first.bookmark);
        const delivered = new Set([...first.delivered, ...rest.delivered]);

        const expected = await fullRead(fallbackStore, excludingFeed, start);
        expect(expected.size).toBe(211);
        expect(sorted(delivered)).toEqual(sorted(expected));
    });

    it("evicts and removes overlapping tuples concurrently without a deadlock", async () => {
        // An eviction that deletes a log's tuples in heap order, and a
        // removal that marks them in (instance_id, hashes) order, meet on
        // the same tuples. A third connection holds the eviction's first
        // tuple until both are queued, so they meet in that pattern every
        // time. Index scans are off for the evicting store, so its delete
        // scans in heap order whatever the size of the table.
        const errors = [];
        Trace.configure({
            info() { }, warn() { }, debug() { }, metric() { }, counter() { },
            error(e) { errors.push(e && e.message ? e.message : String(e)); },
            dependency(name, data, operation) { return operation(); }
        });
        const heapPool = new Pool({
            connectionString, max: 3,
            options: "-c enable_indexscan=off -c enable_bitmapscan=off -c enable_indexonlyscan=off"
        });
        const blocker = new Client({ connectionString });
        await blocker.connect();
        // Explicit synchronization: wait until this many sessions wait for a lock.
        const waiters = async n => {
            for (let polls = 0; polls < 100000; polls++) {
                // Not on the blocker: inside its transaction, pg_stat_activity
                // would answer from one snapshot.
                const { rows } = await pool.query(
                    `SELECT count(*) AS n FROM pg_stat_activity
                     WHERE datname = current_database() AND wait_event_type = 'Lock'`);
                if (Number(rows[0].n) >= n) {
                    return;
                }
            }
            throw new Error(`Fewer than ${n} sessions ever waited for a lock.`);
        };
        let deadlocks = 0;
        const states = [];
        try {
            const evictStore = new PostgresStore(heapPool, "public", "named", thresholds);
            for (let rep = 0; rep < 3; rep++) {
                const { site, start } = await newSite(logStore);
                const post = new Post(site, `contended-${rep}`);
                await logStore.save(envelopes(post));
                expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
                const { instance_id: instanceId } = await instanceRow(excludingFeed, start);
                // Titles until the first tuple in the heap is not the first
                // by hashes, so the removal holds a tuple the eviction needs.
                // Saved in descending order of hash, so that the second
                // usually does it.
                const titles = [...Array(30).keys()]
                    .map(i => new Title(post, `contended-${rep}-${i}`))
                    .sort((a, b) => dehydrateReference(b).hash < dehydrateReference(a).hash ? -1 : 1);
                let heapFirst = null;
                for (let i = 0; heapFirst === null; i++) {
                    expect(i).toBeLessThan(titles.length);
                    await logStore.save(envelopes(titles[i]));
                    const { rows } = await pool.query(
                        `SELECT (SELECT ctid FROM public.feed_log_tuple WHERE instance_id = $1 ORDER BY ctid LIMIT 1)::text AS heap,
                                (SELECT ctid FROM public.feed_log_tuple WHERE instance_id = $1 ORDER BY hashes LIMIT 1)::text AS low`,
                        [instanceId]);
                    if (rows[0].heap !== rows[0].low) {
                        heapFirst = rows[0].heap;
                    }
                }

                errors.splice(0);
                await blocker.query("BEGIN");
                await blocker.query(
                    `SELECT 1 FROM public.feed_log_tuple WHERE instance_id = $1 AND ctid = $2::tid FOR UPDATE`,
                    [instanceId, heapFirst]);
                const evicting = evictStore.feedLogController.force(excludingFeed, start, "fallback")
                    .then(() => null, e => e);
                await waiters(1);
                const removing = logStore.save(envelopes(new PostDeleted(post)));
                await waiters(2);
                await blocker.query("COMMIT");
                const evictError = await evicting;
                await removing;
                await logStore.feedLogController.idle();
                // Postgres aborts one of the two; either reports it.
                const reported = [...errors.splice(0), ...(evictError ? [evictError.message] : [])];
                if (reported.some(m => /deadlock detected/.test(m))) {
                    deadlocks++;
                }
                states.push((await instanceRow(excludingFeed, start)).state);
            }
            expect(deadlocks).toBe(0);
            expect(states).toEqual(["evicted", "evicted", "evicted"]);
        }
        finally {
            Trace.off();
            await blocker.query("ROLLBACK").catch(() => undefined);
            await blocker.end();
            await heapPool.end();
        }
    }, 60000);
});

function describe_(feed) {
    return require('jinaga').describeSpecification(feed, 0);
}

// A commit that changes logs notifies the other processes with the ids of
// the instances it changed, and PostgreSQL refuses a notification payload of
// 8000 bytes or more, failing the transaction that sends it.
describe("feed log notifications naming many instances", () => {
    // Deletions of the post a title is about: each title is the given of an
    // instance, so one deletion lands in the log of every title of its post.
    const fanOut = buildFeeds(parse(`(title: ${titleType}) {
        d: ${deletedType} [ d->post: ${postType} = title->post: ${postType} ]
    } => d`))[0];

    it("appends a fact that lands in more instances than one notification can name", async () => {
        const store = new PostgresStore(pool, "public", "named", thresholds);
        const fallback = new PostgresStore(pool, "public", "named");
        try {
            const { site } = await newSite(store);
            const post = new Post(site, "fan-out");
            await store.save(envelopes(post));
            const titles = [];
            for (let i = 0; i < 2500; i++) {
                titles.push(new Title(post, `t-${i}`));
            }
            await store.save(titles.flatMap(t => envelopes(t).slice(-1)));
            const starts = titles.map(t => [dehydrateReference(t)]);
            // More than 8000 bytes of instance ids, at five or more digits each.
            for (let i = 0; i < starts.length; i += 50) {
                const forced = await Promise.all(starts.slice(i, i + 50).map(start =>
                    store.feedLogController.force(fanOut, start, "log")));
                expect(forced.every(f => f)).toBe(true);
            }

            await store.save(envelopes(new PostDeleted(post)).slice(-1));

            for (const start of [starts[0], starts[starts.length - 1]]) {
                const expected = await fullRead(fallback, fanOut, start);
                expect(expected.size).toBe(1);
                expect((await store.feed(fanOut, start, "")).bookmark).toMatch(/^L/);
                expect(sorted(await fullRead(store, fanOut, start))).toEqual(sorted(expected));
            }
        }
        finally {
            // Leave no live instance for other tests' saves to visit. The
            // next test checks that this eviction succeeds.
            await store.feedLogController.evictAll().catch(() => undefined);
            await store.close();
        }
    }, 120000);

    it("evicts more logs at once than one notification can name", async () => {
        // The reader's process, with a warm watermark cache, and the
        // evicting process's store.
        const readerPool = new Pool({ connectionString, max: 5 });
        const reader = new PostgresStore(readerPool, "public", "named", thresholds);
        const store = new PostgresStore(pool, "public", "named", thresholds);
        const fallback = new PostgresStore(pool, "public", "named");
        const admin = await pool.connect();
        try {
            const { site, start } = await newSite(store);
            const post = new Post(site, "evicted");
            await store.save([...envelopes(post), ...envelopes(new Title(post, "evicted"))]);
            expect(await reader.feedLogController.force(excludingFeed, start, "log")).toBe(true);
            await listening(reader.feedLogController);
            const { bookmark } = await drain(reader, excludingFeed, start, "");
            await reader.feed(excludingFeed, start, bookmark);
            expect(reader.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);
            // Live instances of a shape no process reads, enough that their
            // ids together pass 8000 bytes.
            await admin.query(
                `INSERT INTO public.feed_log_instance` +
                ` (instance_key, shape_key, specification, givens, labels, fact_types, generation, state, next_position, watermark)` +
                ` SELECT 'filler-' || $1 || '-' || n, 'filler', 'filler', '[]', '[]', '{}', 1, 'ready', 1, 0` +
                ` FROM generate_series(1, 3000) AS n`,
                [suffix]);

            await store.feedLogController.evictAll();

            const { rows } = await admin.query(
                `SELECT count(*)::integer AS n FROM public.feed_log_instance WHERE state <> 'evicted'`);
            expect(rows[0].n).toBe(0);
            // The log is gone, and no append will ever notify for it again.
            // The reader's cache must have let go of it on the eviction's
            // notification, so that the next tuple is read from the fallback.
            const late = new Post(site, "late");
            await store.save([...envelopes(late), ...envelopes(new Title(late, "late"))]);
            const lateHash = dehydrateReference(late).hash;
            await readUntil(reader, excludingFeed, start, bookmark, t => t.facts.some(f => f.hash === lateHash));
            expect(sorted(await fullRead(reader, excludingFeed, start)))
                .toEqual(sorted(await fullRead(fallback, excludingFeed, start)));
        }
        finally {
            admin.release();
            await store.close();
            await reader.close();
            await readerPool.end();
        }
    });
});

describe("feed log configuration", () => {
    it("exposes the controls only when the log is enabled", async () => {
        const { JinagaServer } = require('./jinaga-server');
        const enabled = JinagaServer.create({ pgStore: connectionString, feedLog: { enabled: true, horizonMs: 1000 } });
        const disabled = JinagaServer.create({ pgStore: connectionString });
        try {
            expect(enabled.feedLog.trigger()).toEqual({ ...defaultTrigger, horizonMs: 1000 });
            expect(enabled.feedLog.setTrigger({ initCostMs: 50 })).toEqual({ ...defaultTrigger, horizonMs: 1000, initCostMs: 50 });
            expect(disabled.feedLog).toBeUndefined();
        }
        finally {
            await enabled.close();
            await disabled.close();
        }
    });
});

// A worker polls a queue for work: every few minutes it reads the queue's
// feeds from its bookmarks, and nearly always finds nothing, because writes
// are rare and every item is eventually completed. The queue is the posts of
// a site that no deletion excludes; its history of completed items grows
// while it stays empty. Each poll on the fallback checks out database
// connections and, for the feed of completions, walks the whole history.
describe("feed log for workers polling a queue", () => {
    const http = require('http');
    const express = require('express');
    const { JinagaServer } = require('./jinaga-server');
    const queueSpecification = parse(`(site: ${siteType}) {
        post: ${postType} [
            post->site: ${siteType} = site
            !E { d: ${deletedType} [ d->post: ${postType} = post ] }
        ]
    } => post`);
    const queueFeeds = buildFeeds(queueSpecification);
    const openFeed = queueFeeds.find(feed =>
        feed.matches.some(match => match.conditions.some(c => c.type === "existential")));
    const completionsFeed = queueFeeds.find(feed => feed !== openFeed);

    // A queue whose `size` items are all completed, saved through `store`.
    async function completedQueue(store, size) {
        const { site, start } = await newSite(store);
        for (let i = 0; i < size; i += 250) {
            const batch = [];
            for (let j = i; j < Math.min(size, i + 250); j++) {
                const item = new Post(site, `item-${j}`);
                batch.push(...envelopes(item), ...envelopes(new PostDeleted(item)));
            }
            await store.save(batch);
        }
        return { site, start };
    }

    function request(port, method, path, body, headers) {
        return new Promise((resolve, reject) => {
            const req = http.request(`http://127.0.0.1:${port}${path}`, { method, headers }, res => {
                let text = "";
                res.on("data", c => text += c);
                res.on("end", () => res.statusCode < 300 ? resolve(text) : reject(new Error(`${res.statusCode} ${text}`)));
            });
            req.on("error", reject);
            req.end(body);
        });
    }

    it("logs a queue that one worker polls, where it finds nothing, under the default trigger", async () => {
        const server = JinagaServer.create({ pgStore: connectionString, feedLog: { enabled: true } });
        const app = express();
        app.use(express.json());
        app.use(express.text());
        app.use("/jinaga", server.handler);
        const listener = http.createServer(app);
        await new Promise(resolve => listener.listen(0, "127.0.0.1", resolve));
        const port = listener.address().port;
        try {
            const store = new PostgresStore(pool, "public", "named");
            const { start } = await completedQueue(store, 3000);
            const declaration = `let site: ${siteType} = #${start[0].hash}\n`;
            const { feeds: hashes } = JSON.parse(await request(port, "POST", "/jinaga/feeds",
                `${declaration}\n${describe_(queueSpecification)}`, { "Content-Type": "text/plain" }));
            expect(hashes.length).toBe(2);

            // One worker. Its first poll catches up on the history; each
            // later one finds nothing. 40 polls of each feed: fewer than the
            // 100 reads in 10 s the read-rate window needed, however fast
            // they come, so that window never logs this queue.
            const bookmarks = hashes.map(() => "");
            let empty = 0;
            for (let poll = 0; poll < 40; poll++) {
                for (let f = 0; f < hashes.length; f++) {
                    while (true) {
                        const page = JSON.parse(await request(port, "GET",
                            `/jinaga/feeds/${hashes[f]}?b=${encodeURIComponent(bookmarks[f])}`, undefined, { Accept: "application/json" }));
                        bookmarks[f] = page.bookmark;
                        if (page.references.length === 0) break;
                    }
                    if (poll > 0) empty++;
                }
            }
            expect(empty).toBe(78);
            await server.feedLog.idle();
            const stats = server.feedLog.stats();
            // The feed of completions joins every item of the history to
            // find none past the bookmark; its empty reads soon repay its
            // log's init, and the trigger logs it from what they cost.
            expect(stats.readyInstances).toBeGreaterThanOrEqual(1);
            const logged = stats.instances.filter(i => i.status === "ready");
            for (const instance of logged) {
                expect(instance.net).toBeGreaterThan(stats.trigger.initCostMs);
            }
        }
        finally {
            await new Promise(resolve => listener.close(resolve));
            await server.feedLog.idle();
            await server.close();
        }
    }, 120000);

    it("answers a caught-up worker's empty read with no database connection", async () => {
        const countingPool = new Pool({ connectionString, max: 5 });
        const connect = countingPool.connect.bind(countingPool);
        let checkouts = 0;
        countingPool.connect = (...args) => { checkouts++; return connect(...args); };
        const store = new PostgresStore(countingPool, "public", "named", thresholds);
        try {
            const { start } = await completedQueue(store, 20);
            const bookmarks = [];
            for (const feed of queueFeeds) {
                expect(await store.feedLogController.force(feed, start, "log")).toBe(true);
            }
            await listening(store.feedLogController);
            for (const feed of queueFeeds) {
                bookmarks.push((await drain(store, feed, start, "")).bookmark);
            }
            expect(bookmarks.every(b => /^L/.test(b))).toBe(true);

            checkouts = 0;
            for (let poll = 0; poll < 10; poll++) {
                for (let f = 0; f < queueFeeds.length; f++) {
                    const page = await store.feed(queueFeeds[f], start, bookmarks[f]);
                    expect(page.tuples.length).toBe(0);
                    expect(page.bookmark).toBe(bookmarks[f]);
                }
            }
            expect(checkouts).toBe(0);
        }
        finally {
            await store.close();
            await countingPool.end();
        }
    });

    it("never skips a tuple that another process appends behind a cached watermark", async () => {
        // Two stores on two pools: the reader's process, with a warm cache,
        // and a writer's, whose save appends to the same log and notifies.
        const writerPool = new Pool({ connectionString, max: 5 });
        const reader = new PostgresStore(pool, "public", "named", thresholds);
        const writer = new PostgresStore(writerPool, "public", "named", thresholds);
        try {
            const { site, start } = await completedQueue(reader, 20);
            expect(await reader.feedLogController.force(openFeed, start, "log")).toBe(true);
            await listening(reader.feedLogController);
            let { bookmark } = await drain(reader, openFeed, start, "");
            await reader.feed(openFeed, start, bookmark);
            expect(reader.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);

            for (let i = 0; i < 5; i++) {
                const item = new Post(site, `late-${i}`);
                await writer.save(envelopes(item));
                const hash = dehydrateReference(item).hash;
                // Until the writer's notification arrives, the reader's cache
                // may answer empty; such an answer must leave the bookmark
                // where it was, so the next read still finds the item.
                let found = false;
                for (let attempt = 0; attempt < 200 && !found; attempt++) {
                    const page = await reader.feed(openFeed, start, bookmark);
                    if (page.tuples.length === 0) {
                        expect(page.bookmark).toBe(bookmark);
                        await new Promise(resolve => setTimeout(resolve, 10));
                    }
                    else {
                        expect(page.tuples.map(t => t.facts[0].hash)).toEqual([hash]);
                        bookmark = page.bookmark;
                        found = true;
                    }
                }
                expect(found).toBe(true);
                // Completed: the item leaves the queue, and no read returns it.
                await writer.save(envelopes(new PostDeleted(item)));
            }
            const rest = await drain(reader, openFeed, start, bookmark);
            expect(rest.delivered.size).toBe(0);
            expect(sorted((await drain(reader, openFeed, start, "")).delivered))
                .toEqual(sorted(await fullRead(fallbackStoreFor(pool), openFeed, start)));
        }
        finally {
            await reader.close();
            await writer.close();
            await writerPool.end();
        }
    });

    // A TCP proxy to the database that can black-hole the connection that
    // sent LISTEN: no byte passes in either direction and neither end sees it
    // close, as when a NAT or a load balancer drops an idle connection.
    async function blackHoleProxy() {
        const net = require('net');
        const target = new URL(connectionString);
        const connections = new Set();
        const server = net.createServer(client => {
            const upstream = net.connect(Number(target.port || 5432), target.hostname);
            const connection = { client, upstream, listens: false, frozen: false };
            connections.add(connection);
            client.on("data", d => {
                if (d.includes("LISTEN ")) connection.listens = true;
                if (!connection.frozen) upstream.write(d);
            });
            upstream.on("data", d => { if (!connection.frozen) client.write(d); });
            const close = () => { client.destroy(); upstream.destroy(); connections.delete(connection); };
            client.on("error", close); upstream.on("error", close);
            client.on("close", close); upstream.on("close", close);
        });
        await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
        const proxied = new URL(connectionString);
        proxied.hostname = "127.0.0.1";
        proxied.port = String(server.address().port);
        return {
            connectionString: proxied.toString(),
            killListeners() {
                const listeners = [...connections].filter(c => c.listens);
                listeners.forEach(c => { c.client.destroy(); c.upstream.destroy(); });
                return listeners.length;
            },
            freezeListeners() {
                const listeners = [...connections].filter(c => c.listens);
                listeners.forEach(c => c.frozen = true);
                return listeners.length;
            },
            async close() {
                for (const c of connections) { c.client.destroy(); c.upstream.destroy(); }
                await new Promise(resolve => server.close(resolve));
            }
        };
    }

    it("stops answering from the watermark cache when its listener goes silent without closing", async () => {
        const proxy = await blackHoleProxy();
        const readerPool = new Pool({ connectionString: proxy.connectionString, max: 5 });
        const writerPool = new Pool({ connectionString, max: 5 });
        const reader = new PostgresStore(readerPool, "public", "named", thresholds);
        const writer = new PostgresStore(writerPool, "public", "named", thresholds);
        try {
            reader.feedLogController.setWatermarkCache(true, { heartbeatMs: 50, maxSilenceMs: 200 });
            const { site, start } = await completedQueue(writer, 5);
            expect(await reader.feedLogController.force(openFeed, start, "log")).toBe(true);
            await listening(reader.feedLogController);
            const { bookmark } = await drain(reader, openFeed, start, "");
            await reader.feed(openFeed, start, bookmark);
            expect(reader.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);

            // The listener's connection stays open but carries nothing more:
            // the writer's notification never arrives.
            expect(proxy.freezeListeners()).toBe(1);
            const item = new Post(site, "unheard");
            await writer.save(envelopes(item));
            const hash = dehydrateReference(item).hash;
            await readUntil(reader, openFeed, start, bookmark, t => t.facts[0].hash === hash);
        }
        finally {
            await reader.close();
            await writer.close();
            await readerPool.end();
            await writerPool.end();
            await proxy.close();
        }
    });

    it("serves this process's own save to the read after it, with no notification", async () => {
        // An observer of this process wakes a reader as soon as the save
        // returns, and may not read again. The save's append must have
        // released the cached watermark by then, without waiting for its
        // notification to come back on the listener, which here never does.
        const proxy = await blackHoleProxy();
        const storePool = new Pool({ connectionString: proxy.connectionString, max: 5 });
        const store = new PostgresStore(storePool, "public", "named", thresholds);
        try {
            const { site, start } = await completedQueue(store, 5);
            expect(await store.feedLogController.force(openFeed, start, "log")).toBe(true);
            await listening(store.feedLogController);
            const { bookmark } = await drain(store, openFeed, start, "");
            await store.feed(openFeed, start, bookmark);
            expect(store.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);

            expect(proxy.freezeListeners()).toBe(1);
            const item = new Post(site, "own");
            await store.save(envelopes(item));
            const page = await store.feed(openFeed, start, bookmark);
            expect(page.tuples.map(t => t.facts[0].hash)).toEqual([dehydrateReference(item).hash]);
        }
        finally {
            await store.close();
            await storePool.end();
            await proxy.close();
        }
    });

    it("reads from the database while its listener is down, and caches again once it listens", async () => {
        const proxy = await blackHoleProxy();
        const readerPool = new Pool({ connectionString: proxy.connectionString, max: 5 });
        const writerPool = new Pool({ connectionString, max: 5 });
        const reader = new PostgresStore(readerPool, "public", "named", thresholds);
        const writer = new PostgresStore(writerPool, "public", "named", thresholds);
        const isLive = () => reader.feedLogController.stats().watermarkCache.live;
        try {
            const { site, start } = await completedQueue(writer, 5);
            expect(await reader.feedLogController.force(openFeed, start, "log")).toBe(true);
            await listening(reader.feedLogController);
            let { bookmark } = await drain(reader, openFeed, start, "");
            await reader.feed(openFeed, start, bookmark);
            expect(reader.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);

            expect(proxy.killListeners()).toBe(1);
            // The client reports the closed socket in its own time; no event
            // of the store's announces it.
            for (let i = 0; i < 200 && isLive(); i++) {
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            expect(isLive()).toBe(false);
            // Notifications sent now reach nobody, so the cache must not
            // answer: the first read after the save finds the item.
            const unheard = new Post(site, "while-down");
            await writer.save(envelopes(unheard));
            const page = await reader.feed(openFeed, start, bookmark);
            expect(page.tuples.map(t => t.facts[0].hash)).toEqual([dehydrateReference(unheard).hash]);
            bookmark = page.bookmark;

            // It reconnects, listens, and serves from the cache again, and a
            // later save still reaches the reader.
            await listening(reader.feedLogController);
            expect(isLive()).toBe(true);
            await reader.feed(openFeed, start, bookmark);
            expect(reader.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);
            const heard = new Post(site, "after-reconnect");
            await writer.save(envelopes(heard));
            const hash = dehydrateReference(heard).hash;
            await readUntil(reader, openFeed, start, bookmark, t => t.facts[0].hash === hash);
        }
        finally {
            await reader.close();
            await writer.close();
            await readerPool.end();
            await writerPool.end();
            await proxy.close();
        }
    });

    it("never skips a tuple after another process evicts a log behind a cached watermark", async () => {
        const writerPool = new Pool({ connectionString, max: 5 });
        const reader = new PostgresStore(pool, "public", "named", thresholds);
        const writer = new PostgresStore(writerPool, "public", "named", thresholds);
        try {
            const { site, start } = await completedQueue(writer, 5);
            expect(await reader.feedLogController.force(openFeed, start, "log")).toBe(true);
            await listening(reader.feedLogController);
            const { bookmark } = await drain(reader, openFeed, start, "");
            await reader.feed(openFeed, start, bookmark);
            expect(reader.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);

            // The writer's process evicts this one instance. No append will
            // notify for it again, so only the eviction's notification can
            // release the reader's entry.
            await writer.feedLogController.force(openFeed, start, "fallback");
            const item = new Post(site, "after-evict");
            await writer.save(envelopes(item));
            const hash = dehydrateReference(item).hash;
            await readUntil(reader, openFeed, start, bookmark, t => t.facts[0].hash === hash);
        }
        finally {
            await reader.close();
            await writer.close();
            await writerPool.end();
        }
    });

    function fallbackStoreFor(p) {
        return new PostgresStore(p, "public", "named");
    }
});
