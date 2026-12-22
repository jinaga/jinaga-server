import { FactRecord } from "jinaga";
import { Pool } from "pg";

import { PostgresStore } from "../../src/index";

// The statement that inserts a batch resolved every predecessor and ancestor
// reference by joining its VALUES list to `inserted_fact UNION ALL fact`. With
// two or more references the planner hash-joined that list to the union and
// scanned all of `fact`, once for the edges and once for the ancestors, under
// the save lock. A save of a fact with two predecessors (a comment, or a title
// with a prior) then cost time linear in the size of the store: about 50 ms of
// Postgres CPU against 100k facts, where a save with one predecessor cost 1.6.
//
// The save had already found those predecessors' ids, through the
// `(hash, fact_type_id)` index, in the existence check it runs before the
// lock. The statement now takes those ids as parameters and resolves by hash
// only the references to facts of its own batch, against `inserted_fact`. It
// reads `fact` only as the table it inserts into, so no plan it gets can scan
// it.
//
// The pool here is a recording fake: it answers each statement the save sends
// the way PostgreSQL would for a store that holds the predecessors named in
// `existing`, and keeps the insert statement for the assertions. The plans
// themselves, before and after, were measured against a seeded database with
// the load harness.

const user: FactRecord = {
    type: "Jinaga.User",
    hash: "user-hash",
    fields: { publicKey: "---user---" },
    predecessors: {}
};

const post: FactRecord = {
    type: "Blog.Post",
    hash: "post-hash",
    fields: { createdAt: "2026-12-01T00:00:00.000Z" },
    predecessors: {}
};

const comment: FactRecord = {
    type: "Blog.Post.Comment",
    hash: "comment-hash",
    fields: { text: "first" },
    predecessors: {
        post: { type: post.type, hash: post.hash },
        author: { type: user.type, hash: user.hash }
    }
};

// Distinctive ids, so that no type id, role id or ordinal can stand in for one.
const userFactId = 70001;
const postFactId = 70002;

const factTypeIds = new Map<string, number>([
    ["Jinaga.User", 1],
    ["Blog.Post", 2],
    ["Blog.Post.Comment", 3]
]);

interface Statement {
    sql: string;
    parameters: any[];
}

type Existing = { fact: FactRecord, factId: number }[];

// `existing` answers the existence check the save makes before its lock.
// `committedSince` adds the facts another save commits while this one waits
// for the lock, which every later lookup sees.
function recordingPool(existing: Existing, inserted: FactRecord[], committedSince: Existing = []) {
    const statements: Statement[] = [];
    let factLookups = 0;
    let nextFactId = 80001;
    const client = {
        async query(sql: string, parameters: any[] = []) {
            statements.push({ sql, parameters });
            if (/FROM public\.fact_type WHERE name=ANY/.test(sql)) {
                const names: string[] = parameters[0];
                return { rows: names.map(name => ({ name, fact_type_id: factTypeIds.get(name) })) };
            }
            if (/FROM public\.role JOIN \(VALUES/.test(sql)) {
                const rows = [];
                for (let i = 0; i < parameters.length; i += 2) {
                    rows.push({ name: parameters[i], defining_fact_type_id: parameters[i + 1], role_id: 100 + i / 2 });
                }
                return { rows };
            }
            if (/^SELECT fact_id, fact\.fact_type_id, fact\.hash FROM public\.fact JOIN \(VALUES/.test(sql)) {
                const visible = factLookups++ === 0 ? existing : [...existing, ...committedSince];
                const asked = new Set<string>();
                for (let i = 0; i < parameters.length; i += 2) {
                    asked.add(`${parameters[i + 1]}:${parameters[i]}`);
                }
                return {
                    rows: visible.filter(e => asked.has(`${factTypeIds.get(e.fact.type)}:${e.fact.hash}`)).map(e => ({ fact_id: e.factId, fact_type_id: factTypeIds.get(e.fact.type), hash: e.fact.hash }))
                };
            }
            if (/^WITH new_fact AS/.test(sql)) {
                return {
                    rows: inserted.map(f => ({ fact_id: nextFactId++, fact_type_id: factTypeIds.get(f.type), hash: f.hash }))
                };
            }
            return { rows: [], rowCount: 0 };
        },
        release() { }
    };
    const pool = { async connect() { return client; } } as unknown as Pool;
    return { pool, statements };
}

function insertStatement(statements: Statement[]): Statement {
    const inserts = statements.filter(s => /^WITH new_fact AS/.test(s.sql));
    expect(inserts).toHaveLength(1);
    return inserts[0];
}

// Every mention of the `fact` table itself, not of `fact_type` or of a column.
function factTableMentions(sql: string): string[] {
    return sql.match(/public\.fact\b(?!_)/g) ?? [];
}

describe("PostgresStore.save resolves predecessors before it inserts", () => {
    it("passes the ids of existing predecessors to the insert", async () => {
        const { pool, statements } = recordingPool(
            [{ fact: post, factId: postFactId }, { fact: user, factId: userFactId }],
            [comment]);
        const store = new PostgresStore(pool, "public");

        const saved = await store.save([{ fact: comment, signatures: [] }]);

        expect(saved.map(e => e.fact.hash)).toEqual([comment.hash]);
        const insert = insertStatement(statements);
        // Once per edge and once per ancestor: the comment has two of each.
        expect(insert.parameters.filter(p => p === postFactId)).toHaveLength(2);
        expect(insert.parameters.filter(p => p === userFactId)).toHaveLength(2);
    });

    it("reads the fact table only as the table it inserts into", async () => {
        const { pool, statements } = recordingPool(
            [{ fact: post, factId: postFactId }, { fact: user, factId: userFactId }],
            [comment]);
        const store = new PostgresStore(pool, "public");

        await store.save([{ fact: comment, signatures: [] }]);

        expect(factTableMentions(insertStatement(statements).sql)).toEqual(["public.fact"]);
        expect(insertStatement(statements).sql).toMatch(/INSERT INTO public\.fact \(/);
    });

    it("resolves a predecessor saved in the same batch by hash, and an existing one by id", async () => {
        // The post is new, so its id is not known until the statement inserts
        // it; the author already exists.
        const { pool, statements } = recordingPool(
            [{ fact: user, factId: userFactId }],
            [post, comment]);
        const store = new PostgresStore(pool, "public");

        await store.save([{ fact: post, signatures: [] }, { fact: comment, signatures: [] }]);

        const insert = insertStatement(statements);
        expect(insert.parameters.filter(p => p === userFactId)).toHaveLength(2);
        expect(insert.parameters).not.toContain(postFactId);
        expect(factTableMentions(insert.sql)).toEqual(["public.fact"]);
    });

    it("finds a predecessor that another save committed while this one waited for the lock", async () => {
        // The existence check runs before the lock and does not see the post.
        // Before the ids were passed in, the insert matched predecessors in
        // `fact` itself, after the lock, and found it; it must still.
        const { pool, statements } = recordingPool(
            [{ fact: user, factId: userFactId }],
            [comment],
            [{ fact: post, factId: postFactId }]);
        const store = new PostgresStore(pool, "public");

        await store.save([{ fact: comment, signatures: [] }]);

        const statementsAfterLock = statements.slice(statements.findIndex(s => /pg_advisory_xact_lock/.test(s.sql)));
        expect(statementsAfterLock.some(s => /^SELECT fact_id, fact\.fact_type_id, fact\.hash FROM public\.fact/.test(s.sql))).toBe(true);
        const insert = insertStatement(statements);
        expect(insert.parameters.filter(p => p === postFactId)).toHaveLength(2);
        expect(insert.parameters.filter(p => p === userFactId)).toHaveLength(2);
    });

    it("looks nothing up again when every predecessor was found before the lock", async () => {
        const { pool, statements } = recordingPool(
            [{ fact: post, factId: postFactId }, { fact: user, factId: userFactId }],
            [comment]);
        const store = new PostgresStore(pool, "public");

        await store.save([{ fact: comment, signatures: [] }]);

        const lookups = statements.filter(s => /^SELECT fact_id, fact\.fact_type_id, fact\.hash FROM public\.fact/.test(s.sql));
        expect(lookups).toHaveLength(1);
    });
});
