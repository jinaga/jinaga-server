const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');
const { dehydrateFact, Trace } = require('jinaga');
const { defaultTrigger, PostgresStore } = require('./jinaga-server');

// PostgreSQL grants EXECUTE on a new function to PUBLIC. The save function
// takes the save lock and then runs whatever statement it is given, so if
// PUBLIC kept EXECUTE, any role that can connect to the database could take
// that lock through it and hold it for as long as its statement runs.
// grant.sql revokes EXECUTE from PUBLIC on every function setup.sql creates,
// and grants it to the server's role alone.
//
// Each test makes a database of its own, runs the real setup.sql and grant.sql
// in it as upgrade.sh does, and adds a role that may connect but that nothing
// in grant.sql names.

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

// Every function the schema leaves in `public` under the `jinaga_` prefix,
// read from the catalog, so a function setup.sql adds is checked without an
// edit here.
const jinagaFunctions =
    `SELECT p.oid::regprocedure::text AS signature` +
    ` FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace` +
    ` WHERE n.nspname = 'public' AND p.proname LIKE 'jinaga\\_%'` +
    ` ORDER BY 1`;

Trace.off();

const adminPool = new Pool({ connectionString: `${adminConnectionString}/postgres`, max: 1 });

afterAll(async () => {
    await adminPool.end();
});

let scratch = null;

afterEach(async () => {
    if (scratch === null) {
        return;
    }
    const { name, role, pools } = scratch;
    scratch = null;
    for (const pool of pools) {
        await pool.end();
    }
    await adminPool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await adminPool.query(`DROP ROLE IF EXISTS ${role}`);
});

// A pool's `end` can resolve before its backends have gone, and the
// database's `DROP ... WITH (FORCE)` then terminates them. The pool reports
// that as an error event, which has nothing left to report to.
function quiet(pool) {
    pool.on('error', () => { });
    scratch.pools.push(pool);
    return pool;
}

// A database set up as upgrade.sh sets one up, and a role that may log in and
// connect to it (CONNECT on a new database belongs to PUBLIC) but is granted
// nothing else.
async function scratchDatabase() {
    const suffix = Math.random().toString(36).slice(2, 10);
    const name = `function_privilege_${suffix}`;
    const role = `untrusted_${suffix}`;
    scratch = { name, role, pools: [] };
    await adminPool.query(`CREATE DATABASE ${name}`);
    await adminPool.query(`CREATE ROLE ${role} WITH LOGIN PASSWORD 'untrusted'`);
    const admin = quiet(new Pool({ connectionString: `${adminConnectionString}/${name}`, max: 1 }));
    await admin.query(setupSql);
    await admin.query(grantSql);
    return {
        admin,
        role,
        untrusted: quiet(new Pool({ connectionString: `postgresql://${role}:untrusted@${host}:5432/${name}`, max: 1 })),
        app: quiet(new Pool({ connectionString: `postgresql://${appUser}:devpw@${host}:5432/${name}`, max: 2 }))
    };
}

async function failure(promise) {
    try {
        await promise;
    }
    catch (error) {
        return error.message;
    }
    return 'no error';
}

function envelopesOf(fact) {
    return dehydrateFact(fact).map(record => ({ fact: record, signatures: [] }));
}

describe("EXECUTE on the schema's functions", () => {
    it("belongs to the server's role, not to PUBLIC", async () => {
        const { admin, role } = await scratchDatabase();

        const { rows } = await admin.query(
            `SELECT f.signature,` +
            ` has_function_privilege($1, f.signature, 'EXECUTE') AS untrusted,` +
            ` has_function_privilege($2, f.signature, 'EXECUTE') AS app` +
            ` FROM (${jinagaFunctions}) f`,
            [role, appUser]);

        expect(rows.length).toBeGreaterThan(0);
        expect(rows).toEqual(rows.map(({ signature }) => ({ signature, untrusted: false, app: true })));
    });

    it("refuses a role that can only connect a call of the save function", async () => {
        const { untrusted } = await scratchDatabase();

        // A statement that reads nothing and returns the function's columns:
        // the call would take the save lock and hold it while the statement ran.
        const call = untrusted.query(
            `SELECT * FROM public.jinaga_insert_under_save_lock(0, 'public',` +
            ` 'SELECT 0, 0, ''x''::character varying', ARRAY[]::text[], NULL::bigint, NULL::uuid)`);

        expect(await failure(call)).toMatch(/^permission denied for function jinaga_insert_under_save_lock$/);
    });

    it("refuses a role that can only connect a call of every function", async () => {
        const { admin, untrusted } = await scratchDatabase();
        const { rows } = await admin.query(
            `SELECT p.proname AS name,` +
            ` array(SELECT format_type(t, NULL) FROM unnest(p.proargtypes) t) AS types` +
            ` FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace` +
            ` WHERE n.nspname = 'public' AND p.proname LIKE 'jinaga\\_%'` +
            ` ORDER BY 1`);

        const refusals = [];
        for (const { name, types } of rows) {
            const call = untrusted.query(
                `SELECT * FROM public.${name}(${types.map(type => `NULL::${type}`).join(', ')})`);
            refusals.push({ name, error: await failure(call) });
        }

        expect(refusals.length).toBeGreaterThan(0);
        expect(refusals).toEqual(rows.map(({ name }) => ({ name, error: `permission denied for function ${name}` })));
    });

    it.each([
        ['without a feed log', null],
        ['with a feed log', defaultTrigger]
    ])("lets the server's role save and read %s", async (_, trigger) => {
        const { app } = await scratchDatabase();
        const store = new PostgresStore(app, 'public', undefined, trigger);
        const fact = { type: 'FunctionPrivilege.Thing', id: Math.random().toString(36) };

        const saved = await store.save(envelopesOf(fact));
        const loaded = await store.load(saved.map(envelope => ({ type: envelope.fact.type, hash: envelope.fact.hash })));

        expect(saved).toHaveLength(1);
        expect(loaded.map(envelope => envelope.fact.hash)).toEqual(saved.map(envelope => envelope.fact.hash));
    });
});
