import { dehydrateReference, SpecificationParser } from "jinaga";
import { Pool } from "pg";

import { PayloadTooLarge, PostgresStore } from "../../src/index";

// `PostgresStore.read` loads every row of every statement of a read into
// memory before composing results, and the statements it sends carry an
// `ORDER BY` and no `LIMIT`. A client-supplied specification that matched a
// large part of the graph therefore made the server hold all of it at once
// (#236).
//
// A read that `POST /read` makes now carries a row cap. Each statement asks
// for one row more than the cap, so a read that would pass it is recognized
// from the rows themselves, and it is refused rather than truncated. Every
// other read of the store -- a distribution rule's user query, a write rule's
// tail -- passes no cap and sends the statement it always sent.
//
// The pool here is a recording fake: it answers the type and role lookups the
// read resolves, returns as many result rows as the test asks for, and keeps
// every statement for the assertions.

const site = dehydrateReference({ type: "Blog.Site" });

const factTypeIds = new Map<string, number>([
    ["Blog.Site", 1],
    ["Blog.Post", 2],
    ["Blog.Post.Comment", 3]
]);

interface Statement {
    sql: string;
    parameters: any[];
}

function parseSpecification(input: string) {
    const parser = new SpecificationParser(input);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

// Every post of a site. One statement, no children.
const postsOfSite = parseSpecification(`
    (site: Blog.Site) {
        post: Blog.Post [
            post->site: Blog.Site = site
        ]
    }`);

// Every post of a site, each with its comments. A parent statement and one
// child statement, which is where a nested collection's rows come from.
const postsWithComments = parseSpecification(`
    (site: Blog.Site) {
        post: Blog.Post [
            post->site: Blog.Site = site
        ]
    } => {
        comments = {
            comment: Blog.Post.Comment [
                comment->post: Blog.Post = post
            ]
        }
    }`);

// The statements a read sends that are result queries rather than lookups.
// `generateResultSqlQuery` composes each one as a `SELECT` of hash, fact id,
// data and date_learned columns from the fact table.
// How many labels a result query binds. The SQL names no fact type -- a type
// travels as a parameter -- so this is what tells the comment statement, which
// binds site, post and comment, from the post statement, which binds two.
function labelCount(sql: string): number {
    return (sql.match(/\.hash as hash\d+/g) || []).length;
}

function resultStatements(statements: Statement[]): Statement[] {
    return statements.filter(s => /^SELECT f\d+\.hash as hash\d+/.test(s.sql));
}

/**
 * A pool that answers a read's lookups and returns `rowsPerStatement` rows for
 * each result query, named by the columns that query selects.
 *
 * The row count is per statement and is what the test varies: the store asks
 * for `cap + 1` rows and decides from how many came back, so a fake that
 * returns more rows than the statement's own `LIMIT` would admit is exactly
 * the database answering a read that has too many.
 */
function recordingPool(rowsPerStatement: (statement: string) => number) {
    const statements: Statement[] = [];
    const client = {
        async query(sql: string, parameters: any[] = []) {
            statements.push({ sql, parameters });
            if (/FROM public\.fact_type WHERE name=ANY/.test(sql)) {
                const names: string[] = parameters[0];
                return { rows: names.map(name => ({ name, fact_type_id: factTypeIds.get(name) })) };
            }
            if (/FROM public\.role JOIN unnest\(\$1::text\[\], \$2::integer\[\]\)/.test(sql)) {
                const [names, typeIds]: [string[], number[]] = parameters as any;
                return { rows: names.map((name, i) => ({ name, defining_fact_type_id: typeIds[i], role_id: 100 + i })) };
            }
            if (/^SELECT f\d+\.hash as hash\d+/.test(sql)) {
                // Build the rows this statement's own columns name, so the
                // composer reads a complete row whatever labels it selected.
                const indexes = Array.from(sql.matchAll(/f(\d+)\.hash as hash\d+/g), m => Number(m[1]));
                // Only the last label varies from row to row. The composer
                // groups a statement's rows by the fact ids of the labels its
                // parent also binds, so a fake that varied those would return
                // one row per group rather than the rows the test asked for.
                const last = Math.max(...indexes);
                const count = rowsPerStatement(sql);
                const rows = Array.from({ length: count }, (_, r) => indexes.reduce((row, index) => ({
                    ...row,
                    [`hash${index}`]: index === last ? `hash-${index}-${r}` : `hash-${index}`,
                    [`id${index}`]: index === last ? index * 1000 + r : index * 1000,
                    [`data${index}`]: { fields: {}, predecessors: {} },
                    [`timestamp${index}`]: "2026-12-01T00:00:00.000Z"
                }), {} as any));
                return { rows };
            }
            // Every other statement of a read -- BEGIN, COMMIT or ROLLBACK, and the load
            // of the projected facts -- answers empty. A projection of facts
            // the load does not return composes to the same shape with no
            // fields, which is all these tests read.
            return { rows: [], rowCount: 0 };
        },
        release() { }
    };
    const pool = { async connect() { return client; } } as unknown as Pool;
    return { pool, statements };
}

describe("The row cap POST /read carries", () => {
    it("asks each statement for one row more than the cap", async () => {
        const { pool, statements } = recordingPool(() => 2);
        const store = new PostgresStore(pool, "public");

        await store.read([site], postsWithComments, 5);

        const results = resultStatements(statements);
        expect(results).toHaveLength(2);
        for (const statement of results) {
            expect(statement.sql).toMatch(/ LIMIT 6$/);
        }
    });

    it("sends the statement unchanged when the cap is null", async () => {
        // Criterion 5. The read a distribution check or a write rule makes
        // passes no cap either, so this is the statement every read but
        // `POST /read` sends.
        const { pool, statements } = recordingPool(() => 2);
        const store = new PostgresStore(pool, "public");

        await store.read([site], postsWithComments, null);
        await store.read([site], postsWithComments);

        const results = resultStatements(statements);
        expect(results).toHaveLength(4);
        for (const statement of results) {
            expect(statement.sql).not.toMatch(/LIMIT/);
            expect(statement.sql).toMatch(/ ORDER BY f\d+\.fact_id ASC(, f\d+\.fact_id ASC)*$/);
        }
        // The two reads sent the same statements, so passing null is passing
        // no cap and not a cap of its own.
        expect(results.slice(0, 2).map(s => s.sql)).toEqual(results.slice(2).map(s => s.sql));
    });

    it("returns every row of a read that matches exactly the cap", async () => {
        // Criterion 1: a read at the cap is the read it would have been with
        // no cap at all.
        const { pool } = recordingPool(() => 5);
        const store = new PostgresStore(pool, "public");

        const capped = await store.read([site], postsOfSite, 5);

        const { pool: uncappedPool } = recordingPool(() => 5);
        const uncapped = await new PostgresStore(uncappedPool, "public").read([site], postsOfSite);
        expect(capped).toHaveLength(5);
        expect(capped).toEqual(uncapped);
    });

    it("refuses a read whose statement matches one row more than the cap", async () => {
        // Criterion 2.
        const { pool } = recordingPool(() => 6);
        const store = new PostgresStore(pool, "public");

        await expect(store.read([site], postsOfSite, 5)).rejects.toThrow(PayloadTooLarge);
        await expect(store.read([site], postsOfSite, 5)).rejects.toThrow(/more than 5 rows/);
    });

    it("refuses a read whose child statement matches more than the cap", async () => {
        // Criterion 3. The parent is under the cap and the nested collection
        // is over it, so only the child's rows can be what refuses the read.
        const { pool, statements } = recordingPool(sql => labelCount(sql) === 3 ? 6 : 2);
        const store = new PostgresStore(pool, "public");

        await expect(store.read([site], postsWithComments, 5)).rejects.toThrow(/more than 5 rows/);
        expect(resultStatements(statements)).toHaveLength(2);
    });

    it("sends no statement after the one that passed the cap", async () => {
        // A read either returns its complete result or an error, so there is
        // nothing to compose from a statement that has already failed, and
        // nothing after it is worth running (Constitution, Article 3). The
        // parent here is over the cap, so the child is never sent.
        const { pool, statements } = recordingPool(() => 6);
        const store = new PostgresStore(pool, "public");

        await expect(store.read([site], postsWithComments, 5)).rejects.toThrow(PayloadTooLarge);

        expect(resultStatements(statements)).toHaveLength(1);
        // The read still leaves its snapshot closed.
        expect(statements[statements.length - 1].sql).toBe("ROLLBACK");
    });

    it("names the cap, the statement that passed it, and what to do about it", async () => {
        // The cap is per statement, and a read that is served can return more
        // rows in total than the cap: its own matches and each projected
        // collection are counted separately. So the refusal says which
        // statement passed the cap, because that is the part of the
        // specification a client has to narrow, and it says that the
        // collections are counted apart, so the number is not read as a bound
        // on the whole result.
        const { pool } = recordingPool(() => 101);
        const store = new PostgresStore(pool, "public");

        await expect(store.read([site], postsOfSite, 100)).rejects.toThrow(
            /This read's own matches matched more than 100 rows, which is the most any one statement of a read may return; a read's projected collections are each counted against that cap separately\. Narrow the specification, or read it as a feed, which is paged\./);
    });

    it("names the projected collection whose statement passed the cap", async () => {
        const { pool } = recordingPool(sql => labelCount(sql) === 3 ? 6 : 2);
        const store = new PostgresStore(pool, "public");

        await expect(store.read([site], postsWithComments, 5)).rejects.toThrow(
            /The projected collection "comments" of this read matched more than 5 rows/);
    });

    it("serves a read whose statements each stay under the cap but together pass it", async () => {
        // The case the refusal's wording has to be true of: five posts and
        // five comments is ten rows over two statements, and neither statement
        // passed the cap, so the read is served.
        const { pool } = recordingPool(() => 5);
        const store = new PostgresStore(pool, "public");

        const results = await store.read([site], postsWithComments, 5);

        expect(results).toHaveLength(5);
    });
});
