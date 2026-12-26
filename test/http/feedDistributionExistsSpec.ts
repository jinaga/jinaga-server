import express from "express";
import { Server } from "http";
import { AddressInfo } from "net";
import { Pool } from "pg";

import { DistributionRules } from "jinaga";

import { JinagaServer, JinagaServerInstance } from "../../src/index";
import { RequestUser } from "../../src/http/router";

// Criterion 3 of #403. `PostgresStore.exists` only reaches `DistributionEngine`
// if the store the server hands the engine offers it, and that store is a
// `NotifyingStore` around the `PostgresStore`. `NotifyingStore` forwards each
// method by name, so a method it does not forward is absent and the engine
// falls back to `read` with no error at all. A unit test of the store alone
// passes either way, which is how the first prototype of this change left the
// deployed server on the old path.
//
// So this exercises the server `JinagaServer.create` builds, over `POST /feeds`,
// and asserts on the statements the pool received. The pool is a recording
// fake: it answers the schema check, the keystore's key lookup, the save's
// lookups -- reporting the reader's user fact as already stored, so no insert
// is answered -- and the distribution check's own lookups and queries.

const SITE_TYPE = "Blog.Site";
const POST_TYPE = "Blog.Post";
const READER_TYPE = "Blog.Reader";

const factTypeIds = new Map<string, number>([
    [SITE_TYPE, 1],
    [POST_TYPE, 2],
    [READER_TYPE, 3],
    ["Jinaga.User", 4],
    ["Jinaga.Device", 5]
]);

const distributionRules = DistributionRules.loadFromDescription(`distribution {
    share (site: ${SITE_TYPE}) {
        post: ${POST_TYPE} [
            post->site: ${SITE_TYPE} = site
        ]
    } => post
    with (site: ${SITE_TYPE}) {
        reader: ${READER_TYPE} [
            reader->site: ${SITE_TYPE} = site
        ]
        u: Jinaga.User [
            u = reader->user: Jinaga.User
        ]
    } => u
}
`);

const siteHash = "ZmSqM0VlHhPHJQHMiLPOK19BVFbXiJDSrvEYc0vlxQOO4QbJ5Ho/AuYQcpBg2Ieu9VvmdkQ4bd4QLrqOiHBMYA==";

const feedsBody = `let site: ${SITE_TYPE} = #${siteHash}

(site: ${SITE_TYPE}) {
    post: ${POST_TYPE} [
        post->site: ${SITE_TYPE} = site
    ]
} => post`;

interface Statement {
    sql: string;
    parameters: any[];
}

/**
 * A pool that answers every statement this request path sends.
 *
 * The reader's user fact is reported as already stored, so the save stops
 * after it looks the facts up and the fake answers no insert. Every result
 * query returns one row, so the first distribution check finds the reader,
 * and the `SELECT EXISTS` answers true, so the second finds them too.
 */
function recordingPool() {
    const statements: Statement[] = [];
    const client = {
        async query(sql: string, parameters: any[] = []) {
            statements.push({ sql, parameters });
            // The schema check `save` awaits: every function present, of the
            // right result type, and executable; every table present.
            if (/to_regprocedure/.test(sql)) {
                return { rows: [{ present: true, returns: true, executable: true }] };
            }
            // This store keeps no feed log, so the only table the check asks
            // about is the feed log's mark, which such a database does not
            // have. Reporting it absent is what a plain schema answers, and it
            // leaves the check with no table to examine.
            if (/to_regclass/.test(sql)) {
                return { rows: [{ present: false }] };
            }
            if (/SELECT current_user AS name/.test(sql)) {
                return { rows: [{ name: "jinaga" }] };
            }
            // The keystore's key pair for this identity. The public key is
            // what the user fact's hash is computed from, so any value gives a
            // well-formed fact; nothing here verifies a signature.
            if (/FROM public\.user WHERE provider = \$1 AND user_identifier = \$2/.test(sql)) {
                return { rows: [{ public_key: "---reader-public-key---", private_key: "---reader-private-key---" }] };
            }
            if (/FROM public\.fact_type WHERE name=ANY/.test(sql)) {
                const names: string[] = parameters[0];
                return { rows: names.filter(name => factTypeIds.has(name))
                    .map(name => ({ name, fact_type_id: factTypeIds.get(name) })) };
            }
            if (/FROM public\.role JOIN unnest\(\$1::text\[\], \$2::integer\[\]\)/.test(sql)) {
                const [names, typeIds]: [string[], number[]] = parameters as any;
                return { rows: names.map((name, i) => ({ name, defining_fact_type_id: typeIds[i], role_id: 100 + i })) };
            }
            // The save's lookup of existing facts. Reporting every reference
            // it asks about as stored leaves the save with nothing to insert.
            if (/SELECT fact_id, fact\.fact_type_id, fact\.hash/.test(sql)) {
                const [hashes, typeIds]: [string[], number[]] = parameters as any;
                return { rows: hashes.map((hash, i) => ({ hash, fact_type_id: typeIds[i], fact_id: 500 + i })) };
            }
            if (/^SELECT EXISTS \(/.test(sql)) {
                return { rows: [{ answer: true }] };
            }
            if (/^SELECT f\d+\.hash as hash\d+/.test(sql)) {
                const indexes = Array.from(sql.matchAll(/f(\d+)\.hash as hash\d+/g), m => Number(m[1]));
                const rows = [indexes.reduce((row, index) => ({
                    ...row,
                    [`hash${index}`]: `hash-${index}`,
                    [`id${index}`]: index * 1000,
                    [`data${index}`]: { fields: {}, predecessors: {} },
                    [`timestamp${index}`]: "2026-12-01T00:00:00.000Z"
                }), {} as any)];
                return { rows };
            }
            return { rows: [], rowCount: 0 };
        },
        release() { }
    };
    const pool = { async connect() { return client; } } as unknown as Pool;
    return { pool, statements };
}

const readerIdentity: RequestUser = { provider: "mock", id: "reader", profile: {} as any };

describe("the distribution check POST /feeds makes", () => {
    let server: Server | undefined;
    let instance: JinagaServerInstance | undefined;

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server!.close(() => resolve()));
            server = undefined;
        }
        if (instance) {
            await instance.close();
            instance = undefined;
        }
    });

    async function start(pool: Pool): Promise<string> {
        // `pgKeystore` is what makes the server build a `DistributionEngine`
        // at all: without a keystore there is no fact that stands for the
        // reader, and `createAuthorization` returns the no-op authorizer.
        instance = JinagaServer.create({
            pgStore: pool,
            pgKeystore: pool,
            distribution: () => distributionRules
        });
        const app = express();
        app.use(express.text());
        app.use((req, _res, next) => {
            (req as any).user = readerIdentity;
            next();
        });
        app.use(instance.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server!.once("listening", () => resolve()));
        return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    }

    async function postFeeds(url: string): Promise<number> {
        const response = await fetch(`${url}/feeds`, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: feedsBody
        });
        return response.status;
    }

    it("reaches PostgresStore.exists once the types are known", async () => {
        const { pool, statements } = recordingPool();
        const url = await start(pool);

        // The first registration is what loads the types and roles, inside the
        // read's transaction. The second is the one every later one looks like.
        expect(await postFeeds(url)).toEqual(200);
        const afterFirst = statements.length;
        expect(await postFeeds(url)).toEqual(200);

        const second = statements.slice(afterFirst);
        expect(second.filter(s => /^SELECT EXISTS \(/.test(s.sql))).toHaveLength(1);
        // The read path is what it replaced, so the second registration's
        // check runs no result query and opens no snapshot of its own.
        expect(second.filter(s => /^SELECT f\d+\.hash as hash\d+/.test(s.sql))).toHaveLength(0);
        expect(second.filter(s => /^BEGIN ISOLATION LEVEL/.test(s.sql))).toHaveLength(0);
    });

    it("sends no SELECT EXISTS on the registration that loads the types", async () => {
        // The companion of the above, and criterion 2 over the real server:
        // the ids are resolved inside the read's snapshot, not by a lookup
        // ahead of a statement of its own.
        const { pool, statements } = recordingPool();
        const url = await start(pool);

        expect(await postFeeds(url)).toEqual(200);

        expect(statements.filter(s => /^SELECT EXISTS \(/.test(s.sql))).toHaveLength(0);
        expect(statements.filter(s => /^SELECT f\d+\.hash as hash\d+/.test(s.sql)).length)
            .toBeGreaterThan(0);
    });
});
