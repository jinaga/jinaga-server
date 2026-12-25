const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { dehydrateFact, dehydrateReference, Trace } = require('jinaga');
const { defaultTrigger, JinagaServer, PostgresStore } = require('./jinaga-server');

// A database that has not run this version's setup.sql and grant.sql lacks
// what the server's statements need: saves call
// `public.jinaga_insert_under_save_lock`, which the server's role must be able
// to EXECUTE, and a server with feed logs writes the feed log's tables as this
// version shapes them. Each test makes a database of its own, runs the real
// setup.sql and grant.sql in it, takes one of those things away, and requires
// that the server refuse to start and its first save fail, both with an error
// that names what is missing and how to supply it, rather than PostgreSQL's
// own error at the first statement that needs it.

const host = "db";
// const host = "localhost";
const adminConnectionString = `postgresql://postgres:superuser@${host}:5432`;
const appUser = "dev";

// The schema and the grants as they are committed, copied beside the built
// package by run.sh.
const setupSql = fs.readFileSync(path.join(__dirname, 'jinaga-server', 'setup.sql'), 'utf8');
// `:app_user` is a psql variable, which no driver substitutes. The role name
// is this file's own constant.
const grantSql = fs.readFileSync(path.join(__dirname, 'jinaga-server', 'grant.sql'), 'utf8')
    .replace(/:app_user/g, appUser);

const saveFunction = 'public.jinaga_insert_under_save_lock(integer, text, text, text[], bigint, uuid)';

Trace.off();

const adminPool = new Pool({ connectionString: `${adminConnectionString}/postgres`, max: 1 });

afterAll(async () => {
    await adminPool.end();
});

// Each test's database, its admin pool, and every server it created, all
// closed and dropped after it.
let scratch = null;

afterEach(async () => {
    if (scratch === null) {
        return;
    }
    const { name, admin, servers } = scratch;
    scratch = null;
    for (const server of servers) {
        await server.close();
    }
    await admin.end();
    await adminPool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
});

// A pool's `end` resolves once it has asked its clients to close, which can be
// before their backends have gone, and the database's `DROP ... WITH (FORCE)`
// then terminates them. A pool reports that as an error event, which would be
// unhandled: the pool has ended, and there is nothing to report.
function quiet(pool) {
    pool.on('error', () => { });
    return pool;
}

// A new database set up as upgrade.sh sets one up, with `alter` run against
// it afterwards as its owner.
async function scratchDatabase(alter) {
    const name = `schema_check_${Math.random().toString(36).slice(2, 10)}`;
    await adminPool.query(`CREATE DATABASE ${name}`);
    const admin = quiet(new Pool({ connectionString: `${adminConnectionString}/${name}`, max: 1 }));
    scratch = { name, admin, servers: [] };
    await admin.query(setupSql);
    await admin.query(grantSql);
    if (alter) {
        await admin.query(alter);
    }
    return `postgresql://${appUser}:devpw@${host}:5432/${name}`;
}

function server(connectionString, config = {}) {
    const instance = JinagaServer.create({ pgStore: connectionString, ...config });
    scratch.servers.push(instance);
    return instance;
}

function envelopesOf(fact) {
    return dehydrateFact(fact).map(record => ({ fact: record, signatures: [] }));
}

async function firstSave(connectionString, feedLog) {
    const pool = quiet(new Pool({ connectionString, max: 2 }));
    try {
        const store = new PostgresStore(pool, 'public', undefined, feedLog ? defaultTrigger : null);
        return await store.save(envelopesOf({ type: 'SchemaCheck.Thing', id: Math.random().toString(36) }));
    }
    finally {
        await pool.end();
    }
}

// Save a root with two children, then purge, through a store with no feed log,
// every descendant of the root but the trigger, running `alter` as the
// database's owner between the two. Reports the count, or the purge's error,
// and whether the other child is still stored.
async function purgeWithLogOff(connectionString, alter) {
    const pool = quiet(new Pool({ connectionString, max: 2 }));
    try {
        const store = new PostgresStore(pool, 'public', undefined, null);
        const root = { type: 'SchemaCheck.Root', id: Math.random().toString(36) };
        const trigger = { type: 'SchemaCheck.Child', root, name: 'trigger' };
        const child = { type: 'SchemaCheck.Child', root, name: 'purged' };
        await store.save([...envelopesOf(trigger), ...envelopesOf(child)]);
        if (alter) {
            await scratch.admin.query(alter);
        }
        let count = null;
        let error = null;
        try {
            count = await store.purgeDescendants(dehydrateReference(root), [dehydrateReference(trigger)]);
        }
        catch (e) {
            error = e.message;
        }
        const childRef = dehydrateReference(child);
        const { rows } = await pool.query(
            `SELECT 1 FROM public.fact f JOIN public.fact_type t ON t.fact_type_id = f.fact_type_id` +
            ` WHERE t.name = $1 AND f.hash = $2`, [childRef.type, childRef.hash]);
        return { count, error, childStored: rows.length > 0 };
    }
    finally {
        await pool.end();
    }
}

// The error the server gives, to compare against the expected message.
async function refusal(promise) {
    try {
        await promise;
    }
    catch (error) {
        return error.message;
    }
    return 'no error';
}

describe("the server's check of its database", () => {
    it("starts and saves against a database that ran setup.sql and grant.sql", async () => {
        const connectionString = await scratchDatabase();

        await expect(server(connectionString).ready()).resolves.toBeUndefined();
        await expect(server(connectionString, { feedLog: { enabled: true } }).ready()).resolves.toBeUndefined();
        expect(await firstSave(connectionString, false)).toHaveLength(1);
    });

    describe("without the save function", () => {
        const drop = `DROP FUNCTION ${saveFunction}`;

        it("refuses to start, naming the function and the fix", async () => {
            const connectionString = await scratchDatabase(drop);

            const message = await refusal(server(connectionString).ready());
            expect(message).toContain(`The function ${saveFunction} does not exist`);
            expect(message).toContain('setup.sql');
            expect(message).toContain('grant.sql');
        });

        it("fails the first save with the same message", async () => {
            const connectionString = await scratchDatabase(drop);

            const message = await refusal(firstSave(connectionString, false));
            expect(message).toContain(`The function ${saveFunction} does not exist`);
            expect(message).toContain('setup.sql');
            expect(message).toContain('grant.sql');
        });
    });

    describe("without EXECUTE on the save function", () => {
        // PostgreSQL grants EXECUTE on a new function to PUBLIC, so the role
        // loses it only when both grants are revoked.
        const revoke = `REVOKE EXECUTE ON FUNCTION ${saveFunction} FROM PUBLIC, ${appUser}`;

        it("refuses to start, naming the privilege and the fix", async () => {
            const connectionString = await scratchDatabase(revoke);

            const message = await refusal(server(connectionString).ready());
            expect(message).toContain(`The function ${saveFunction} exists, but the role ${appUser} may not EXECUTE it`);
            expect(message).toContain('grant.sql');
        });

        it("fails the first save with the same message", async () => {
            const connectionString = await scratchDatabase(revoke);

            const message = await refusal(firstSave(connectionString, false));
            expect(message).toContain(`The function ${saveFunction} exists, but the role ${appUser} may not EXECUTE it`);
            expect(message).toContain('grant.sql');
        });
    });

    describe("with feed logs enabled", () => {
        it("refuses to start without a feed log table", async () => {
            const connectionString = await scratchDatabase('DROP TABLE public.feed_log_tuple');

            // Without feed logs the server never touches the table.
            await expect(server(connectionString).ready()).resolves.toBeUndefined();
            const message = await refusal(server(connectionString, { feedLog: { enabled: true } }).ready());
            expect(message).toContain('The feed log table public.feed_log_tuple does not exist');
            expect(message).toContain('setup.sql');
        });

        it("refuses to start without the table that holds the feed log's mark", async () => {
            // A database set up before crash recovery: the log's tables, but
            // not the durable mark recovery reads at startup.
            const connectionString = await scratchDatabase('DROP TABLE public.feed_log_mark');

            await expect(server(connectionString).ready()).resolves.toBeUndefined();
            const message = await refusal(server(connectionString, { feedLog: { enabled: true } }).ready());
            expect(message).toContain('The feed log table public.feed_log_mark does not exist');
            expect(message).toContain('setup.sql');
        });

        it("refuses to start on a feed log table of an earlier shape", async () => {
            // The instance table as an earlier version of the log made it,
            // with a column every insert had to fill.
            const connectionString = await scratchDatabase(
                'ALTER TABLE public.feed_log_instance ADD COLUMN next_position bigint NOT NULL');

            const message = await refusal(server(connectionString, { feedLog: { enabled: true } }).ready());
            expect(message).toContain('The feed log table public.feed_log_instance has the column next_position');
            expect(message).toContain('drop the feed log tables');
        });

        it("refuses to start when the instance key's unique index is partial", async () => {
            // An initialization inserts with ON CONFLICT (instance_key), which
            // has no predicate, so PostgreSQL cannot infer a partial index as
            // its arbiter and the insert fails.
            const connectionString = await scratchDatabase(
                'DROP INDEX public.ux_feed_log_instance_key; ' +
                'CREATE UNIQUE INDEX ux_feed_log_instance_key ON public.feed_log_instance (instance_key) WHERE generation > 0');

            const message = await refusal(server(connectionString, { feedLog: { enabled: true } }).ready());
            expect(message).toContain('The feed log table public.feed_log_instance has no index ux_feed_log_instance_key');
        });

        it("refuses to start without USAGE on the sequence behind the instance id", async () => {
            const connectionString = await scratchDatabase(
                `REVOKE ALL ON SEQUENCE public.feed_log_instance_instance_id_seq FROM PUBLIC, ${appUser}`);

            const message = await refusal(server(connectionString, { feedLog: { enabled: true } }).ready());
            expect(message).toContain(`The role ${appUser} lacks USAGE on the sequence public.feed_log_instance_instance_id_seq`);
            expect(message).toContain('grant.sql');
        });

        it("purges with the log off in a database without the table that holds the mark", async () => {
            // A database with no mark holds no feed logs, so there is no mark to clear.
            const connectionString = await scratchDatabase('DROP TABLE public.feed_log_mark');

            const { count, childStored } = await purgeWithLogOff(connectionString);
            expect(count).toBeGreaterThan(0);
            expect(childStored).toBe(false);
        });

        it("refuses to start with the log off, and fails a purge, without UPDATE on the mark", async () => {
            // A purge with the log off clears the mark, so that the next
            // store with the log on evicts every log rather than serve a
            // purged fact from one.
            // The facts are saved before the privilege is revoked, because a
            // save checks the database as a start does.
            const connectionString = await scratchDatabase();
            const outcome = await purgeWithLogOff(connectionString,
                `REVOKE UPDATE ON public.feed_log_mark FROM ${appUser}`);
            expect(outcome.error).toContain('public.feed_log_mark');
            expect(outcome.error).toContain('grant.sql');
            // The purge rolled back: purging without clearing the mark is refused.
            expect(outcome.childStored).toBe(true);

            const message = await refusal(server(connectionString).ready());
            expect(message).toContain(`The role ${appUser} lacks UPDATE on the feed log table public.feed_log_mark`);
            expect(message).toContain('grant.sql');
        });

        it("fails the first save without the privileges the log uses", async () => {
            const connectionString = await scratchDatabase(
                `REVOKE UPDATE, DELETE ON public.feed_log_tuple FROM ${appUser}`);

            const message = await refusal(firstSave(connectionString, true));
            expect(message).toContain(`The role ${appUser} lacks UPDATE, DELETE on the feed log table public.feed_log_tuple`);
            expect(message).toContain('grant.sql');
        });
    });
});
