const { Pool } = require('pg');
const { buildModel, dehydrateFact, User } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');

// Issue #203. A save takes its fact ids in commit order.
//
// `fact.fact_id` is a SERIAL, assigned when a save inserts rather than when it
// commits, and a feed tuple's position is its fact ids. Two saves at
// READ COMMITTED could therefore commit out of id order, and the fact holding
// the lower id would land behind a bookmark a reader had already passed. It
// would never be delivered to that reader again.
//
// Each test here holds one save open after it has taken the save lock and its
// fact id, and runs a second save against it. The save is held inside
// PostgreSQL: a blocker transaction first inserts the same fact row and keeps
// it uncommitted, so the save's own insert waits on `ux_fact` for the blocker
// to end. Releasing the hold rolls the blocker back, and the save's insert goes
// on. The hold is fixed by which row the insert waits on, not by any interval,
// so each test takes the same path on every run. The test user is NOSUPERUSER
// and holds only SELECT, INSERT and DELETE on `public.fact`
// (`integration-test/postgres/2-grant.sh`), so it can install no trigger.
//
// The save cannot be held from this process instead, between two of its
// statements: the lock, the insert and the commit are one call, so no
// statement of the save is sent while it holds the lock. The last describe
// below shows that.

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

const pool = new Pool({
    connectionString
});
// The backends of this file's pool. Other files run beside this one and save
// to the same schema, so their saves wait for the same lock; a wait for this
// file's saves counts only these.
const filePids = new Set();
pool.on('connect', client => filePids.add(client.processID));

// Every held save is released and awaited after each test, so that a failing
// assertion cannot strand an open transaction and its pooled client.
let gates = [];
let saves = [];

afterEach(async () => {
    await Promise.all(gates.map(release => release()));
    gates = [];
    await Promise.allSettled(saves);
    saves = [];
});

afterAll(async () => {
    await pool.end();
});

// Each run uses its own type names, so one run's facts are not another's.
const suffix = Math.random().toString(36).slice(2, 10);
const tenantType = `SCO${suffix}.Tenant`;
const answerType = `SCO${suffix}.Answer`;
const nodeType = `SCO${suffix}.Node`;
const linkType = `SCO${suffix}.Link`;

class Tenant {
    constructor(creator, identifier) {
        this.type = tenantType;
        this.creator = creator;
        this.identifier = identifier;
    }
}
Tenant.Type = tenantType;

class Answer {
    constructor(tenant, text) {
        this.type = answerType;
        this.tenant = tenant;
        this.text = text;
    }
}
Answer.Type = answerType;

const model = buildModel(b => b
    .type(User)
    .type(Tenant, m => m.predecessor("creator", User))
    .type(Answer, m => m.predecessor("tenant", Tenant))
);

// One label, so a tuple's position is the answer's own fact id.
const answersFeed = model.given(Tenant).match((tenant, facts) =>
    facts.ofType(Answer)
        .join(answer => answer.tenant, tenant)
).specification;

function envelopesOf(fact) {
    return dehydrateFact(fact).map(record => ({ fact: record, signatures: [] }));
}

function referenceOf(fact) {
    const records = dehydrateFact(fact);
    const record = records[records.length - 1];
    return { type: record.type, hash: record.hash };
}

// The call that takes the save lock and inserts a save's facts.
function isFactInsert(text) {
    return text.includes('jinaga_insert_under_save_lock');
}

// A pool whose clients call `before` with each statement's text just before
// running it. `before` may await, or throw, which fails the statement.
function hookedPool(before) {
    return {
        connect: async () => {
            const client = await pool.connect();
            const query = client.query;
            const release = client.release;
            client.query = async function (text, ...rest) {
                if (typeof text === 'string') {
                    await before(text);
                }
                return query.call(client, text, ...rest);
            };
            client.release = function (...args) {
                // Restore the pooled client before it goes back to the pool.
                delete client.query;
                delete client.release;
                return release.call(client, ...args);
            };
            return client;
        }
    };
}

// The backend whose statement waits on a lock `pid` holds, once there is one.
// pg_stat_activity announces no event, so this polls it. A `save` that
// settles first never waited, and fails the test with what it settled to.
async function blockedBy(pid, save) {
    let settled = null;
    save.then(value => { settled = { value }; }, error => { settled = { error }; });
    for (;;) {
        const { rows } = await pool.query(
            `SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))`, [pid]);
        if (rows.length > 0) {
            return rows[0].pid;
        }
        if (settled) {
            throw settled.error ?? new Error(`The save finished without waiting: ${JSON.stringify(settled.value)}`);
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

// Start a save of `envelopes`, and hold it inside PostgreSQL
// once it has taken the save lock and its last fact's id, before it commits.
// Resolves once it is holding, to the save, the pid of the backend running
// it, and the function that lets it go on.
async function startHeldSave(envelopes) {
    const record = envelopes[envelopes.length - 1].fact;
    // The type is committed first, so the save finds it and does not wait on
    // the blocker for it before it reaches the lock.
    await pool.query(
        `INSERT INTO public.fact_type (name) VALUES ($1) ON CONFLICT DO NOTHING`, [record.type]);
    const blocker = await pool.connect();
    let released = false;
    const release = async () => {
        if (!released) {
            released = true;
            await blocker.query('ROLLBACK');
            blocker.release();
        }
    };
    gates.push(release);
    const { rows: [{ pid: blockerPid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
    await blocker.query('BEGIN');
    await blocker.query(
        `INSERT INTO public.fact (hash, fact_type_id, data)
         SELECT $1, fact_type_id, '{}'::jsonb FROM public.fact_type WHERE name = $2`,
        [record.hash, record.type]);
    const save = new PostgresStore(pool, 'public').save(envelopes);
    saves.push(save);
    const savePid = await blockedBy(blockerPid, save);
    return { save, savePid, release };
}

function track(save) {
    saves.push(save);
    return save;
}

// Resolves to "settled" if `promise` settles within `ms`, else "pending".
function within(promise, ms) {
    let timer;
    const settled = promise.then(() => "settled", () => "settled");
    return Promise.race([
        settled,
        new Promise(resolve => { timer = setTimeout(() => resolve("pending"), ms); })
    ]).finally(() => clearTimeout(timer));
}

// The number of this file's backends waiting for an advisory lock.
// `PostgresStore.save` holds the only advisory lock this codebase takes, so on
// a build without it this is always zero and the wait below can only end by
// the save finishing. Another file's save waiting for the lock is not this
// file's save parked on it, so only this file's backends count.
async function advisoryWaiters() {
    const { rows } = await pool.query(
        `SELECT count(*)::int AS waiting
         FROM pg_locks
         WHERE locktype = 'advisory' AND NOT granted AND pid = ANY($1::int[])`, [[...filePids]]);
    return rows[0].waiting;
}

// Wait until `save` has either finished or parked waiting for the save lock,
// and say which. Neither branch is a timeout, so the phase that follows starts
// from a known state on both builds: without the lock a save can only finish,
// and with it a save contending for a held lock can only park.
async function settledOrBlocked(save) {
    let settled = false;
    const mark = () => { settled = true; };
    save.then(mark, mark);
    for (;;) {
        // Give the save a turn, then look, so a save that finishes without
        // ever contending is seen as settled rather than as blocked.
        await new Promise(resolve => setImmediate(resolve));
        if (settled) {
            return "settled";
        }
        if (await advisoryWaiters() > 0) {
            return "blocked";
        }
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

async function factIdOf(reference) {
    const { rows } = await pool.query(
        `SELECT f.fact_id
         FROM public.fact f
         JOIN public.fact_type t ON t.fact_type_id = f.fact_type_id
         WHERE f.hash = $1 AND t.name = $2`,
        [reference.hash, reference.type]);
    return rows.length > 0 ? rows[0].fact_id : null;
}

// Page the feed from `bookmark` until it yields nothing, keeping the bookmark
// across pages the way a client with durable storage does.
async function drain(store, start, bookmark) {
    const hashes = [];
    for (;;) {
        const feed = await store.feed(answersFeed, start, bookmark);
        if (feed.tuples.length === 0) {
            return { hashes, bookmark };
        }
        for (const tuple of feed.tuples) {
            hashes.push(tuple.facts[tuple.facts.length - 1].hash);
        }
        bookmark = feed.bookmark;
    }
}

describe("PostgresStore save assigns fact ids in commit order", () => {
    const writer = new PostgresStore(pool, 'public');
    let tenant, start;

    beforeEach(async () => {
        const id = Math.random().toString(36).slice(2, 10);
        const user = new User(`PUBLIC KEY ${suffix} ${id}`);
        tenant = new Tenant(user, id);
        start = [referenceOf(tenant)];
        // One answer exists first, so the types and roles the later saves need
        // are already known and the reader starts from a real bookmark.
        await writer.save(envelopesOf(new Answer(tenant, "seed")));
    });

    // Criterion 1.
    it("gives the second of two concurrent saves the higher fact id", async () => {
        const first = new Answer(tenant, "first");
        const second = new Answer(tenant, "second");

        const held = await startHeldSave(envelopesOf(first));

        // The second save cannot take an id while the first one holds its own,
        // so it parks on the lock rather than running to completion. On main
        // there is no lock to park on and this reads "settled".
        const secondSave = track(writer.save(envelopesOf(second)));
        expect(await settledOrBlocked(secondSave)).toBe("blocked");

        await held.release();
        await held.save;
        await secondSave;

        const firstId = await factIdOf(referenceOf(first));
        const secondId = await factIdOf(referenceOf(second));
        expect(firstId).not.toBeNull();
        expect(secondId).not.toBeNull();
        expect(secondId).toBeGreaterThan(firstId);
    });

    // Criterion 2. This is the one that fails on main: there the second save
    // commits first, the reader's bookmark passes the first save's lower id,
    // and the first fact is never delivered to that reader.
    it("delivers both facts to a reader that keeps its bookmark across the commits", async () => {
        const first = new Answer(tenant, "first");
        const second = new Answer(tenant, "second");

        let { bookmark } = await drain(writer, start, "");

        const held = await startHeldSave(envelopesOf(first));
        const secondSave = track(writer.save(envelopesOf(second)));

        // Do not read until the second save has gone as far as it can. On main
        // that is a commit, which is the interleaving this criterion is about:
        // reading before it would let the reader see nothing, keep the seed
        // bookmark, and then receive both facts after the release, passing for
        // the wrong reason. On this branch it is parked on the lock instead.
        await settledOrBlocked(secondSave);

        // Read between the commits, keeping the bookmark.
        const between = await drain(writer, start, bookmark);
        bookmark = between.bookmark;

        await held.release();
        await held.save;
        await secondSave;

        // Read again from the bookmark the reader kept.
        const after = await drain(writer, start, bookmark);

        const received = [...between.hashes, ...after.hashes];
        expect(received).toContain(referenceOf(first).hash);
        expect(received).toContain(referenceOf(second).hash);
    });

    // Criterion 3.
    it("lets the next save proceed after one rolls back", async () => {
        // Cancel the held save's statement: its transaction rolls back while
        // it holds the lock and an id.
        const held = await startHeldSave(envelopesOf(new Answer(tenant, "rolled back")));
        await pool.query('SELECT pg_cancel_backend($1)', [held.savePid]);
        await expect(held.save).rejects.toThrow(/cancel/);
        await held.release();

        // The lock is transaction-scoped, so the rollback released it.
        const next = new Answer(tenant, "after the rollback");
        expect(await within(track(writer.save(envelopesOf(next))), 5000)).toBe("settled");
        expect(await factIdOf(referenceOf(next))).not.toBeNull();
    });
});

// Issue #252. The lock is taken immediately before the fact insert, and keyed
// by schema, so it serializes only the work that assigns a fact id.
//
// The instrument is the one above: a held save has taken its fact id and holds
// the lock. What differs here is what the second save is. Each
// of the first two cases is a save that #244's version made wait and this one
// does not, so each reads "pending" on that version. The third is the race the
// change opens, between a save's existence check and its lock, and it must
// hold on both versions.
describe("PostgresStore takes the save lock only when it will insert", () => {
    const writer = new PostgresStore(pool, 'public');
    let tenant;

    beforeEach(async () => {
        const id = Math.random().toString(36).slice(2, 10);
        const user = new User(`PUBLIC KEY ${suffix} ${id}`);
        tenant = new Tenant(user, id);
        // The types and roles the later saves need are already known, so no
        // save below is the one that first inserts them.
        await writer.save(envelopesOf(new Answer(tenant, "seed")));
    });

    // Criterion 2.
    it("completes a save whose facts all exist while another save holds the lock", async () => {
        const existing = new Answer(tenant, "saved before the hold");
        await writer.save(envelopesOf(existing));

        const held = await startHeldSave(envelopesOf(new Answer(tenant, "holding")));

        // This save inserts nothing, so it assigns no fact id and has nothing
        // to order against the save that is holding. It never reaches the lock.
        const again = track(writer.save(envelopesOf(existing)));
        expect(await within(again, 5000)).toBe("settled");
        expect(await again).toEqual([]);

        await held.release();
        await held.save;
    });

    // Criterion 3.
    it("completes a save to another schema while this schema's lock is held", async () => {
        const held = await startHeldSave(envelopesOf(new Answer(tenant, "holding public")));

        // The `alt` schema has its own fact_id sequence
        // (integration-test/postgres/3-alt-schema.sh), so the lock that puts
        // public's ids in commit order says nothing about alt's.
        const elsewhere = new Answer(tenant, "saved to another schema");
        const other = new PostgresStore(pool, 'alt');
        const otherSave = track(other.save(envelopesOf(elsewhere)));
        expect(await within(otherSave, 5000)).toBe("settled");
        await otherSave;

        const reference = referenceOf(elsewhere);
        const { rows } = await pool.query(
            `SELECT f.fact_id
             FROM alt.fact f
             JOIN alt.fact_type t ON t.fact_type_id = f.fact_type_id
             WHERE f.hash = $1 AND t.name = $2`,
            [reference.hash, reference.type]);
        expect(rows.length).toBe(1);

        await held.release();
        await held.save;
    });

    // Criterion 4. This one must hold on #244's version too. There the second
    // save's existence check runs after the release, under the lock, and finds
    // the fact. Here it runs before the lock and finds nothing, so the insert
    // is what has to tolerate the fact already being there.
    it("stores the fact once when two concurrent saves insert the same new fact", async () => {
        const same = new Answer(tenant, "saved twice at once");
        const reference = referenceOf(same);

        const held = await startHeldSave(envelopesOf(same));

        // The holding save has not committed, so nothing the second save can
        // read says the fact exists. It parks on the lock on both versions.
        const second = track(writer.save(envelopesOf(same)));
        expect(await settledOrBlocked(second)).toBe("blocked");

        await held.release();
        const heldEnvelopes = await held.save;
        const secondEnvelopes = await second;

        // Both saves succeed, and exactly one of them reports the fact as new.
        const reported = [...heldEnvelopes, ...secondEnvelopes]
            .filter(envelope => envelope.fact.hash === reference.hash);
        expect(reported.length).toBe(1);

        const { rows } = await pool.query(
            `SELECT f.fact_id
             FROM public.fact f
             JOIN public.fact_type t ON t.fact_type_id = f.fact_type_id
             WHERE f.hash = $1 AND t.name = $2`,
            [reference.hash, reference.type]);
        expect(rows.length).toBe(1);
    });

    // Raised in review of this change. The schema reaches every other
    // statement as an unquoted identifier, which PostgreSQL folds to lower
    // case, so `PUBLIC` and `public` name one schema and one `fact_id`
    // sequence. Keying the lock off the raw argument gave them two keys and
    // let them assign ids at the same time, which is the state the lock
    // exists to prevent.
    it("serializes two stores that spell the same schema differently", async () => {
        const held = await startHeldSave(envelopesOf(new Answer(tenant, "holding public")));

        // Same tables, same sequence, so this save has to wait.
        const shouting = new PostgresStore(pool, 'PUBLIC');
        const save = track(shouting.save(envelopesOf(new Answer(tenant, "saved as PUBLIC"))));
        expect(await settledOrBlocked(save)).toBe("blocked");

        await held.release();
        await held.save;
        await save;
    });

    // Raised in review of this change. `storeRoles` now runs before the lock,
    // and it was given a shallow copy of the store's role map. `addRole`
    // mutates the inner map it finds, and a shallow copy shares those, so a
    // role id assigned by a transaction that then rolled back stayed in the
    // store's own map. The next save through that store read it from the
    // cache, skipped the insert, and pointed an edge at a role_id no
    // committed row carried, which `edge.fk_role_id` rejects with 23503, a
    // code `ConnectionFactory` does not retry.
    //
    // Reaching it takes a fact type that gains a SECOND role after its first
    // has committed, because the shallow copy only shares an inner map that
    // already exists. The model classes cannot express that, so these are
    // raw fact records, as in `postgres-duplicates.test.js`.
    //
    // Since the save lock and the insert became one call, `storeRoles`
    // commits its insert on its own, so the role outlives the failed save.
    // What this still requires is that the store is left able to save.
    it("does not keep a role id from a save that rolled back", async () => {
        const id = Math.random().toString(36).slice(2, 10);
        const node = hash => ({ type: nodeType, hash, fields: {}, predecessors: {} });
        const link = (hash, role, predecessor) => ({
            type: linkType,
            hash,
            fields: {},
            predecessors: { [role]: { type: nodeType, hash: predecessor.hash } }
        });
        const envelopesFor = facts => facts.map(fact => ({ fact, signatures: [] }));

        let failNextFactInsert = false;
        const failing = hookedPool(async text => {
            if (isFactInsert(text) && failNextFactInsert) {
                failNextFactInsert = false;
                throw new Error("insert failed for the test");
            }
        });
        // One store for all three saves, so each one sees what the last left
        // in the store's role map.
        const store = new PostgresStore(failing, 'public');

        // Commits the Link fact type and its first role, so the store's map
        // holds an inner map for that type.
        const first = node(`node-first-${id}`);
        await track(store.save(envelopesFor([first, link(`link-first-${id}`, "first", first)])));

        // Inserts a second role on that same type, then rolls back.
        failNextFactInsert = true;
        const rolled = node(`node-rolled-${id}`);
        await expect(store.save(envelopesFor([rolled, link(`link-rolled-${id}`, "second", rolled)])))
            .rejects.toThrow("insert failed for the test");
        expect(failNextFactInsert).toBe(false);

        // That role's id was never committed, so this save has to insert it
        // rather than read it back out of the store.
        const after = node(`node-after-${id}`);
        const kept = link(`link-after-${id}`, "second", after);
        await track(store.save(envelopesFor([after, kept])));
        expect(await factIdOf({ type: kept.type, hash: kept.hash })).not.toBeNull();
    });
});

// A save held the save lock from its lock statement to its COMMIT, across two
// round trips to this process. While this process's event loop was busy (with
// readers answered from the watermark cache, say), the backend sat idle in its
// transaction holding the lock, and every other save queued behind it.
//
// The instrument stands in for a busy event loop: it stops reading the
// saving client's socket right after each statement is sent, so the save
// cannot see the answer or send its next statement. While it is stopped, and
// once the backend has finished the statement, it reads from PostgreSQL
// whether that backend holds the save lock, and runs a second save.
describe("PostgresStore holds the save lock only while PostgreSQL works", () => {
    const writer = new PostgresStore(pool, 'public');
    let tenant;

    beforeEach(async () => {
        const id = Math.random().toString(36).slice(2, 10);
        const user = new User(`PUBLIC KEY ${suffix} ${id}`);
        tenant = new Tenant(user, id);
        await writer.save(envelopesOf(new Answer(tenant, "seed")));
    });

    // When backend `pid` started its last statement, or null if it has run
    // none. As text, so that the microseconds survive the round trip.
    async function queryStart(pid) {
        const { rows: [{ started }] } = await pool.query(
            `SELECT query_start::text AS started FROM pg_stat_activity WHERE pid = $1`, [pid]);
        return started;
    }

    // Whether backend `pid` has finished the statement it started after
    // `before` (its last statement's start, from `queryStart`) and waits for
    // its client, and whether it then holds the save lock.
    //
    // Until the backend has read the new statement from its socket,
    // pg_stat_activity still shows it idle after the one before. The state
    // alone would answer before the statement had run, and the lock read
    // that follows could land while it runs. So the backend must also show a
    // later start than `before`: `query_start` only moves forward, and moves
    // when a statement starts.
    async function waitingForClient(pid, before) {
        for (;;) {
            const { rows: [activity] } = await pool.query(
                `SELECT state, query_start IS DISTINCT FROM $2::timestamptz AS started
                 FROM pg_stat_activity WHERE pid = $1`, [pid, before]);
            if (activity.started && activity.state !== 'active') {
                const { rows: [{ holding }] } = await pool.query(
                    `SELECT count(*)::int AS holding FROM pg_locks
                     WHERE pid = $1 AND locktype = 'advisory' AND granted AND classid::bigint = 1263186513`,
                    [pid]);
                return holding > 0;
            }
            // pg_stat_activity announces no event, so this polls it.
            await new Promise(resolve => setTimeout(resolve, 5));
        }
    }

    // Like `settledOrBlocked`, but blocked only by backend `pid`, so that a
    // save another test file runs concurrently cannot be mistaken for it.
    async function settledOrBlockedBy(save, pid) {
        let settled = false;
        const mark = () => { settled = true; };
        save.then(mark, mark);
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

    it("completes another save while the saving client is not reading", async () => {
        const stops = [];
        const stalling = {
            connect: async () => {
                const client = await pool.connect();
                const query = client.query;
                const release = client.release;
                client.query = function (text, ...rest) {
                    if (typeof text !== 'string') {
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
                            const holdsLock = await waitingForClient(client.processID, before);
                            const other = track(writer.save(envelopesOf(new Answer(tenant, `while stopped ${stops.length}`))));
                            const otherSave = await settledOrBlockedBy(other, client.processID);
                            stops.push({ statement: text.trim().split(/\s+/).slice(0, 4).join(' '), holdsLock, otherSave });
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

        const saved = await new PostgresStore(stalling, 'public')
            .save(envelopesOf(new Answer(tenant, "saved by a stalled client")));
        expect(saved.length).toBe(1);

        expect(stops.length).toBeGreaterThan(0);
        expect(stops.filter(stop => stop.holdsLock || stop.otherSave !== "settled")).toEqual([]);
    });
});
