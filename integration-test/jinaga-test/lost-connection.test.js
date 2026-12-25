const { Pool } = require("pg");
const { JinagaServer } = require("./jinaga-server");
const { createModel, Item, Order, OrderCancelled, Product, Store } = require("./orderModel");

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

// The purge server's pool carries an application name of this test's choosing,
// so the backend that is waiting for the lock can be told from every other
// connection on this database. The suite runs its files in parallel against
// one database, and terminating the wrong backend would fail another file.
// The seeding server below carries no such name, so only the purge server's
// connections are in the search.
const applicationName = 'jinaga-lost-connection-test';
const purgeConnectionString = `${connectionString}?application_name=${applicationName}`;

const model = createModel();

// `pg` reports this when a statement is sent on a client whose connection has
// already ended. It is what `ROLLBACK` fails with after the connection under a
// transaction is lost, and criterion 3 of issue #392 says the operation must
// not reject with it.
const notQueryable = 'Client has encountered a connection error and is not queryable';

function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

// The purge server's backend that is waiting for a lock. Only the purge is
// waiting: the blocker holds one fact row that only the purge deletes, and the
// application name keeps the search inside that one server.
async function waitingPurgeBackend(blocker) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
        const { rows } = await blocker.query(
            `SELECT pid FROM pg_stat_activity
             WHERE datname = current_database()
               AND application_name = $1
               AND state = 'active'
               AND wait_event_type = 'Lock'`, [applicationName]);
        if (rows.length > 0) {
            return rows[0].pid;
        }
        await delay(100);
    }
    throw new Error('No purge-server backend was waiting for the lock within 20 seconds.');
}

describe("A connection lost while an operation holds it", () => {
    let jInit, jPurge;
    let closeInit, closePurge;
    let blockerPool, blocker;

    beforeEach(async () => {
        // Two servers, as purge.test.js arranges them. A server that carries
        // purge conditions purges eagerly on save: `FactManager.save` awaits
        // `PurgeManager.triggerPurge`, which calls `purgeDescendants` for every
        // trigger that arrives. Seeding through such a server would purge the
        // item the moment OrderCancelled landed, and leave this test nothing to
        // hold.
        ({ j: jInit, close: closeInit } = JinagaServer.create({
            pgKeystore: connectionString,
            pgStore: connectionString
        }));

        ({ j: jPurge, close: closePurge } = JinagaServer.create({
            pgKeystore: purgeConnectionString,
            pgStore: purgeConnectionString,
            purgeConditions: p => p
                .whenExists(model.given(Order).match((order, facts) => facts.ofType(OrderCancelled)
                    .join(orderCancelled => orderCancelled.order, order)
                ))
        }));

        // A connection of the test's own, outside either pool, so the row it
        // holds and the backend it terminates are not a server's to manage.
        blockerPool = new Pool({ connectionString, max: 2 });
        blocker = await blockerPool.connect();
    });

    afterEach(async () => {
        await blocker.query('ROLLBACK').catch(() => {});
        blocker.release();
        await blockerPool.end();
        await closeInit();
        await closePurge();
    });

    it("Should reject the purge and leave the server serving", async () => {
        // A store of this file's own, so the facts below belong to no other
        // test file's tree and the row the blocker holds is one only this
        // purge deletes.
        const store = await jInit.fact(new Store("lost-connection-store"));
        const order = await jInit.fact(new Order(store, new Date()));
        const item = await jInit.fact(new Item(order, new Product(store, "product1"), 1));
        await jInit.fact(new OrderCancelled(order, new Date()));
        const itemHash = jInit.hash(item);

        const seeded = await blocker.query(
            'SELECT fact_id FROM public.fact WHERE hash = $1', [itemHash]);
        expect(seeded.rows).toHaveLength(1);

        // The purge deletes the item, so holding that one row makes the
        // purge's transaction wait with its connection checked out. That is
        // the state in which issue #392 measured the process dying three times
        // in three. `purge()` and the eager purge of a save reach the same
        // `deleteForPurge` transaction, so either one would do.
        //
        // The hold is an uncommitted DELETE of the row rather than
        // `SELECT ... FOR UPDATE`, because grant.sql gives the application
        // user SELECT, INSERT and DELETE on public.fact and no UPDATE, and
        // every locking clause of SELECT needs UPDATE. A DELETE takes the same
        // row lock, and the rollback below puts the row back.
        await blocker.query('BEGIN');
        const held = await blocker.query(
            'DELETE FROM public.fact WHERE hash = $1', [itemHash]);
        expect(held.rowCount).toBe(1);

        // The rejection is attached before the terminate, so it is never an
        // unhandled rejection while the poll below runs.
        const outcome = jPurge.purge().then(
            () => ({ rejected: false, message: '' }),
            error => ({ rejected: true, message: error.message }));

        const pid = await waitingPurgeBackend(blocker);
        await blocker.query('SELECT pg_terminate_backend($1)', [pid]);
        await blocker.query('ROLLBACK');

        const result = await outcome;

        expect(result.rejected).toBe(true);
        // Criterion 3: the operation reports what ended it, and not the
        // failure of the ROLLBACK that followed.
        expect(result.message).not.toContain(notQueryable);

        // Criteria 1 and 4: the process is still running, and the purge server
        // serves the next operation on a connection of its own. Nothing holds
        // the row now, so this purge runs to completion and removes the item
        // the killed one could not.
        await jPurge.purge();

        const purged = await blocker.query(
            'SELECT fact_id FROM public.fact WHERE hash = $1', [itemHash]);
        expect(purged.rows).toHaveLength(0);
    });
});
