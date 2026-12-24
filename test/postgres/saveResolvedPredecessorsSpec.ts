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
// A reference to a fact of the same batch is now joined to `inserted_fact`
// set-wise. Any other reference is looked up in `fact` by a lateral subquery
// correlated on `(hash, fact_type_id)`, which PostgreSQL runs as a probe of
// the unique index on those columns. The lookup stays inside the insert
// statement, so it sees
// every fact committed before that statement starts, as the join did; and it
// takes no parameters beyond the references themselves, so a batch fits the
// bind-parameter limit exactly as before.
//
// The pool here is a recording fake: it answers each statement the save sends
// the way PostgreSQL would for a store that holds the predecessors named in
// `existing`, and keeps every statement for the assertions. The plans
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

const factTypeIds = new Map<string, number>([
    ["Jinaga.User", 1],
    ["Blog.Post", 2],
    ["Blog.Post.Comment", 3]
]);

interface Statement {
    sql: string;
    parameters: any[];
}

function recordingPool(existing: FactRecord[], inserted: FactRecord[]) {
    const statements: Statement[] = [];
    let nextFactId = 80001;
    const client = {
        async query(sql: string, parameters: any[] = []) {
            statements.push({ sql, parameters });
            if (/to_regprocedure/.test(sql)) {
                // The store's check that the save function is installed.
                return { rows: [{ present: true, returns: true, executable: true }] };
            }
            if (/to_regclass/.test(sql)) {
                // The check for the feed log's mark, which a store with no
                // feed log needs only when the table exists. Here it does not.
                return { rows: [{ present: false }] };
            }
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
                return {
                    rows: existing.map((fact, i) => ({ fact_id: 70001 + i, fact_type_id: factTypeIds.get(fact.type), hash: fact.hash }))
                };
            }
            if (/jinaga_insert_under_save_lock/.test(sql)) {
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

async function saveAndRecord(existing: FactRecord[], batch: FactRecord[]) {
    const { pool, statements } = recordingPool(existing, batch);
    const store = new PostgresStore(pool, "public");
    await store.save(batch.map(fact => ({ fact, signatures: [] })));
    return statements;
}

// The insert runs inside the call that takes the save lock, which passes it
// the statement's text and the one array of values it reads.
function insertStatement(statements: Statement[]): Statement {
    const calls = statements.filter(s => /jinaga_insert_under_save_lock/.test(s.sql));
    expect(calls).toHaveLength(1);
    const [, , sql, parameters] = calls[0].parameters;
    expect(sql).toMatch(/^WITH new_fact AS/);
    return { sql, parameters };
}

// The SQL that follows each mention of the `fact` table itself (not of
// `fact_type`, and not of a column), up to the end of its line.
function factTableReads(sql: string): string[] {
    return Array.from(sql.matchAll(/public\.fact\b(?!_)(.*)$/gm), match => match[1].trim());
}

describe("PostgresStore.save resolves each predecessor by an index lookup", () => {
    it("reads the fact table only as the insert target and in lookups keyed by hash and type", async () => {
        const statements = await saveAndRecord([post, user], [comment]);

        const sql = insertStatement(statements).sql;
        const reads = factTableReads(sql);
        // One insert target, and one lookup for edges and one for ancestors.
        expect(reads).toEqual([
            "(hash, fact_type_id, data)",
            "AS stored_fact",
            "AS stored_fact"
        ]);
        // Each lookup is correlated on the whole unique key, and runs only
        // for a reference the batch does not hold.
        const lookups = Array.from(sql.matchAll(/FROM public\.fact AS stored_fact\s+WHERE batch\.fact_id IS NULL\s+AND stored_fact\.hash = (\w+)\.(\w+)\s+AND stored_fact\.fact_type_id = (\w+)\.(\w+)\s+\) AS stored ON true/g));
        expect(lookups.map(m => m.slice(1).join(" "))).toEqual([
            "new_edge predecessor_hash new_edge predecessor_fact_type_id",
            "new_ancestor ancestor_hash new_ancestor ancestor_fact_type_id"
        ]);
    });

    it("takes the save lock in the call that runs the insert, outside a transaction block", async () => {
        // The lookup is part of the insert, so it sees every predecessor
        // committed before the insert starts, including one another save
        // committed while this one waited for the lock. The post is absent
        // from the existence check, as it is when that other save has not yet
        // committed it, so no answer to that check can stand in for the lookup.
        //
        // The function takes the lock and then runs the insert as a query of
        // its own, so the insert's snapshot follows the lock. No statement
        // opens a transaction block, so the call commits as it completes and
        // no statement of this save is sent while the lock is held.
        const statements = await saveAndRecord([user], [comment]);

        insertStatement(statements);
        expect(statements.filter(s => /pg_advisory_xact_lock/.test(s.sql))).toEqual([]);
        expect(statements.filter(s => /^\s*(BEGIN|START|COMMIT|END|ROLLBACK)\b/i.test(s.sql))).toEqual([]);
        expect(statements[statements.length - 1].sql).toMatch(/jinaga_insert_under_save_lock/);
    });

    it("passes three values per fact, five per edge and four per ancestor", async () => {
        // The values travel as one array parameter, so they are not bound by
        // the 65,535 bind parameters one statement accepts; their count still
        // grows with the square of a chain's length through its ancestors.
        const statements = await saveAndRecord([user], [post, comment]);

        // Facts: post, comment. Edges: comment->post, comment->author.
        // Ancestors: comment->post, comment->author.
        expect(insertStatement(statements).parameters).toHaveLength(2 * 3 + 2 * 5 + 2 * 4);
    });
});
