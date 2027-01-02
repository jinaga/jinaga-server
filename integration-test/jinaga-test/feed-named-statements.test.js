const { createHash } = require('crypto');
const { Pool } = require('pg');
const { buildFeeds, dehydrateFact, dehydrateReference } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');
const { parseSpecification, recordingPool } = require('./test-helpers');

// Issue #382. `PostgresStore.feed` sent every feed read as an unnamed
// statement, so PostgreSQL parsed and planned it again on each one. #325 pinned
// the join order, which removed the join-order search; what remained was the
// rest of planning, and it grows with the number of joins. On one production
// deployment that was about 1 to 1.5 ms per join, 8.5 s of planning over a
// 65-second capture, half of what the whole replicator spent.
//
// Every value a feed read varies by -- fact types, hashes, the bookmark, the
// limit -- is a `$n` parameter, so one feed sends one statement text on every
// read, from every reader, and one plan serves all of them. The read now sends
// the statement under a name derived from that text and asks the transaction
// for the generic plan, so the driver parses it once per connection and
// PostgreSQL plans it once per connection.
//
// Three things need a database: that the name and the three settings reach
// PostgreSQL together on one connection, that a second read of the same feed
// reuses the parsed statement and its generic plan, and that nothing is left
// behind on the pooled connection afterward.
//
// `sqlFromFeed` is not part of the package's public API. These tests reach the
// module inside the built package to read the statement the generator emits,
// which is the statement whose text the name is derived from.
const { sqlFromFeed } = require('./jinaga-server/dist/postgres/specification-sql');

jest.setTimeout(120000);

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

// Each run uses its own type names, so one run's facts are not another's.
const suffix = Math.random().toString(36).slice(2, 10);
const siteType = `NS${suffix}.Site`;
const postType = `NS${suffix}.Post`;
const titleType = `NS${suffix}.Post.Title`;
const postDeletedType = `NS${suffix}.Post.Deleted`;
const commentType = `NS${suffix}.Comment`;
const commentRemovedType = `NS${suffix}.Comment.Removed`;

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
// `edge` enough times to be worth planning once rather than per read.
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

// The number of times a statement names `fact` or `edge`. That is what the
// issue counts as joins, and what planning time rises with.
function relationReferences(sql) {
    return (sql.match(/public\.(fact|edge)\b/g) || []).length;
}

// The name the statement is expected to carry, derived here from the text that
// was actually sent rather than read back out of the store. Both sides move
// when the generator changes, so the check holds without being a copy of the
// production derivation.
function expectedName(sql) {
    return `feed_${createHash('sha1').update(sql, 'utf8').digest('hex')}`;
}

// What the recorder holds for the session that carried the feed statement.
// Since #326 the store also reads its high-water mark, on a connection of its
// own and before the feed's transaction, so the recorder holds that session
// too.
function feedSession(recorder, sql) {
    const sessions = recorder.calls.filter(
        session => session.some(call => call.text === sql));
    expect(sessions.length).toBe(1);
    return sessions[0];
}

// `SHOW` reports what this session is set to. `reset_val` is what RESET would
// restore, so it accounts for postgresql.conf and for ALTER DATABASE, and it
// keeps the expected values the server's own rather than a second copy of
// PostgreSQL's defaults kept here.
async function expectSettingsAtServerDefaults(pool, names) {
    const { rows: settings } = await pool.query(
        `SELECT name, setting, reset_val FROM pg_settings WHERE name = ANY($1)`,
        [names]);
    expect(settings.map(row => row.name).sort()).toEqual([...names].sort());
    for (const row of settings) {
        expect({ name: row.name, setting: row.setting })
            .toEqual({ name: row.name, setting: row.reset_val });
    }
}

// One connection, so every statement a test issues afterward runs on the very
// backend the feed read used. `pg_prepared_statements` reports the session's
// own prepared statements and nothing else, so the pool has to be this narrow
// for criteria 2, 3 and 5 to be about the connection the read ran on.
function singleConnectionPool() {
    return new Pool({ connectionString, max: 1 });
}

const pool = singleConnectionPool();
const recorder = recordingPool(pool);
let store;
let feed;
let start;
let generated;

describe("Feed named statements (issue #382)", () => {
    beforeAll(async () => {
        store = new PostgresStore(recorder, 'public');

        const siteFact = site(`${suffix}.example.com`);
        start = [dehydrateReference(siteFact)];

        // Five posts. The first is deleted, so the feed's first condition has
        // something to exclude. Each post gets two titles, the second
        // superseding the first, and two comments, one of which is removed on
        // the second post.
        for (let p = 0; p < 5; p++) {
            const newPost = post(siteFact, new Date(2026, 0, p + 1).toISOString());
            const batch = [newPost];
            const firstTitle = title(newPost, `post ${p} title 0`, []);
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

        // The feed whose statement names `fact` and `edge` the most times,
        // among those carrying a negative condition.
        const specification = parseSpecification(specificationText).specification;
        const feeds = buildFeeds(specification);
        expect(feeds.length).toBeGreaterThan(0);
        let best = null;
        for (const candidate of feeds) {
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

        // Criterion 7's "at least ten joins and one negative condition", which
        // is also the precondition the issue's measurements rest on.
        expect(relationReferences(generated.sql)).toBeGreaterThanOrEqual(10);
        expect(generated.sql).toContain('NOT EXISTS');
    });

    afterAll(async () => {
        await pool.end();
    });

    it("sends the feed statement named after its own text, after one statement of settings", async () => {
        // Acceptance criterion 1.
        //
        // The first feed read also loads fact types, roles and the id-order
        // flag, each on its own connection, and caches all three. A second read
        // issues the feed statement alone, so what the recorder holds after it
        // is the feed read's own connection and the high-water mark's.
        const warmUp = await store.feed(feed, start, '');
        expect(warmUp.tuples.length).toBeGreaterThan(0);

        recorder.reset();
        const page = await store.feed(feed, start, '');
        expect(page.tuples).toEqual(warmUp.tuples);

        const statements = feedSession(recorder, generated.sql);
        expect(statements.map(call => call.text)).toEqual([
            'BEGIN',
            "SELECT set_config('join_collapse_limit', '1', true), set_config('from_collapse_limit', '1', true), " +
                "set_config('plan_cache_mode', 'force_generic_plan', true)",
            generated.sql,
            'COMMIT'
        ]);

        // The statement itself carries the name; the settings around it carry
        // none. On the old behavior the feed statement was sent as a bare
        // string, so its recorded name was `undefined` and this fails.
        const feedCall = statements[2];
        expect(feedCall.name).toBe(expectedName(generated.sql));
        expect(statements.filter(call => call.name !== undefined).length).toBe(1);

        // PostgreSQL truncates an identifier at 63 bytes, which would collapse
        // two statements onto one name.
        expect(feedCall.name.length).toBe(45);
        expect(Buffer.byteLength(feedCall.name, 'utf8')).toBeLessThan(63);
    });

    it("parses the statement once per connection and runs it from a generic plan", async () => {
        // Acceptance criteria 2 and 3, on a pool of one connection so that the
        // statements below run on the backend the reads used.
        const readPool = singleConnectionPool();
        try {
            const readStore = new PostgresStore(readPool, 'public');

            const first = await readStore.feed(feed, start, '');
            expect(first.tuples.length).toBeGreaterThan(0);
            const second = await readStore.feed(feed, start, '');
            expect(second.tuples).toEqual(first.tuples);

            // Criterion 2. One row, so the second read did not parse again,
            // and a generic plan served at least one execution.
            const { rows: prepared } = await readPool.query(
                `SELECT name, generic_plans, custom_plans FROM pg_prepared_statements`);
            expect(prepared.map(row => row.name))
                .toEqual([expectedName(generated.sql)]);
            expect(Number(prepared[0].generic_plans)).toBeGreaterThan(0);

            // Criterion 3. `SET LOCAL` ends with the transaction, so the next
            // user of this connection finds none of the three in place.
            await expectSettingsAtServerDefaults(readPool, [
                'plan_cache_mode',
                'join_collapse_limit',
                'from_collapse_limit'
            ]);
        }
        finally {
            await readPool.end();
        }
    });

    it("sends the statement unnamed and sets no plan_cache_mode under feedStatements unnamed", async () => {
        // Acceptance criterion 5: the setting restores exactly what releases
        // before #382 sent, for a deployment behind a transaction-mode pooler
        // that does not track prepared statements.
        const unnamedPool = singleConnectionPool();
        const unnamedRecorder = recordingPool(unnamedPool);
        try {
            const unnamedStore = new PostgresStore(unnamedRecorder, 'public', 'unnamed');

            const warmUp = await unnamedStore.feed(feed, start, '');
            expect(warmUp.tuples.length).toBeGreaterThan(0);

            unnamedRecorder.reset();
            const page = await unnamedStore.feed(feed, start, '');
            expect(page.tuples).toEqual(warmUp.tuples);

            const statements = feedSession(unnamedRecorder, generated.sql);
            expect(statements.map(call => call.text)).toEqual([
                'BEGIN',
                "SELECT set_config('join_collapse_limit', '1', true), set_config('from_collapse_limit', '1', true)",
                generated.sql,
                'COMMIT'
            ]);
            expect(statements.every(call => call.name === undefined)).toBe(true);

            const { rows: prepared } = await unnamedPool.query(
                `SELECT name FROM pg_prepared_statements`);
            expect(prepared).toEqual([]);

            await expectSettingsAtServerDefaults(unnamedPool, ['plan_cache_mode']);
        }
        finally {
            await unnamedPool.end();
        }
    });

    it("returns the same page named as unnamed, and reports what each cost", async () => {
        // Criterion 7 is a measurement the pull request reports. A timing bound
        // fails on a slow runner rather than on a wrong change, so this reports
        // planning and execution for both forms and asserts only the thing that
        // cannot be a runner artifact: the page is the same either way.
        const measurePool = singleConnectionPool();
        try {
            // Both forms run in the transaction a feed read runs in, with the
            // join order pinned, because a plan measured under the server
            // defaults is a plan no feed reader gets.
            //
            // The prepared form has to reach PostgreSQL as SQL-level PREPARE
            // and EXECUTE rather than as a named statement through the driver:
            // EXPLAIN is a utility statement, so a named EXPLAIN caches the
            // utility and re-plans the query inside it on every execution,
            // which reports the planning this change is meant to remove. An
            // EXECUTE carries its arguments as literals, because PostgreSQL
            // does not accept a parameter reference among them.
            const explained = async (prepare, runs) => {
                const client = await measurePool.connect();
                try {
                    await client.query('BEGIN');
                    await client.query('SET LOCAL join_collapse_limit = 1');
                    await client.query('SET LOCAL from_collapse_limit = 1');
                    const measured = [];
                    if (prepare) {
                        await client.query('SET LOCAL plan_cache_mode = force_generic_plan');
                        await client.query(`PREPARE measured AS ${generated.sql}`);
                    }
                    const literal = value => Array.isArray(value)
                        ? client.escapeLiteral(`{${value.join(',')}}`)
                        : typeof value === 'number'
                            ? String(value)
                            : client.escapeLiteral(value);
                    const text = prepare
                        ? `EXPLAIN (ANALYZE, FORMAT JSON) EXECUTE measured(` +
                          `${generated.parameters.map(literal).join(', ')})`
                        : `EXPLAIN (ANALYZE, FORMAT JSON) ${generated.sql}`;
                    for (let run = 0; run < runs; run++) {
                        const { rows } = await client.query(
                            text, prepare ? undefined : generated.parameters);
                        const plan = rows[0]['QUERY PLAN'][0];
                        measured.push({
                            planning: plan['Planning Time'],
                            execution: plan['Execution Time']
                        });
                    }
                    await client.query('COMMIT');
                    return measured;
                }
                finally {
                    client.release();
                }
            };
            const rowsOf = async (mode) => {
                const page = await new PostgresStore(measurePool, 'public', mode)
                    .feed(feed, start, '');
                return page.tuples;
            };

            // Four runs each. For the prepared form the first run builds the
            // generic plan and the rest reuse it, which is the difference the
            // issue is about.
            const unnamed = await explained(false, 4);
            const prepared = await explained(true, 4);
            const report = measured => measured
                .map(run => `${run.planning.toFixed(2)}/${run.execution.toFixed(2)}`)
                .join('  ');
            console.log(
                `relation references: ${relationReferences(generated.sql)}, ` +
                `negative conditions: ${(generated.sql.match(/NOT EXISTS/g) || []).length}`);
            console.log(`unnamed, planning/execution ms per run:  ${report(unnamed)}`);
            console.log(`prepared, planning/execution ms per run: ${report(prepared)}`);

            expect(await rowsOf('named')).toEqual(await rowsOf('unnamed'));
        }
        finally {
            await measurePool.end();
        }
    });
});
