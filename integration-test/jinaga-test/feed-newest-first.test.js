const { Pool } = require('pg');
const { buildFeeds, dehydrateFact, dehydrateReference } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');
const { parseSpecification, recordingPool } = require('./test-helpers');

// The completions feed of a work queue. A queue specification,
//
//   (q) { i [ i->queue = q !E { c [ c->item = i ] } ] } => i
//
// has two feeds: the open items (the anti-join) and the completions,
// queue -> item -> completion. A caught-up read of the completions feed that
// found nothing walked the queue's whole history: the bookmark bound
// `e2.successor_fact_id >= $n` names the completion's edge, the last join in
// the written order, so Postgres enumerated every item of the queue and
// probed each one for a completion past the bookmark. On a store of 352k
// facts that was 350,264 buffers and 109 ms for a 50,000-item queue, for a
// read that returns nothing; the open feed's empty read, whose bound lands on
// its first edge, was 8 buffers.
//
// The generator now also writes the feed newest first: the given, then the
// edges past the bookmark, then the walk back to the given. The store reads
// that order when the bookmark is near its high-water mark.
//
// The first test holds that the two orders, and the store's own read, return
// the same rows from every bookmark. The second holds that a caught-up read's
// plan does not grow with the queue's history.
//
// `sqlFromFeed` is not part of the package's public API, so these tests reach
// the module inside the built package.
const { sqlFromFeed } = require('./jinaga-server/dist/postgres/specification-sql');
const { NEWEST_FIRST_SETTINGS } = require('./jinaga-server/dist/postgres/postgres-store');

jest.setTimeout(120000);

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

// A schema no other suite writes to or alters (integration-test/postgres/
// 3-alt-schema.sh). The store chooses a feed's join order from what it reads
// of its schema: the high-water mark, and, once for its lifetime, whether
// `ck_edge_successor_after_predecessor` is validated. In `public`,
// feed-bookmark-prune.test.js drops and re-adds that constraint while other
// suites run, and a store whose first feed fell in that window read in the
// written order from then on, so the plan measured here was the one this file
// exists to rule out.
const schema = 'newest_first';

// Each run uses its own type names, so one run's facts are not another's.
const suffix = Math.random().toString(36).slice(2, 10);
const queueType = `NF${suffix}.Queue`;
const itemType = `NF${suffix}.Item`;
const completionType = `NF${suffix}.Item.Completion`;
const siteType = `NF${suffix}.Site`;
const postType = `NF${suffix}.Post`;
const titleType = `NF${suffix}.Post.Title`;
const postDeletedType = `NF${suffix}.Post.Deleted`;

function queue(name) {
    return { type: queueType, name };
}

function item(queueFact, createdAt) {
    return { type: itemType, queue: queueFact, createdAt };
}

function completion(itemFact) {
    return { type: completionType, item: itemFact };
}

function site(domain) {
    return { type: siteType, domain };
}

function post(siteFact, createdAt) {
    return { type: postType, site: siteFact, createdAt };
}

function title(postFact, value, prior) {
    return { type: titleType, post: postFact, value, prior };
}

function postDeleted(postFact) {
    return { type: postDeletedType, post: postFact };
}

function envelopesOf(facts) {
    const records = [];
    for (const fact of facts) {
        for (const record of dehydrateFact(fact)) {
            if (!records.some(r => r.type === record.type && r.hash === record.hash)) {
                records.push(record);
            }
        }
    }
    return records.map(fact => ({ fact, signatures: [] }));
}

const queueSpecification = `
    (q: ${queueType}) {
        i: ${itemType} [
            i->queue: ${queueType} = q
            !E {
                c: ${completionType} [
                    c->item: ${itemType} = i
                ]
            }
        ]
    } => i`;

// Shapes beside the queue whose bound also falls past the first edge: two
// outputs, three outputs, negative conditions on both, and a feed read back
// from a title, whose first edge walks to a predecessor.
const blogSpecifications = {
    "posts and their titles": {
        given: "site",
        text: `
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
            ]
            title: ${titleType} [
                title->post: ${postType} = post
            ]
        }`},
    "titles superseded by a later title": {
        given: "site",
        text: `
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
            ]
            title: ${titleType} [
                title->post: ${postType} = post
            ]
            next: ${titleType} [
                next->prior: ${titleType} = title
            ]
        }`},
    "current titles of posts that are not deleted": {
        given: "site",
        text: `
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
                !E {
                    deleted: ${postDeletedType} [
                        deleted->post: ${postType} = post
                    ]
                }
            ]
            title: ${titleType} [
                title->post: ${postType} = post
                !E {
                    next: ${titleType} [
                        next->prior: ${titleType} = title
                    ]
                }
            ]
        }`},
    "the post of a title, and that post's titles": {
        given: "title",
        text: `
        (title: ${titleType}) {
            post: ${postType} [
                post = title->post: ${postType}
            ]
            other: ${titleType} [
                other->post: ${postType} = post
            ]
        }`}
};

const pool = new Pool({ connectionString });
const recording = recordingPool(pool);
let store;

// Runs a feed statement the way `PostgresStore.feed` runs it: in a
// transaction with the join order pinned and, for the newest-first order,
// nested loops only. The settings are read from what the store itself sent,
// in the test of the plan; here they are the ones the store sends.
async function runPinned(sql, parameters, nestedLoopsOnly) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SET LOCAL join_collapse_limit = 1');
        await client.query('SET LOCAL from_collapse_limit = 1');
        if (nestedLoopsOnly) {
            await client.query('SET LOCAL enable_hashjoin = off');
            await client.query('SET LOCAL enable_mergejoin = off');
            await client.query('SET LOCAL jit = off');
        }
        const { rows } = await client.query(sql, parameters);
        await client.query('COMMIT');
        return rows;
    }
    catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    }
    finally {
        client.release();
    }
}

async function highWaterMark() {
    const { rows } = await pool.query(`SELECT max(fact_id) AS mark FROM ${schema}.fact`);
    return Number(rows[0].mark);
}

function rowsOf(rows) {
    return rows.map(row => ({
        hashes: Object.keys(row).filter(key => key !== 'bookmark').map(key => row[key]).sort(),
        bookmark: row.bookmark.join('.')
    }));
}

function tuplesOf(page) {
    return page.tuples.map(tuple => ({
        hashes: tuple.facts.map(f => f.hash).sort(),
        bookmark: tuple.bookmark
    }));
}

describe("Feed read newest first", () => {
    afterAll(async () => {
        await pool.end();
    });

    beforeAll(() => {
        store = new PostgresStore(recording, schema);
    });

    it("returns the same rows as the written order from every bookmark", async () => {
        // Two queues, so the edges past a bookmark include another queue's
        // completions, which the newest-first walk must drop. Items of both
        // are interleaved, completions arrive out of order and some items are
        // never completed, so a completion's id is not its item's id plus one
        // and a page can end between an item and its completion. Posts and
        // titles of a site are interleaved with them.
        const q1 = queue(`one.${suffix}`);
        const q2 = queue(`two.${suffix}`);
        const blogSite = site(`${suffix}.example.com`);
        const before = await highWaterMark();
        await store.save(envelopesOf([q1, q2, blogSite]));
        const items1 = [];
        const items2 = [];
        const posts = [];
        const titles = [];
        for (let n = 0; n < 12; n++) {
            const batch = [];
            const i1 = item(q1, `2026-01-${String(n + 1).padStart(2, '0')}`);
            const i2 = item(q2, `2026-01-${String(n + 1).padStart(2, '0')}`);
            items1.push(i1);
            items2.push(i2);
            batch.push(i1, i2);
            // Complete an older item of each queue, skipping every third, so
            // completions trail their items by varying distances.
            if (n >= 2 && n % 3 !== 0) {
                batch.push(completion(items1[n - 2]));
            }
            if (n % 2 === 1) {
                batch.push(completion(items2[n - 1]));
            }
            if (n % 4 === 0) {
                const p = post(blogSite, `2026-02-${String(n + 1).padStart(2, '0')}`);
                posts.push(p);
                batch.push(p);
            }
            posts.forEach((p, k) => {
                if ((n + k) % 3 === 0) {
                    const prior = titles.filter(t => t.post === p).slice(-1);
                    const t = title(p, `post ${k} at ${n}`, prior);
                    titles.push(t);
                    batch.push(t);
                }
            });
            if (n === 9) {
                batch.push(postDeleted(posts[1]));
            }
            // One save per fact, so ids interleave exactly as listed.
            for (const fact of batch) {
                await store.save(envelopesOf([fact]));
            }
        }
        // An item completed last, after everything else.
        await store.save(envelopesOf([completion(items1[0])]));
        const after = await highWaterMark();
        const { rows: own } = await pool.query(
            `SELECT f.fact_id FROM ${schema}.fact f JOIN ${schema}.fact_type t ON t.fact_type_id = f.fact_type_id
             WHERE t.name LIKE $1 ORDER BY f.fact_id`, [`NF${suffix}.%`]);
        const ownFactIds = own.map(row => Number(row.fact_id));

        const cases = [
            { name: "queue", text: queueSpecification, start: [dehydrateReference(q1)] },
            ...Object.entries(blogSpecifications).map(([name, s]) => ({
                name,
                text: s.text,
                start: [dehydrateReference(s.given === "title" ? titles[titles.length - 1] : blogSite)]
            }))
        ];
        let newestFirstFeeds = 0;
        let comparedReads = 0;
        for (const c of cases) {
            const feeds = buildFeeds(parseSpecification(c.text).specification);
            for (let f = 0; f < feeds.length; f++) {
                const feed = feeds[f];
                const factTypes = await store.loadFactTypesFromFeed(feed);
                const roleMap = await store.loadRolesFromFeed(feed, factTypes);
                // Every tuple's own bookmark, and every position at and just
                // before each fact this test saved, whether or not a tuple
                // ends there.
                const whole = await runPinned(
                    sqlFromFeed(feed, c.start, schema, '', 1000, factTypes, roleMap, true).sql,
                    sqlFromFeed(feed, c.start, schema, '', 1000, factTypes, roleMap, true).parameters,
                    false);
                const bookmarks = ['', `${before}`, `${after + 1}`];
                for (const id of ownFactIds) {
                    bookmarks.push(`${id - 1}`, `${id}`);
                }
                whole.forEach(row => bookmarks.push(row.bookmark.join('.')));
                let offered = false;
                for (const bookmark of bookmarks) {
                    for (const limit of [3, 100]) {
                        const query = sqlFromFeed(feed, c.start, schema, bookmark, limit, factTypes, roleMap, true);
                        const written = rowsOf(await runPinned(query.sql, query.parameters, false));
                        if (query.newestFirst) {
                            offered = true;
                            const newest = rowsOf(await runPinned(query.newestFirst.sql, query.parameters, true));
                            expect({ case: c.name, feed: f, bookmark, limit, rows: newest })
                                .toEqual({ case: c.name, feed: f, bookmark, limit, rows: written });
                            comparedReads++;
                        }
                        if (limit === 100) {
                            // The store's own read, which chooses the order.
                            const page = await store.feed(feed, c.start, bookmark);
                            expect({ case: c.name, feed: f, bookmark, tuples: tuplesOf(page) })
                                .toEqual({ case: c.name, feed: f, bookmark, tuples: written });
                        }
                    }
                }
                if (offered) {
                    newestFirstFeeds++;
                }
                if (c.name === "queue" && feed.matches.every(m => m.conditions.every(cond => cond.type !== "existential"))) {
                    // The completions feed is the case this is for.
                    expect(offered).toBe(true);
                    expect(whole.length).toBeGreaterThan(0);
                }
            }
        }
        // Every blog case above carries its bound past the first edge.
        expect(newestFirstFeeds).toBeGreaterThanOrEqual(1 + Object.keys(blogSpecifications).length);
        expect(comparedReads).toBeGreaterThan(0);
    });

    it("reads a caught-up completions feed without walking the queue's history", async () => {
        // The plan of the statement the store sends for a caught-up reader of
        // the completions feed, measured at two history sizes. In the written
        // order the largest join node produces one row per item of the queue;
        // newest first it produces only the edges past the bookmark.
        const workQueue = queue(`plan.${suffix}`);
        const start = [dehydrateReference(workQueue)];
        const feeds = buildFeeds(parseSpecification(queueSpecification).specification);
        const completions = feeds.find(feed =>
            feed.matches.every(m => m.conditions.every(cond => cond.type !== "existential")));
        await store.save(envelopesOf([workQueue]));

        let items = 0;
        async function grow(to) {
            while (items < to) {
                const batch = [];
                for (let k = 0; k < 250 && items < to; k++, items++) {
                    const i = item(workQueue, `2026-03-01T00:00:00.${String(items).padStart(6, '0')}Z`);
                    batch.push(i, completion(i));
                }
                await store.save(envelopesOf(batch));
            }
        }

        // Reads the feed to its end, then once more caught up, and measures
        // the plan of that last read as the store ran it.
        async function caughtUpPlan() {
            let bookmark = '';
            for (let page = 0; page < 1000; page++) {
                const next = await store.feed(completions, start, bookmark);
                bookmark = next.bookmark;
                if (next.tuples.length === 0) {
                    break;
                }
            }
            // Nothing else saves to this schema, so the reader is now at the
            // high-water mark.
            expect(Number(bookmark.split('.')[0])).toEqual(await highWaterMark());
            recording.reset();
            const page = await store.feed(completions, start, bookmark);
            expect(page.tuples).toEqual([]);
            // The transaction, one statement of settings, and the read. Every
            // statement is a round trip that the reader waits for.
            const [feedSession] = recording.sessions.filter(session => session[0] === 'BEGIN');
            expect(feedSession.length).toBe(4);
            return await replayFeedStatement();
        }

        await grow(1000);
        const small = await caughtUpPlan();
        await grow(4000);
        const large = await caughtUpPlan();

        console.log(`caught-up completions read, 1,000 items: largest join ${small.largestJoinRows} rows, ${small.buffers} buffers`);
        console.log(`caught-up completions read, 4,000 items: largest join ${large.largestJoinRows} rows, ${large.buffers} buffers`);

        // In the written order these are 1,000 and 4,000 rows, and about 7
        // buffers per item.
        expect(small.largestJoinRows).toBeLessThanOrEqual(10);
        expect(large.largestJoinRows).toBeLessThanOrEqual(10);
        expect(small.buffers).toBeLessThanOrEqual(100);
        expect(large.buffers).toBeLessThanOrEqual(100);
    });

    // `jit` exists only from PostgreSQL 11, and `set_config` of a parameter
    // the server does not have raises "unrecognized configuration parameter".
    // No PostgreSQL 10 runs here, so the store's own statement is run with
    // `jit` renamed to a parameter this server lacks, which stands in for a
    // server without `jit`. Before `jit` was set through `pg_settings` this
    // statement raised, and so did every caught-up read on PostgreSQL 10.
    it("sends planner settings that a server without jit accepts", async () => {
        const settings = NEWEST_FIRST_SETTINGS;
        const missing = 'jinaga_no_such_parameter';
        const withoutJit = settings.replace(/'jit'/g, `'${missing}'`);
        // The rename has to hit, or this would run the statement unchanged.
        expect(withoutJit).not.toEqual(settings);

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query(withoutJit);
            const { rows } = await client.query(
                `SELECT current_setting('enable_hashjoin') AS hash, current_setting('enable_mergejoin') AS merge`);
            expect(rows[0]).toEqual({ hash: 'off', merge: 'off' });
            await client.query('ROLLBACK');

            // On a server that has `jit`, the same statement turns it off for
            // the transaction only.
            await client.query('BEGIN');
            await client.query('SET LOCAL jit = on');
            await client.query(settings);
            const set = await client.query(`SELECT current_setting('jit') AS jit`);
            expect(set.rows[0].jit).toEqual('off');
            await client.query('ROLLBACK');
        }
        catch (e) {
            await client.query('ROLLBACK').catch(() => {});
            throw e;
        }
        finally {
            client.release();
        }
    });
});

// Runs the feed statement of the last recorded read again under EXPLAIN, in a
// session given every setting the store's own transaction was given, and as a
// generic plan of a prepared statement, which is how the store runs it.
async function replayFeedStatement() {
    const session = recording.calls.find(calls =>
        calls.some(call => call.parameters && call.parameters.length > 0 && /ORDER BY bookmark/.test(call.text)));
    expect(session).toBeDefined();
    const statement = session.find(call => /ORDER BY bookmark/.test(call.text));
    const settings = session.filter(call =>
        /^SET LOCAL|^SELECT set_config/.test(call.text));
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        for (const setting of settings) {
            await client.query(setting.text);
        }
        const name = `newest_first_${suffix}`;
        await client.query(`PREPARE ${name} AS ${statement.text}`);
        const args = statement.parameters.map(literal).join(', ');
        const { rows } = await client.query(
            `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE ${name}(${args})`);
        await client.query(`DEALLOCATE ${name}`);
        await client.query('COMMIT');
        const plan = rows[0]['QUERY PLAN'][0]['Plan'];
        return { largestJoinRows: largestJoinRows(plan), buffers: plan['Shared Hit Blocks'] + plan['Shared Read Blocks'] };
    }
    catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        throw e;
    }
    finally {
        client.release();
    }
}

function literal(value) {
    if (Array.isArray(value)) {
        return `'{${value.map(Number).join(',')}}'::integer[]`;
    }
    if (typeof value === 'number') {
        return String(value);
    }
    return `'${String(value).replace(/'/g, "''")}'`;
}

// The largest number of rows any join node produced, over all its loops.
function largestJoinRows(plan) {
    const isJoin = node => node['Node Type'] === 'Nested Loop' ||
        node['Node Type'] === 'Hash Join' ||
        node['Node Type'] === 'Merge Join';
    let largest = 0;
    const queue = [plan];
    while (queue.length > 0) {
        const node = queue.shift();
        if (isJoin(node)) {
            largest = Math.max(largest, node['Actual Rows'] * node['Actual Loops']);
        }
        for (const child of node['Plans'] || []) {
            queue.push(child);
        }
    }
    return largest;
}
