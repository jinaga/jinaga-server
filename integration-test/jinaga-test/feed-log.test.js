const { Pool } = require('pg');
const { buildFeeds, buildModel, dehydrateFact, dehydrateReference, SpecificationParser, Trace, User } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');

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

const thresholds = { initReads: 1000000, windowMs: 60000, evictReads: 0 };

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
        controller.setThresholds({ initReads: 3, windowMs: 600000, evictReads: 1 });
        const { site, start } = await newSite(logStore);
        const post = new Post(site, "demand");
        await logStore.save([...envelopes(post), ...envelopes(new Title(post, "demand"))]);

        for (let i = 0; i < 2; i++) {
            expect((await logStore.feed(excludingFeed, start, "")).bookmark).not.toMatch(/^L/);
        }
        await controller.idle();
        expect(controller.stats().readyInstances).toBe(0);
        // The third read within the window crosses initReads.
        await logStore.feed(excludingFeed, start, "");
        await controller.idle();
        const page = await logStore.feed(excludingFeed, start, "");
        expect(page.bookmark).toMatch(/^L1:/);
        expect(page.tuples.length).toBe(1);

        // Four reads in the window; raising the eviction threshold above that evicts it.
        controller.setThresholds({ initReads: 10, evictReads: 10 });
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
});

function describe_(feed) {
    return require('jinaga').describeSpecification(feed, 0);
}

describe("feed log configuration", () => {
    it("exposes the controls only when the log is enabled", async () => {
        const { JinagaServer } = require('./jinaga-server');
        const enabled = JinagaServer.create({ pgStore: connectionString, feedLog: { enabled: true, initReads: 5, windowMs: 1000 } });
        const disabled = JinagaServer.create({ pgStore: connectionString });
        try {
            expect(enabled.feedLog.thresholds()).toEqual({ initReads: 5, windowMs: 1000, evictReads: 2 });
            expect(enabled.feedLog.setThresholds({ initReads: 50 })).toEqual({ initReads: 50, windowMs: 1000, evictReads: 25 });
            expect(disabled.feedLog).toBeUndefined();
        }
        finally {
            await enabled.close();
            await disabled.close();
        }
    });
});
