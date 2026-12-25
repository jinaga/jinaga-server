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
// The backends of this file's pools. Other files run beside this one and
// wait for locks of their own, so a test that waits for lock waiters counts
// only these.
const filePids = new Set();
function trackPids(p) {
    p.on('connect', client => filePids.add(client.processID));
    return p;
}
trackPids(pool);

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

    it("appends a save that commits after the backfill's snapshot is taken", async () => {
        // The set of logged shapes is this process's memory. A save that
        // commits after the backfill's snapshot is not in the backfill, so
        // its own append must find the shape counted and the instance row.
        // The pool pauses the backfill just after its snapshot is taken, and
        // the save commits in the pause.
        const gatedPool = new Pool({ connectionString, max: 5 });
        const connect = gatedPool.connect.bind(gatedPool);
        let armed = false;
        let snapshotTaken;
        let release;
        const taken = new Promise(resolve => snapshotTaken = resolve);
        const gate = new Promise(resolve => release = resolve);
        gatedPool.connect = async (...args) => {
            const client = await connect(...args);
            if (!client.gated) {
                client.gated = true;
                const query = client.query.bind(client);
                let afterBegin = false;
                client.query = async (...q) => {
                    const text = typeof q[0] === "string" ? q[0] : q[0].text;
                    if (armed && text.startsWith("BEGIN ISOLATION LEVEL REPEATABLE READ")) {
                        afterBegin = true;
                        return query(...q);
                    }
                    if (afterBegin) {
                        // The first statement takes the snapshot.
                        afterBegin = false;
                        armed = false;
                        const result = await query(...q);
                        snapshotTaken();
                        await gate;
                        return result;
                    }
                    return query(...q);
                };
            }
            return client;
        };
        const store = new PostgresStore(gatedPool, "public", "named", thresholds);
        try {
            const { site, start } = await newSite(store);
            const before = new Post(site, "before");
            await store.save([...envelopes(before), ...envelopes(new Title(before, "before"))]);

            armed = true;
            const initialized = store.feedLogController.force(excludingFeed, start, "log");
            await taken;
            const during = new Post(site, "during");
            await store.save([...envelopes(during), ...envelopes(new Title(during, "during"))]);
            release();
            expect(await initialized).toBe(true);

            const expected = await fullRead(fallbackStore, excludingFeed, start);
            expect(expected.size).toBe(2);
            const page = await drain(store, excludingFeed, start, "");
            expect(page.bookmark).toMatch(/^L/);
            expect(sorted(page.delivered)).toEqual(sorted(expected));
        }
        finally {
            release();
            await store.feedLogController.idle();
            await store.close();
            await gatedPool.end();
        }
    });

    it("keeps appending to a log that an earlier run of the server left ready", async () => {
        const earlier = new PostgresStore(pool, "public", "named", thresholds);
        const { site, start } = await newSite(earlier);
        const first = new Post(site, "first");
        await earlier.save([...envelopes(first), ...envelopes(new Title(first, "first"))]);
        expect(await earlier.feedLogController.force(excludingFeed, start, "log")).toBe(true);
        await earlier.close();

        // A later run: a store with no memory of the log, on the same database.
        const later = new PostgresStore(pool, "public", "named", thresholds);
        try {
            const added = new Post(site, "added-later");
            await later.save([...envelopes(added), ...envelopes(new Title(added, "added-later"))]);
            expect(await later.feedLogController.force(excludingFeed, start, "log")).toBe(true);
            const page = await drain(later, excludingFeed, start, "");
            expect(page.bookmark).toMatch(/^L/);
            const expected = await fullRead(fallbackStore, excludingFeed, start);
            expect(expected.size).toBe(2);
            expect(sorted(page.delivered)).toEqual(sorted(expected));
        }
        finally {
            await later.close();
        }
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
        // The logs earlier tests left ready are this store's too: it
        // recovers them, and the sweep counts them. Evict them, so that the
        // counts below are this test's instance alone.
        await controller.evictAll();
        controller.setDefaultMode("auto");
        // A fallback read saves what it cost (a log read is priced at
        // nothing), and an init costs 2.5 times what the probe's count of the
        // feed took: the trigger probes the instance on its first read, and
        // logs it once the reads' observed cost passes that estimate.
        controller.setTrigger({ logReadMs: 0, initCostMs: 0, initTupleMs: 0, initScanRatio: 2.5, hitCostMs: 1, shapeCostMs: 0 });
        const { site, start } = await newSite(logStore);
        const post = new Post(site, "demand");
        await logStore.save([...envelopes(post), ...envelopes(new Title(post, "demand"))]);

        let reads = 0;
        while (controller.stats().readyInstances === 0 && reads < 20) {
            expect((await logStore.feed(excludingFeed, start, "")).bookmark).not.toMatch(/^L/);
            reads++;
            await controller.idle();
        }
        expect(reads).toBeGreaterThanOrEqual(2);
        expect(reads).toBeLessThan(20);
        expect(controller.stats().probes).toBeGreaterThanOrEqual(1);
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

    it("writes only the logged instances a save's inverses name, and runs no inverse for a type no logged shape pins", async () => {
        const sites = [];
        for (let i = 0; i < 4; i++) {
            const { site, start } = await newSite(logStore);
            expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
            sites.push({ site, start });
        }
        const write = () => logStore.feedLogController.stats().write;
        const watermarks = async () => Promise.all(sites.map(async s => Number((await instanceRow(excludingFeed, s.start)).watermark)));

        // A post with its title lands in one of the four logs, and only
        // that one is written.
        const before = write();
        const post = new Post(sites[0].site, "lands");
        await logStore.save([...envelopes(post), ...envelopes(new Title(post, "lands"))]);
        const after = write();
        expect(after.savesWithLogged - before.savesWithLogged).toBe(1);
        expect(await watermarks()).toEqual([1, 0, 0, 0]);
        expect(sorted(await fullRead(logStore, excludingFeed, sites[0].start)))
            .toEqual(sorted(await fullRead(fallbackStore, excludingFeed, sites[0].start)));
        expect((await fullRead(logStore, excludingFeed, sites[0].start)).size).toBe(1);

        // A site is a given of the shape, never pinned by an inverse: its save
        // runs no inverse.
        await newSite(logStore);
        const afterSite = write();
        expect(afterSite.savesSkipped - after.savesSkipped).toBe(1);
        expect(afterSite.savesWithLogged - after.savesWithLogged).toBe(0);
    });

    it("agrees with the fallback when a save's predecessors commit in another transaction while it waits for the save lock", async () => {
        // jinaga-server#385 resolves a reference to a stored predecessor
        // inside the insert statement, so that a predecessor another save
        // commits while this one waits for the save lock still gets its edge
        // and ancestors. The log's inverses read those edges after the commit,
        // on the same connection; this checks they see them, for an add and
        // for a removal, by holding the save lock while both saves queue.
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
            // in queue order, so the predecessors commit first. Only this
            // file's backends count: other files' saves queue on the same
            // lock, and counting them could let the successors queue first.
            const waiting = async n => {
                for (let i = 0; i < 500; i++) {
                    const { rows } = await pool.query("SELECT count(*)::integer AS n FROM pg_locks" +
                        " WHERE locktype = 'advisory' AND NOT granted AND classid::bigint = 1263186513" +
                        " AND pid = ANY($1::int[])", [[...filePids]]);
                    if (rows[0].n >= n) return;
                    await new Promise(resolve => setTimeout(resolve, 10));
                }
                throw new Error(`${n} saves never queued on the save lock.`);
            };
            const predecessors = logStore.save([...envelopes(kept), ...envelopes(excluded)]);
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

    it("checks out one pooled connection for a save that lands in a log", async () => {
        const countingPool = new Pool({ connectionString, max: 5 });
        const connect = countingPool.connect.bind(countingPool);
        let checkouts = 0;
        countingPool.connect = (...args) => { checkouts++; return connect(...args); };
        try {
            const store = new PostgresStore(countingPool, "public", "named", thresholds);
            // The mark's advance is background work on a connection of its
            // own, not the save's, and its timer may fire during either save;
            // it is held off so the count is the save's alone.
            store.feedLogController.markIntervalMs = Infinity;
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
            `SELECT instance_id, generation, state, watermark FROM public.feed_log_instance
             WHERE specification = $1 AND givens->0->>'hash' = $2`,
            [describe_(feed), start[0].hash]);
        return rows[0];
    }

    // The generation a write to the instance names: its current one.
    async function generationOf(instanceId) {
        const { rows } = await pool.query(
            `SELECT generation FROM public.feed_log_instance WHERE instance_id = $1`, [instanceId]);
        return rows[0].generation;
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

    // Explicit synchronization: wait until this many sessions wait for a lock.
    async function lockWaiters(n) {
        for (let polls = 0; polls < 100000; polls++) {
            // On the shared pool, not on a test's blocking client: inside its
            // transaction, pg_stat_activity would answer from one snapshot.
            const { rows } = await pool.query(
                `SELECT count(*) AS n FROM pg_stat_activity
                 WHERE pid = ANY($1::int[]) AND wait_event_type = 'Lock'`, [[...filePids]]);
            if (Number(rows[0].n) >= n) {
                return;
            }
        }
        throw new Error(`Fewer than ${n} sessions ever waited for a lock.`);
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
        await Promise.all(batches.map(async tuples =>
            log.append([{ instanceId, generation: await generationOf(instanceId), tuples }], log.host.connectionFactory)));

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
        const append = async tuples => log.append([{ instanceId, generation: await generationOf(instanceId), tuples }], log.host.connectionFactory);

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

    it("appends a tuple that one batch names twice at one position", async () => {
        const { start } = await newSite(logStore);
        expect(await logStore.feedLogController.force(excludingFeed, start, "log")).toBe(true);
        const { instance_id: instanceId } = await instanceRow(excludingFeed, start);
        const log = logStore.feedLogController;

        await log.append([{ instanceId, generation: await generationOf(instanceId), tuples: [synthetic(1), synthetic(2), synthetic(1)] }], log.host.connectionFactory);

        expect(await positionsOf(instanceId)).toEqual([
            { position: 1, key: synthetic(1).hashes.join(",") },
            { position: 2, key: synthetic(2).hashes.join(",") }
        ]);
        expect(Number((await instanceRow(excludingFeed, start)).watermark)).toBe(2);
    });

    it("writes nothing to a log evicted before an append or a removal takes its lock", async () => {
        // An eviction that commits between a save's lookup of the instance
        // and its append or removal: the writer finds the row evicted once it
        // holds the lock, and leaves the log alone.
        const { site, start } = await newSite(logStore);
        const posts = [0, 1, 2].map(i => new Post(site, `evicted-${i}`));
        for (const post of posts) {
            await logStore.save([...envelopes(post), ...envelopes(new Title(post, post.createdAt))]);
        }
        const log = logStore.feedLogController;
        expect(await log.force(excludingFeed, start, "log")).toBe(true);
        const { instance_id: instanceId } = await instanceRow(excludingFeed, start);
        await log.force(excludingFeed, start, "fallback");
        const evicted = await instanceRow(excludingFeed, start);
        expect(evicted.state).toBe("evicted");

        await log.append([{ instanceId, generation: await generationOf(instanceId), tuples: [synthetic(1)] }], log.host.connectionFactory);
        await log.remove(new Map([[instanceId, { generation: await generationOf(instanceId), tuples: new Map([["k", synthetic(2)]]) }]]), log.host.connectionFactory);

        const { rows } = await pool.query(
            `SELECT count(*) AS n FROM public.feed_log_tuple WHERE instance_id = $1`, [instanceId]);
        expect(Number(rows[0].n)).toBe(0);
        expect(await instanceRow(excludingFeed, start)).toEqual(evicted);

        // Logged again, in a new generation, it serves what the feed query does.
        expect(await log.force(excludingFeed, start, "log")).toBe(true);
        expect(sorted(await fullRead(logStore, excludingFeed, start)))
            .toEqual(sorted(await fullRead(fallbackStore, excludingFeed, start)));
        expect((await fullRead(fallbackStore, excludingFeed, start)).size).toBe(3);
    });

    // A writer's lock is granted when the writer holding it commits, and
    // what the writer then reads has to include what that one committed. A
    // statement that both waited for the lock and wrote would read in a
    // snapshot taken before it waited. Each test stands a blocker in for the
    // first writer: it takes the instance row's lock and appends one tuple as
    // an append does, and commits once the call under test waits for it.
    async function holdAsAppend(blocker, instanceId, tuple) {
        await blocker.query("BEGIN");
        const { rows: [row] } = await blocker.query(
            `SELECT generation, watermark FROM public.feed_log_instance WHERE instance_id = $1 FOR UPDATE`, [instanceId]);
        const position = Number(row.watermark) + 1;
        await blocker.query(
            `INSERT INTO public.feed_log_tuple (instance_id, generation, position, hashes, fact_bookmark)
             VALUES ($1, $2, $3, $4, $5)`,
            [instanceId, row.generation, position, tuple.hashes, tuple.factBookmark]);
        await blocker.query(
            `UPDATE public.feed_log_instance SET watermark = $2 WHERE instance_id = $1`, [instanceId, position]);
        return position;
    }

    it("appends after a writer that held the lock, seeing what it committed", async () => {
        const { start } = await newSite(logStore);
        const log = logStore.feedLogController;
        expect(await log.force(excludingFeed, start, "log")).toBe(true);
        const { instance_id: instanceId } = await instanceRow(excludingFeed, start);
        const blocker = new Client({ connectionString });
        await blocker.connect();
        try {
            const first = await holdAsAppend(blocker, instanceId, synthetic(1));
            const appending = log.append([{ instanceId, generation: await generationOf(instanceId), tuples: [synthetic(1), synthetic(2)] }], log.host.connectionFactory)
                .then(() => null, e => e);
            await lockWaiters(1);
            await blocker.query("COMMIT");
            expect(await appending).toBeNull();

            expect(await positionsOf(instanceId)).toEqual([
                { position: first, key: synthetic(1).hashes.join(",") },
                { position: first + 1, key: synthetic(2).hashes.join(",") }
            ]);
            expect(Number((await instanceRow(excludingFeed, start)).watermark)).toBe(first + 1);
        }
        finally {
            await blocker.query("ROLLBACK").catch(() => undefined);
            await blocker.end();
        }
    });

    it("evicts every tuple of a log, including those of a writer that held the lock", async () => {
        const { start } = await newSite(logStore);
        const log = logStore.feedLogController;
        expect(await log.force(excludingFeed, start, "log")).toBe(true);
        const { instance_id: instanceId } = await instanceRow(excludingFeed, start);
        const blocker = new Client({ connectionString });
        await blocker.connect();
        try {
            await holdAsAppend(blocker, instanceId, synthetic(1));
            const evicting = log.force(excludingFeed, start, "fallback").then(() => null, e => e);
            await lockWaiters(1);
            await blocker.query("COMMIT");
            expect(await evicting).toBeNull();

            expect((await instanceRow(excludingFeed, start)).state).toBe("evicted");
            const { rows } = await pool.query(
                `SELECT count(*) AS n FROM public.feed_log_tuple WHERE instance_id = $1`, [instanceId]);
            expect(Number(rows[0].n)).toBe(0);
            // Logged again, its positions start over at 1.
            expect(await log.force(excludingFeed, start, "log")).toBe(true);
            expect(sorted(await fullRead(logStore, excludingFeed, start)))
                .toEqual(sorted(await fullRead(fallbackStore, excludingFeed, start)));
        }
        finally {
            await blocker.query("ROLLBACK").catch(() => undefined);
            await blocker.end();
        }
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
        const heapPool = trackPids(new Pool({
            connectionString, max: 3,
            options: "-c enable_indexscan=off -c enable_bitmapscan=off -c enable_indexonlyscan=off"
        }));
        const blocker = new Client({ connectionString });
        await blocker.connect();
        let deadlocks = 0;
        const states = [];
        try {
            const evictStore = new PostgresStore(heapPool, "public", "named", thresholds);
            // The second store's startup (the epoch, recovery's reruns) runs
            // before the contention it is here to make.
            await evictStore.ready();
            await evictStore.feedLogController.idle();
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
                await lockWaiters(1);
                const removing = logStore.save(envelopes(new PostDeleted(post)));
                await lockWaiters(2);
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

    it("evicts several logs while an append to them waits, without a deadlock", async () => {
        // An eviction of two instances and an append to both. The append
        // locks them in instance_id order; the evicting store's statements
        // scan the instance table in heap order, where the second instance
        // comes first. A
        // third connection holds the first instance's row until the append
        // waits for it and the eviction waits too, so they meet in that
        // pattern every time: an eviction that locked in heap order would
        // hold the second while waiting for the first, which the append
        // would then hold while waiting for the second.
        const heapPool = trackPids(new Pool({
            connectionString, max: 3,
            options: "-c enable_indexscan=off -c enable_bitmapscan=off -c enable_indexonlyscan=off"
        }));
        const blocker = new Client({ connectionString });
        await blocker.connect();
        try {
            const evictStore = new PostgresStore(heapPool, "public", "named", thresholds);
            // The second store's startup runs before the contention.
            await evictStore.ready();
            await evictStore.feedLogController.idle();
            const log = logStore.feedLogController;
            // Two instances whose rows lie in the heap in the opposite order
            // to their ids. Log six instances, then rewrite their rows (an
            // append moves the watermark) in descending id order until two
            // of them are: a rewritten row lands after the rows written
            // before it on its page, or wherever the table has room.
            const logged = [];
            for (let i = 0; i < 6; i++) {
                const { start } = await newSite(logStore);
                expect(await log.force(excludingFeed, start, "log")).toBe(true);
                logged.push({ start, id: (await instanceRow(excludingFeed, start)).instance_id });
            }
            let pair = null;
            for (let round = 0; pair === null; round++) {
                expect(round).toBeLessThan(20);
                for (const { id } of [...logged].sort((x, y) => y.id - x.id)) {
                    await log.append([{ instanceId: id, generation: await generationOf(id), tuples: [synthetic(100 + round)] }], log.host.connectionFactory);
                }
                const { rows } = await pool.query(
                    `SELECT instance_id FROM public.feed_log_instance WHERE instance_id = ANY($1::integer[]) ORDER BY ctid`,
                    [logged.map(l => l.id)]);
                const heap = rows.map(r => r.instance_id);
                const x = heap.findIndex((id, k) => heap.slice(k + 1).some(later => later < id));
                if (x >= 0) {
                    pair = [heap.slice(x + 1).find(later => later < heap[x]), heap[x]];
                }
            }
            const [a, b] = pair;
            const first = logged.find(l => l.id === a).start;
            const second = logged.find(l => l.id === b).start;

            await blocker.query("BEGIN");
            await blocker.query(`SELECT 1 FROM public.feed_log_instance WHERE instance_id = $1 FOR UPDATE`, [a]);
            const appending = log.append(
                [{ instanceId: a, generation: await generationOf(a), tuples: [synthetic(20)] },
                    { instanceId: b, generation: await generationOf(b), tuples: [synthetic(21)] }],
                log.host.connectionFactory).then(() => null, e => e);
            await lockWaiters(1);
            const evicting = evictStore.feedLogController.evictWhere(
                { instanceIds: [a, b] }, evictStore.feedLogController.host.connectionFactory)
                .then(() => null, e => e);
            await lockWaiters(2);
            await blocker.query("COMMIT");

            const errors = [await appending, await evicting].filter(e => e !== null).map(e => e.message);
            expect(errors).toEqual([]);
            expect((await instanceRow(excludingFeed, first)).state).toBe("evicted");
            expect((await instanceRow(excludingFeed, second)).state).toBe("evicted");
        }
        finally {
            await blocker.query("ROLLBACK").catch(() => undefined);
            await blocker.end();
            await heapPool.end();
        }
    }, 60000);

    // A write to a log locked its instance rows, then sent its insert and
    // its COMMIT as statements of their own, so the backend sat idle in its
    // transaction holding the locks for every round trip to this process.
    // While this process's event loop was busy, every other writer of those
    // logs waited that long.
    //
    // The instrument stands in for a busy event loop: it stops reading the
    // writing client's socket right after each statement is sent, so the
    // client cannot see the answer or send its next statement. While it is
    // stopped, and once the backend has finished the statement, it runs a
    // write of its own to the same log, an append and then a removal, on
    // another connection, and records whether that backend blocks it.

    // When backend `pid` started its last statement, or null if it has run
    // none. As text, so that the microseconds survive the round trip.
    async function queryStart(pid) {
        const { rows: [{ started }] } = await pool.query(
            `SELECT query_start::text AS started FROM pg_stat_activity WHERE pid = $1`, [pid]);
        return started;
    }

    // Wait until backend `pid` has finished the statement it started after
    // `before` (its last statement's start, from `queryStart`) and waits for
    // its client. pg_stat_activity announces no event, so this polls it.
    //
    // Until the backend has read the new statement from its socket,
    // pg_stat_activity still shows it idle after the one before, so the
    // state alone would answer before the statement had run. The backend
    // must also show a later start: `query_start` only moves forward.
    async function waitingForClient(pid, before) {
        for (;;) {
            const { rows: [activity] } = await pool.query(
                `SELECT state, query_start IS DISTINCT FROM $2::timestamptz AS started
                 FROM pg_stat_activity WHERE pid = $1`, [pid, before]);
            if (activity.started && activity.state !== 'active') {
                return activity.state;
            }
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    }

    // Whether `write` finishes, or waits on a lock backend `pid` holds.
    // Polled, as pg_stat_activity announces no event.
    async function settledOrBlockedBy(write, pid) {
        let settled = false;
        const mark = () => { settled = true; };
        write.then(mark, mark);
        for (;;) {
            await new Promise(resolve => setImmediate(resolve));
            if (settled) {
                return "settled";
            }
            const { rows: [{ blocked }] } = await pool.query(
                `SELECT count(*)::int AS blocked FROM pg_stat_activity
                 WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid]);
            if (blocked > 0) {
                return "blocked";
            }
            await new Promise(resolve => setTimeout(resolve, 10));
        }
    }

    // A pool whose clients stop reading after each statement and, while
    // stopped, run `during(pid, statement, before)`, where `before` is when
    // the backend started the statement before this one (`queryStart`).
    function stallingPool(during) {
        return {
            connect: async () => {
                const client = await pool.connect();
                const query = client.query;
                const release = client.release;
                client.query = function (text, ...rest) {
                    const statement = typeof text === 'string' ? text : text && text.text;
                    if (typeof statement !== 'string') {
                        return query.call(client, text, ...rest);
                    }
                    return (async () => {
                        const before = await queryStart(client.processID);
                        const result = query.call(client, text, ...rest);
                        // A failure is the caller's, through the promise
                        // returned below; this only keeps it from being
                        // reported as unhandled while the client is stopped.
                        result.catch(() => { });
                        // The statement has been written to the socket; stop
                        // reading before its answer can be processed.
                        client.connection.stream.pause();
                        try {
                            await during(client.processID, statement, before);
                        }
                        finally {
                            client.connection.stream.resume();
                        }
                        return result;
                    })();
                };
                client.release = function (...args) {
                    delete client.query;
                    delete client.release;
                    return release.call(client, ...args);
                };
                return client;
            }
        };
    }

    describe("holds a log's instance locks only while PostgreSQL works", () => {
        let instanceId;
        let site;
        let start;
        let stops;
        let writes;
        let counter = 0;
        const log = () => logStore.feedLogController;

        beforeEach(async () => {
            ({ site, start } = await newSite(logStore));
            expect(await log().force(excludingFeed, start, "log")).toBe(true);
            ({ instance_id: instanceId } = await instanceRow(excludingFeed, start));
            stops = [];
            writes = [];
        });

        afterEach(async () => {
            await Promise.allSettled(writes);
        });

        // At each stop of the writing client: an append and a removal of
        // tuples of their own, to the same log, on the shared pool.
        async function writeWhileStopped(pid, statement, before) {
            const state = await waitingForClient(pid, before);
            const appended = log().append([{ instanceId, generation: await generationOf(instanceId), tuples: [synthetic(1000 + counter++)] }], log().host.connectionFactory);
            writes.push(appended);
            const append = await settledOrBlockedBy(appended, pid);
            const removed = log().remove(new Map([[instanceId, { generation: await generationOf(instanceId), tuples: new Map([["k", synthetic(1000 + counter++)]]) }]]), log().host.connectionFactory);
            writes.push(removed);
            const removal = await settledOrBlockedBy(removed, pid);
            stops.push({ statement: statement.trim().split(/\s+/).slice(0, 3).join(' '), state, append, removal });
        }

        // A store whose statements stall once it is ready and has rerun
        // what it recovered. Its startup, which fences earlier stores and
        // reads the mark under the save lock, and the reruns of facts above
        // the mark that other stores left, run unstalled: the stops are the
        // statements of the one write each test makes.
        async function stalledStore() {
            let stalling = false;
            const store = new PostgresStore(
                stallingPool((pid, statement, before) => stalling ? writeWhileStopped(pid, statement, before) : Promise.resolve()),
                "public", "named", thresholds);
            await store.ready();
            await store.feedLogController.idle();
            stalling = true;
            return store;
        }

        it("lets other writers of a log proceed while a save's append is not read", async () => {
            const post = new Post(site, "stalled append");
            await (await stalledStore()).save([...envelopes(post), ...envelopes(new Title(post, "stalled append"))]);

            expect(stops.length).toBeGreaterThan(0);
            expect(stops.filter(stop => stop.append !== "settled" || stop.removal !== "settled")).toEqual([]);
            // The save's tuple is in the log, beside the tuples written while
            // it was stopped.
            const owed = await fullRead(fallbackStore, excludingFeed, start);
            expect(owed.size).toBe(1);
            const served = await fullRead(logStore, excludingFeed, start);
            expect([...owed].filter(key => !served.has(key))).toEqual([]);
        });

        it("lets other writers of a log proceed while a save's removal is not read", async () => {
            const post = new Post(site, "stalled removal");
            await logStore.save([...envelopes(post), ...envelopes(new Title(post, "stalled removal"))]);
            const before = log().stats().removedTuples;

            await (await stalledStore()).save(envelopes(new PostDeleted(post)).slice(-1));

            expect(stops.length).toBeGreaterThan(0);
            expect(stops.filter(stop => stop.append !== "settled" || stop.removal !== "settled")).toEqual([]);
            expect(log().stats().removedTuples).toBeGreaterThan(before);
        });

        it("lets other writers of a log proceed while an eviction is not read", async () => {
            const stalled = await stalledStore();

            await stalled.feedLogController.evictAll();

            expect(stops.length).toBeGreaterThan(0);
            expect(stops.filter(stop => stop.append !== "settled" || stop.removal !== "settled")).toEqual([]);
            expect((await instanceRow(excludingFeed, start)).state).toBe("evicted");
        });
    });
});

function describe_(feed) {
    return require('jinaga').describeSpecification(feed, 0);
}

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
            // The open feed's backfill appends nothing and walks 3,000
            // items; its empty reads soon repay that, and the trigger logs
            // it once the probe has estimated it.
            expect(stats.readyInstances).toBeGreaterThanOrEqual(1);
            expect(stats.probes).toBeGreaterThanOrEqual(1);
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

    it("does not log a long-history queue whose caught-up reads do not repay its backfill", async () => {
        // A worker that starts caught up on the completions of a 15,000-item
        // queue: each empty read costs the fallback a couple of milliseconds,
        // and initializing a log would append 15,000 tuples, about 0.4 s.
        // The reads continue until they have saved twice what 20 of them
        // cost, the init the trigger used to assume, which logged the queue
        // by then. The probe's count of the feed shows the init costs more.
        const store = new PostgresStore(pool, "public", "named", { ...defaultTrigger });
        try {
            // The test before this one leaves a log of this shape ready, which
            // this store recovers and the sweep counts: a shape this process
            // already logs is not asked to repay its cost again. Evict it, so
            // that the trigger decides this shape from nothing.
            await store.feedLogController.evictAll();
            const { start } = await completedQueue(store, 15000);
            const { bookmark } = await drain(fallbackStoreFor(pool), completionsFeed, start, "");
            const controller = store.feedLogController;
            let reads = 0, instance;
            while (reads < 2000) {
                const page = await store.feed(completionsFeed, start, bookmark);
                expect(page.tuples.length).toBe(0);
                expect(page.bookmark).not.toMatch(/^L/);
                reads++;
                await controller.idle();
                instance = controller.stats().instances.find(i => i.fallbackMs !== null);
                expect(instance.status).toBe("none");
                if (instance.net > 2 * Math.max(10, 20 * instance.fallbackMs) && instance.initCostKnown) {
                    break;
                }
            }
            expect(instance.initCostKnown).toBe(true);
            expect(instance.net).toBeGreaterThan(2 * Math.max(10, 20 * instance.fallbackMs));
            expect(instance.initCost).toBeGreaterThan(instance.net);
            const stats = controller.stats();
            expect(stats.probes).toBeGreaterThanOrEqual(1);
            expect(stats.initializations).toBe(0);

            // The estimate is that of the init it stands for, within 3×.
            const estimate = instance.initCost;
            expect(await controller.force(completionsFeed, start, "log")).toBe(true);
            const init = controller.stats().lastInit;
            expect(init.tuples).toBe(15000);
            expect(estimate / init.connectionMs).toBeGreaterThan(1 / 3);
            expect(estimate / init.connectionMs).toBeLessThan(3);
            // What the trigger compares from now on is the measured init.
            expect(controller.stats().instances.find(i => i.status === "ready").initCost).toBeCloseTo(init.connectionMs, 6);
        }
        finally {
            await store.feedLogController.idle();
            await store.close();
        }
    }, 180000);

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

    it("serves a save to the read after it, past a cached watermark", async () => {
        // An observer wakes a reader as soon as the save returns, and may not
        // read again. The save's append must have released the cached
        // watermark by then.
        const store = new PostgresStore(pool, "public", "named", thresholds);
        try {
            const { site, start } = await completedQueue(store, 5);
            expect(await store.feedLogController.force(openFeed, start, "log")).toBe(true);
            const { bookmark } = await drain(store, openFeed, start, "");
            await store.feed(openFeed, start, bookmark);
            expect(store.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);

            const item = new Post(site, "own");
            await store.save(envelopes(item));
            const page = await store.feed(openFeed, start, bookmark);
            expect(page.tuples.map(t => t.facts[0].hash)).toEqual([dehydrateReference(item).hash]);
        }
        finally {
            await store.close();
        }
    });

    it("never skips a tuple after a log behind a cached watermark is evicted and rebuilt", async () => {
        const store = new PostgresStore(pool, "public", "named", thresholds);
        try {
            const { site, start } = await completedQueue(store, 5);
            expect(await store.feedLogController.force(openFeed, start, "log")).toBe(true);
            const { bookmark } = await drain(store, openFeed, start, "");
            await store.feed(openFeed, start, bookmark);
            expect(store.feedLogController.stats().watermarkCache.entries).toBeGreaterThan(0);

            await store.feedLogController.force(openFeed, start, "fallback");
            expect(store.feedLogController.stats().watermarkCache.entries).toBe(0);
            expect(await store.feedLogController.force(openFeed, start, "log")).toBe(true);
            const item = new Post(site, "after-evict");
            await store.save(envelopes(item));
            const page = await store.feed(openFeed, start, bookmark);
            expect(page.tuples.map(t => t.facts[0].hash)).toContain(dehydrateReference(item).hash);
            expect(sorted((await drain(store, openFeed, start, "")).delivered))
                .toEqual(sorted(await fullRead(fallbackStoreFor(pool), openFeed, start)));
        }
        finally {
            await store.close();
        }
    });

    function fallbackStoreFor(p) {
        return new PostgresStore(p, "public", "named");
    }
});

describe("feed log backfill", () => {
    const { recordingPool } = require('./test-helpers');
    const { sqlFromFeed } = require('./jinaga-server/dist/postgres/specification-sql');

    // Open items of a queue, as the load study models it: two feeds, the
    // completions (the bookmark bound past its first join) and the items
    // with the !E.
    const queueFeeds = buildFeeds(parse(`(site: ${siteType}) {
        post: ${postType} [
            post->site: ${siteType} = site
            !E { d: ${deletedType} [ d->post: ${postType} = post ] }
        ]
    } => post`));
    const openFeed = queueFeeds.find(feed =>
        feed.matches.some(match => match.conditions.some(c => c.type === "existential")));
    const completionsFeed = queueFeeds.find(feed => feed !== openFeed);
    const [sitePostsFeed] = buildFeeds(parse(`(site: ${siteType}) {
        post: ${postType} [ post->site: ${siteType} = site ]
    } => post`));
    const deletionsFeed = feeds.find(feed => feed !== excludingFeed);

    // A site of `items` posts, of which the first `completed` are deleted,
    // and each with a title if `titled`.
    async function site(store, items, completed, titled) {
        const { site, start } = await newSite(store);
        for (let i = 0; i < items; i += 250) {
            const batch = [];
            for (let j = i; j < Math.min(items, i + 250); j++) {
                const item = new Post(site, `item-${j}`);
                batch.push(...envelopes(item));
                if (titled) batch.push(...envelopes(new Title(item, `title-${j}`)));
                if (j < completed) batch.push(...envelopes(new PostDeleted(item)));
            }
            await store.save(batch);
        }
        return start;
    }

    // What the backfill appended before it became one statement: the feed
    // paged 10,000 rows at a time from the empty bookmark in one snapshot,
    // each statement from the last row's bookmark, in its written join order.
    async function pagedBackfill(store, feed, start) {
        const factTypes = await store.loadFactTypesFromFeed(feed);
        const roleMap = await store.loadRolesFromFeed(feed, factTypes);
        const idOrderValidated = await store.idOrderValidated();
        const client = await pool.connect();
        try {
            await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            await client.query('SET LOCAL join_collapse_limit = 1');
            await client.query('SET LOCAL from_collapse_limit = 1');
            const all = [];
            let bookmark = "";
            while (true) {
                const sql = sqlFromFeed(feed, start, "public", bookmark, 10000, factTypes, roleMap, idOrderValidated);
                const { rows } = await client.query(sql.sql, sql.parameters);
                all.push(...rows.map(row => ({ hashes: sql.labels.map(l => row[`hash${l.index}`]), bookmark: row.bookmark })));
                if (rows.length < 10000) {
                    return all;
                }
                bookmark = rows[rows.length - 1].bookmark.join(".");
            }
        }
        finally {
            await client.query('COMMIT');
            client.release();
        }
    }

    // The tuples a log holds, by position.
    async function logged(instanceKey) {
        const { rows } = await pool.query(
            `SELECT t.hashes, t.fact_bookmark FROM public.feed_log_tuple t` +
            ` JOIN public.feed_log_instance i ON i.instance_id = t.instance_id AND i.generation = t.generation` +
            ` WHERE i.instance_key = $1 AND i.state = 'ready' AND NOT t.removed ORDER BY t.position`,
            [instanceKey]);
        return rows.map(row => ({ hashes: row.hashes, bookmark: row.fact_bookmark }));
    }

    let queues;
    let blog;
    beforeAll(async () => {
        const store = new PostgresStore(pool, "public", "named");
        try {
            queues = {};
            for (const [name, items, completed] of [
                ["done 9,999", 9999, 9999], ["done 10,000", 10000, 10000], ["done 10,001", 10001, 10001],
                ["done 25,000", 25000, 25000], ["half done 20,002", 20002, 10001], ["walked once", 25000, 25000]]) {
                queues[name] = await site(store, items, completed, false);
            }
            // 11,112 titled posts, every tenth deleted: 10,001 live.
            blog = await site(store, 11112, 1111, true);
        }
        finally {
            await store.close();
        }
    }, 600000);

    it("appends the tuples the paged backfill found, in its order, for every feed form", async () => {
        const instances = [
            ...Object.entries(queues).filter(([name]) => name !== "walked once").flatMap(([name, start]) => [
                { name: `queue ${name} completions`, feed: completionsFeed, start },
                { name: `queue ${name} open`, feed: openFeed, start }
            ]),
            { name: "site posts", feed: sitePostsFeed, start: blog },
            { name: "live posts with titles", feed: excludingFeed, start: blog },
            { name: "deleted posts with titles", feed: deletionsFeed, start: blog }
        ];
        const sizes = {};
        for (const { name, feed, start } of instances) {
            const store = new PostgresStore(pool, "public", "named", thresholds);
            try {
                const expected = await pagedBackfill(store, feed, start);
                expect(await store.feedLogController.force(feed, start, "log")).toBe(true);
                const [instance] = store.feedLogController.stats().instances;
                const actual = await logged(instance.instanceKey);
                expect({ name, tuples: actual.length }).toEqual({ name, tuples: expected.length });
                expect({ name, actual }).toEqual({ name, actual: expected });
                sizes[name] = expected.length;
            }
            finally {
                await store.feedLogController.idle();
                await store.close();
            }
        }
        // The sizes cross the 10,000 rows a statement of the paged backfill read.
        expect(sizes).toEqual({
            "queue done 9,999 completions": 9999, "queue done 9,999 open": 0,
            "queue done 10,000 completions": 10000, "queue done 10,000 open": 0,
            "queue done 10,001 completions": 10001, "queue done 10,001 open": 0,
            "queue done 25,000 completions": 25000, "queue done 25,000 open": 0,
            "queue half done 20,002 completions": 10001, "queue half done 20,002 open": 10001,
            "site posts": 11112, "live posts with titles": 10001, "deleted posts with titles": 1111
        });
    }, 600000);

    it("walks the feed once to backfill 25,000 tuples", async () => {
        // A queue of its own, so no other test has logged it yet.
        const start = queues["walked once"];
        const recorder = recordingPool(pool);
        const store = new PostgresStore(recorder, "public", "named", thresholds);
        try {
            expect(await store.feedLogController.force(completionsFeed, start, "log")).toBe(true);
            expect(store.feedLogController.stats().lastInit.tuples).toBe(25000);
        }
        finally {
            await store.feedLogController.idle();
            await store.close();
        }
        // The statements that read the feed's tuples, and what each walked.
        const walks = recorder.calls.flat().filter(call => /sort\(array\[/.test(call.text));
        const buffers = async (text, parameters) => {
            const client = await pool.connect();
            try {
                await client.query('BEGIN READ ONLY');
                await client.query('SET LOCAL join_collapse_limit = 1');
                await client.query('SET LOCAL from_collapse_limit = 1');
                const { rows } = await client.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, parameters);
                const plan = rows[0]['QUERY PLAN'][0].Plan;
                return plan['Shared Hit Blocks'] + plan['Shared Read Blocks'];
            }
            finally {
                await client.query('COMMIT');
                client.release();
            }
        };
        let walked = 0;
        for (const call of walks) {
            walked += await buffers(call.text, call.parameters);
        }
        // One walk: what counting the feed's tuples in the same join order
        // touches. The backfill also reads its output facts' hashes, about
        // a fifth more; the paged backfill's three statements touched 2.5
        // times as much.
        const fallback = new PostgresStore(pool, "public", "named");
        const factTypes = await fallback.loadFactTypesFromFeed(completionsFeed);
        const roleMap = await fallback.loadRolesFromFeed(completionsFeed, factTypes);
        const count = sqlFromFeed(completionsFeed, start, "public", "", 10000, factTypes, roleMap, await fallback.idOrderValidated()).count;
        const oneWalk = await buffers(count.sql, count.parameters);
        await fallback.close();
        expect({ statements: walks.length, walks: Math.round(walked / oneWalk * 10) / 10 })
            .toEqual({ statements: 1, walks: expect.any(Number) });
        expect(walked / oneWalk).toBeLessThan(1.5);
    }, 120000);
});
