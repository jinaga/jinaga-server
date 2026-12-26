import {
    buildFeeds,
    dehydrateReference,
    DistributionEngine,
    DistributionRules,
    MemoryStore,
    ReferencesByName,
    SpecificationParser,
    Storage
} from "jinaga";
import { Pool } from "pg";

import { PostgresStore } from "../../src/index";
import { NotifyingStore, StoreObservableSource } from "../../src/notifying-store";

// `DistributionEngine` checks whether a rule names one reader by asking the
// store for the solutions of the rule's user query and testing whether there
// are any. `PostgresStore.read` answers with `BEGIN`, the query, a load of the
// facts the query projects when there are any, and `COMMIT`. The check runs
// for each rule asked, on every `POST /feeds`, every feed page and every
// `/read`, so those statements are most of what a crowd opening at once sends
// PostgreSQL (#403).
//
// jinaga 8.0.0 lets a store answer the yes-or-no question directly: the engine
// calls the store's optional `exists(start, specification)` when it is there
// and `read` when it is not. These tests state which statements each path
// sends, and that the method reaches the engine through the store the server
// actually hands it, which is a `NotifyingStore` around the `PostgresStore`.
//
// The pool is a recording fake, as in `readRowCapSpec.ts`: it answers the type
// and role lookups, answers the new statement with a row as PostgreSQL does,
// and keeps every statement for the assertions.

const factTypeIds = new Map<string, number>([
    ["Blog.Site", 1],
    ["Blog.Post", 2],
    ["Blog.Reader", 3],
    ["Jinaga.User", 4]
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

// A site's posts, shared with the site's readers. The user query traverses
// from the site to a `Blog.Reader` and on to the user it names, so it is not
// an identity specification and the engine has to ask the store about it.
const distributionRules = DistributionRules.loadFromDescription(`distribution {
    share (site: Blog.Site) {
        post: Blog.Post [
            post->site: Blog.Site = site
        ]
    } => post
    with (site: Blog.Site) {
        reader: Blog.Reader [
            reader->site: Blog.Site = site
        ]
        u: Jinaga.User [
            u = reader->user: Jinaga.User
        ]
    } => u
}
`);

// The target the reader asks for: the same feed the rule shares.
const postsOfSite = parseSpecification(`
    (site: Blog.Site) {
        post: Blog.Post [
            post->site: Blog.Site = site
        ]
    } => post`);

const site = dehydrateReference({ type: "Blog.Site" });
const reader = dehydrateReference({ type: "Jinaga.User" });
const namedStart: ReferencesByName = { site };

/** The result queries a read sends, as distinct from its lookups. */
function resultStatements(statements: Statement[]): Statement[] {
    return statements.filter(s => /^SELECT f\d+\.hash as hash\d+/.test(s.sql));
}

function existsStatements(statements: Statement[]): Statement[] {
    return statements.filter(s => /^SELECT EXISTS \(/.test(s.sql));
}

/**
 * A pool that answers the lookups and the queries a distribution check sends.
 *
 * `rowsPerResultStatement` is how many rows each result query returns, which
 * is what decides whether `read` finds the reader. `existsAnswer` is what the
 * `SELECT EXISTS` returns, in the column that statement names.
 */
function recordingPool(rowsPerResultStatement: number, existsAnswer: boolean) {
    const statements: Statement[] = [];
    const client = {
        async query(sql: string, parameters: any[] = []) {
            statements.push({ sql, parameters });
            if (/FROM public\.fact_type WHERE name=ANY/.test(sql)) {
                const names: string[] = parameters[0];
                // Only a type some fact has had is in the table, so a name the
                // map does not hold comes back absent rather than as a row.
                return { rows: names.filter(name => factTypeIds.has(name))
                    .map(name => ({ name, fact_type_id: factTypeIds.get(name) })) };
            }
            if (/FROM public\.role JOIN unnest\(\$1::text\[\], \$2::integer\[\]\)/.test(sql)) {
                const [names, typeIds]: [string[], number[]] = parameters as any;
                return { rows: names.map((name, i) => ({ name, defining_fact_type_id: typeIds[i], role_id: 100 + i })) };
            }
            if (/^SELECT EXISTS \(/.test(sql)) {
                return { rows: [{ answer: existsAnswer }] };
            }
            if (/^SELECT f\d+\.hash as hash\d+/.test(sql)) {
                const indexes = Array.from(sql.matchAll(/f(\d+)\.hash as hash\d+/g), m => Number(m[1]));
                const last = Math.max(...indexes);
                const rows = Array.from({ length: rowsPerResultStatement }, (_, r) => indexes.reduce((row, index) => ({
                    ...row,
                    [`hash${index}`]: index === last ? `hash-${index}-${r}` : `hash-${index}`,
                    [`id${index}`]: index === last ? index * 1000 + r : index * 1000,
                    [`data${index}`]: { fields: {}, predecessors: {} },
                    [`timestamp${index}`]: "2026-12-01T00:00:00.000Z"
                }), {} as any));
                return { rows };
            }
            // BEGIN, COMMIT, ROLLBACK, and the load of the projected facts.
            return { rows: [], rowCount: 0 };
        },
        release() { }
    };
    const pool = { async connect() { return client; } } as unknown as Pool;
    return { pool, statements };
}

function engineOver(pool: Pool) {
    const inner = new PostgresStore(pool, "public");
    const source = new StoreObservableSource(inner);
    const store = new NotifyingStore(inner, source);
    return new DistributionEngine(distributionRules, store);
}

describe("the statements a distribution check sends", () => {
    it("sends one statement and opens no transaction once the types and roles are known", async () => {
        // Criterion 1. The first check is what loads the maps; the second is
        // the one every later check looks like.
        const { pool, statements } = recordingPool(1, true);
        const engine = engineOver(pool);

        await engine.canDistributeToAll(buildFeeds(postsOfSite), namedStart, reader);
        const afterFirst = statements.length;
        const result = await engine.canDistributeToAll(buildFeeds(postsOfSite), namedStart, reader);

        expect(result.type).toEqual("success");
        const second = statements.slice(afterFirst);
        expect(second).toHaveLength(1);
        expect(second[0].sql).toMatch(/^SELECT EXISTS \(/);
        // No transaction, so no snapshot to take and none to end.
        expect(second.map(s => s.sql)).not.toContain("COMMIT");
        expect(second.filter(s => /^BEGIN/.test(s.sql))).toHaveLength(0);
    });

    it("decides the first check inside the read's transaction and sends no SELECT EXISTS", async () => {
        // Criterion 2. The types and roles are unknown, so the ids are looked
        // up in the same snapshot that runs the query rather than before a
        // statement of their own. An implementation that looked them up first
        // and then sent the statement would send a `SELECT EXISTS` here.
        const { pool, statements } = recordingPool(1, true);
        const engine = engineOver(pool);

        const result = await engine.canDistributeToAll(buildFeeds(postsOfSite), namedStart, reader);

        expect(result.type).toEqual("success");
        expect(existsStatements(statements)).toHaveLength(0);
        expect(statements[0].sql).toEqual("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
        expect(resultStatements(statements)).toHaveLength(1);
        expect(statements.map(s => s.sql)).toContain("COMMIT");
    });

    it("reads the answer the one statement returns", async () => {
        // The statement is what decides the second check, so a database that
        // answers no refuses the reader the first check admitted. Without
        // this, a `SELECT EXISTS` whose answer went unread would admit
        // everyone and still send exactly one statement.
        const { pool, statements } = recordingPool(1, false);
        const engine = engineOver(pool);

        const admitted = await engine.canDistributeToAll(buildFeeds(postsOfSite), namedStart, reader);
        const refused = await engine.canDistributeToAll(buildFeeds(postsOfSite), namedStart, reader);

        expect(admitted.type).toEqual("success");
        expect(refused.type).toEqual("failure");
        expect(existsStatements(statements)).toHaveLength(1);
    });

    it("refuses a reader the query does not name, by the same one statement", async () => {
        // The companion of the admission above: a reader no row names is
        // refused on the `read` path as well, so the two checks of this test
        // agree with each other and the first is not admitting by accident.
        const { pool } = recordingPool(0, false);
        const engine = engineOver(pool);

        const first = await engine.canDistributeToAll(buildFeeds(postsOfSite), namedStart, reader);
        const second = await engine.canDistributeToAll(buildFeeds(postsOfSite), namedStart, reader);

        expect(first.type).toEqual("failure");
        expect(second.type).toEqual("failure");
    });
});

describe("a NotifyingStore's exists", () => {
    it("is absent over a store that does not offer it", async () => {
        // Criterion 4. `DistributionEngine` reads the method off the store and
        // falls back to `read` when it is absent, with no error, so a store
        // that declared it unconditionally would throw instead of falling
        // back.
        const inner = new MemoryStore();
        const store: Storage = new NotifyingStore(inner, new StoreObservableSource(inner));

        expect((inner as Storage).exists).toBeUndefined();
        expect(store.exists).toBeUndefined();
        await store.close();
    });

    it("is present over a store that offers it", async () => {
        // The companion of the absence above, so that the absence is
        // attributable to the inner store and not to the forwarding.
        const { pool } = recordingPool(0, false);
        const inner = new PostgresStore(pool, "public");
        const store: Storage = new NotifyingStore(inner, new StoreObservableSource(inner));

        expect(typeof store.exists).toEqual("function");
    });

    it("admits a member and refuses an outsider over a store without exists", async () => {
        // Criterion 4's behavior, on the fallback path: the verdict is the one
        // it has always been for a store that offers no `exists`.
        const inner = new MemoryStore();
        const store = new NotifyingStore(inner, new StoreObservableSource(inner));
        const engine = new DistributionEngine(distributionRules, store);

        const siteFact = { type: "Blog.Site", hash: site.hash, predecessors: {}, fields: {} };
        const memberFact = { type: "Jinaga.User", hash: "member", predecessors: {}, fields: {} };
        const outsiderFact = { type: "Jinaga.User", hash: "outsider", predecessors: {}, fields: {} };
        const readerFact = {
            type: "Blog.Reader",
            hash: "reader-of-site",
            predecessors: {
                site: { type: siteFact.type, hash: siteFact.hash },
                user: { type: memberFact.type, hash: memberFact.hash }
            },
            fields: {}
        };
        await inner.save([siteFact, memberFact, outsiderFact, readerFact]
            .map(fact => ({ fact, signatures: [] })));

        const feeds = buildFeeds(postsOfSite);
        const start: ReferencesByName = { site: { type: siteFact.type, hash: siteFact.hash } };
        const admitted = await engine.canDistributeToAll(
            feeds, start, { type: memberFact.type, hash: memberFact.hash });
        const refused = await engine.canDistributeToAll(
            feeds, start, { type: outsiderFact.type, hash: outsiderFact.hash });

        expect(admitted.type).toEqual("success");
        expect(refused.type).toEqual("failure");
        await store.close();
    });
});
