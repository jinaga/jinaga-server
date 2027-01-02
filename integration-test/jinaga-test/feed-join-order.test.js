const { Pool } = require('pg');
const { buildFeeds, dehydrateFact, dehydrateReference } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');
const { parseSpecification, recordingPool } = require('./test-helpers');

// Issue #325. `PostgresStore.feed` sent each feed read as a lone unnamed
// statement, so PostgreSQL planned it from scratch every time. A feed with
// several outputs and negative conditions references `fact` and `edge` 10 to 23
// times, well past the default `join_collapse_limit` and `from_collapse_limit`
// of 8, and the join-order search cost 20 to 70 ms for a statement that
// executes in 1 to 5 ms. `generateJoins` had already decided the order; the
// planner decided it again on every read, and sometimes decided worse.
//
// The read now runs inside a transaction that collapses both limits to 1, so
// the planner follows the written order. Two things need a database: that the
// settings and the statement reach PostgreSQL together on one connection, and
// that `SET LOCAL` leaves nothing behind on the pooled connection.
//
// `sqlFromFeed` is not part of the package's public API. These tests reach the
// module inside the built package to read the statement the generator emits,
// which is the statement the planner is being asked to follow.
const { sqlFromFeed } = require('./jinaga-server/dist/postgres/specification-sql');

jest.setTimeout(120000);

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

// Each run uses its own type names, so one run's facts are not another's.
const suffix = Math.random().toString(36).slice(2, 10);
const siteType = `JO${suffix}.Site`;
const postType = `JO${suffix}.Post`;
const titleType = `JO${suffix}.Post.Title`;
const postDeletedType = `JO${suffix}.Post.Deleted`;
const commentType = `JO${suffix}.Comment`;
const commentRemovedType = `JO${suffix}.Comment.Removed`;

// The blog model of test/models/blog.ts, with comments: a site, its posts, each
// post's titles chained through `prior`, a deletion fact for a post, comments on
// a post, and a removal fact for a comment.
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

function comment(postFact, text) {
    return { type: commentType, post: postFact, text };
}

function commentRemoved(commentFact) {
    return { type: commentRemovedType, comment: commentFact };
}

function envelopesOf(facts) {
    // One envelope per fact record, unsigned. The feed query reads `fact` and
    // `edge`, neither of which carries a signature.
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

// Three outputs, each behind a negative existential condition: the posts of a
// site that are not deleted, the title of each that no later title supersedes,
// and the comments on each that are not removed. This is the shape the issue
// measured, and it is what makes the generated statement reference `fact` and
// `edge` more times than the default collapse limits allow.
const specificationText = `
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
        comment: ${commentType} [
            comment->post: ${postType} = post
            !E {
                removed: ${commentRemovedType} [
                    removed->comment: ${commentType} = comment
                ]
            }
        ]
    } => {
        p = post
        t = title
        c = comment
    }`;

// The number of times a statement names `fact` or `edge`. That is the size of
// the join-order search space, and it is the number the default
// `join_collapse_limit` and `from_collapse_limit` of 8 are compared against.
function relationReferences(sql) {
    return (sql.match(/public\.(fact|edge)\b/g) || []).length;
}

const pool = new Pool({ connectionString });
const recorder = recordingPool(pool);
let store;
let feed;
let start;
let generated;

describe("Feed join order (issue #325)", () => {
    beforeAll(async () => {
        store = new PostgresStore(recorder, 'public');

        const siteFact = site(`${suffix}.example.com`);
        start = [dehydrateReference(siteFact)];

        // Five posts. The first is deleted, so the feed's first condition has
        // something to exclude. Each post gets two titles, the second
        // superseding the first, and two comments, one of which is removed on
        // the second post. Interleaved saves, so fact ids do not group by type.
        const posts = [];
        const firstTitles = [];
        for (let p = 0; p < 5; p++) {
            const newPost = post(siteFact, new Date(2026, 0, p + 1).toISOString());
            posts.push(newPost);
            const batch = [newPost];
            const firstTitle = title(newPost, `post ${p} title 0`, []);
            firstTitles.push(firstTitle);
            batch.push(firstTitle);
            batch.push(title(newPost, `post ${p} title 1`, [firstTitle]));
            const firstComment = comment(newPost, `post ${p} comment 0`);
            batch.push(firstComment);
            batch.push(comment(newPost, `post ${p} comment 1`));
            if (p === 0) {
                batch.push(postDeleted(newPost));
            }
            if (p === 1) {
                batch.push(commentRemoved(firstComment));
            }
            await store.save(envelopesOf(batch));
        }

        // The feed the issue is about: the one whose statement names `fact` and
        // `edge` the most times, among those carrying a negative condition.
        const specification = parseSpecification(specificationText).specification;
        const feeds = buildFeeds(specification);
        expect(feeds.length).toBeGreaterThan(0);
        let best = null;
        for (const candidate of feeds) {
            // Per candidate: a feed of this specification can name a type or a
            // role another feed of it does not.
            const factTypes = await store.loadFactTypesFromFeed(candidate);
            const roleMap = await store.loadRolesFromFeed(candidate, factTypes);
            const sql = sqlFromFeed(candidate, start, 'public', '', 100, factTypes, roleMap, true);
            if (!sql || !sql.sql.includes('NOT EXISTS')) {
                continue;
            }
            if (best === null || relationReferences(sql.sql) > relationReferences(best.sql.sql)) {
                best = { feed: candidate, sql };
            }
        }
        expect(best).not.toBeNull();
        feed = best.feed;
        generated = best.sql;

        // The precondition the issue rests on, and criterion 5's "at least ten
        // joins and one negative condition". Without it the default collapse
        // limits would not be exceeded and there would be nothing to fix.
        expect(relationReferences(generated.sql)).toBeGreaterThanOrEqual(10);
        expect(generated.sql).toContain('NOT EXISTS');
    });

    afterAll(async () => {
        await pool.end();
    });

    it("sends BEGIN, the two SET LOCAL statements, the feed statement and COMMIT on one connection", async () => {
        // Acceptance criterion 1.
        //
        // The first feed read also loads fact types, roles and the id-order
        // flag, each on its own connection, and caches all three. A second read
        // issues the feed statement alone, so what the recorder holds after it
        // is the feed read's own connection and nothing from those three.
        const warmUp = await store.feed(feed, start, '');
        expect(warmUp.tuples.length).toBeGreaterThan(0);

        recorder.reset();
        const page = await store.feed(feed, start, '');
        expect(page.tuples).toEqual(warmUp.tuples);

        // Since #326 the store also reads its high-water mark, on a
        // connection of its own and before this transaction, so the recorder
        // holds that session too. The feed read is the session that carries the
        // feed statement.
        const feedSessions = recorder.sessions.filter(session => session.includes(generated.sql));
        expect(feedSessions.length).toBe(1);

        // Since #382 the same transaction also asks for the generic plan, so
        // that the named statement it then sends is planned once per
        // connection rather than on each of its first five executions. Both
        // collapse limits still reach the feed statement on this one
        // connection, which is what this test is about, and the statement
        // itself is still the generator's own, unchanged by either fix.
        expect(feedSessions[0]).toEqual([
            'BEGIN',
            "SELECT set_config('join_collapse_limit', '1', true), set_config('from_collapse_limit', '1', true), " +
                "set_config('plan_cache_mode', 'force_generic_plan', true)",
            generated.sql,
            'COMMIT'
        ]);
    });

    it("leaves both collapse limits at the server's defaults for the next user of the connection", async () => {
        // Acceptance criterion 2. One connection in the pool, so the statements
        // after the feed read run on the very connection the read used.
        const singlePool = new Pool({ connectionString, max: 1 });
        try {
            const singleStore = new PostgresStore(singlePool, 'public');
            const page = await singleStore.feed(feed, start, '');
            expect(page.tuples.length).toBeGreaterThan(0);

            const { rows: joinRows } = await singlePool.query('SHOW join_collapse_limit');
            const { rows: fromRows } = await singlePool.query('SHOW from_collapse_limit');

            // The expected values are the server's own, read from the server,
            // rather than a second copy of PostgreSQL's defaults kept here.
            // `reset_val` is what RESET would restore in this session, so it
            // accounts for postgresql.conf and for ALTER DATABASE.
            const { rows: settings } = await singlePool.query(
                `SELECT name, setting, reset_val FROM pg_settings
                 WHERE name IN ('join_collapse_limit', 'from_collapse_limit')`);
            expect(settings.length).toBe(2);
            for (const row of settings) {
                expect({ name: row.name, setting: row.setting })
                    .toEqual({ name: row.name, setting: row.reset_val });
            }
            const resetOf = name => settings.find(row => row.name === name).reset_val;
            expect(joinRows[0].join_collapse_limit).toBe(resetOf('join_collapse_limit'));
            expect(fromRows[0].from_collapse_limit).toBe(resetOf('from_collapse_limit'));
        }
        finally {
            await singlePool.end();
        }
    });

    it("returns the same page under the written join order as under the planner's search", async () => {
        // Criterion 5 is a measurement the pull request reports, and a timing
        // bound would fail on a slow runner rather than on a wrong change. So
        // this reports planning and execution time for both orders and asserts
        // only the thing that cannot be a runner artifact: the page is the same
        // either way.
        const measurePool = new Pool({ connectionString, max: 1 });
        try {
            const explainOn = async (limits) => {
                const client = await measurePool.connect();
                try {
                    await client.query('BEGIN');
                    if (limits) {
                        await client.query('SET LOCAL join_collapse_limit = 1');
                        await client.query('SET LOCAL from_collapse_limit = 1');
                    }
                    // The second run, so neither figure carries first-call cost.
                    let explained;
                    for (let run = 0; run < 2; run++) {
                        const { rows } = await client.query(
                            `EXPLAIN (ANALYZE, FORMAT JSON) ${generated.sql}`,
                            generated.parameters);
                        explained = rows[0]['QUERY PLAN'][0];
                    }
                    await client.query('COMMIT');
                    return {
                        planning: explained['Planning Time'],
                        execution: explained['Execution Time']
                    };
                }
                finally {
                    client.release();
                }
            };
            const rowsOf = async (limits) => {
                const client = await measurePool.connect();
                try {
                    await client.query('BEGIN');
                    if (limits) {
                        await client.query('SET LOCAL join_collapse_limit = 1');
                        await client.query('SET LOCAL from_collapse_limit = 1');
                    }
                    const { rows } = await client.query(generated.sql, generated.parameters);
                    await client.query('COMMIT');
                    return rows;
                }
                finally {
                    client.release();
                }
            };

            const search = await explainOn(false);
            const written = await explainOn(true);
            console.log(
                `relation references: ${relationReferences(generated.sql)}, ` +
                `negative conditions: ${(generated.sql.match(/NOT EXISTS/g) || []).length}`);
            console.log(
                `planner search: planning ${search.planning.toFixed(2)} ms, ` +
                `execution ${search.execution.toFixed(2)} ms`);
            console.log(
                `written order:  planning ${written.planning.toFixed(2)} ms, ` +
                `execution ${written.execution.toFixed(2)} ms`);

            expect(await rowsOf(true)).toEqual(await rowsOf(false));
        }
        finally {
            await measurePool.end();
        }
    });
});
