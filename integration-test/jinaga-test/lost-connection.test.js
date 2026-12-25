const { Pool } = require("pg");
const { JinagaServer } = require("./jinaga-server");
const { createModel, Item, Order, OrderCancelled, Product, Store } = require("./orderModel");

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

// The server's own pool carries an application name of this test's choosing,
// so the backend that is waiting for the lock can be told from every other
// connection on this database. The suite runs its files in parallel against
// one database, and terminating the wrong backend would fail another file.
const applicationName = 'jinaga-lost-connection-test';
const serverConnectionString = `${connectionString}?application_name=${applicationName}`;

const model = createModel();

// `pg` reports this when a statement is sent on a client whose connection has
// already ended. It is what `ROLLBACK` fails with after the connection under a
// transaction is lost, and criterion 3 of issue #392 says the operation must
// not reject with it.
const notQueryable = 'Client has encountered a connection error and is not queryable';

function delay(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

// The server backend that is waiting for a lock. Only the purge is waiting,
// because the blocker holds one fact row that only the purge deletes, and the
// application name keeps the search inside this test's own server.
async function waitingServerBackend(blocker) {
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
    throw new Error('No server backend was waiting for the lock within 20 seconds.');
}

describe("A connection lost while an operation holds it", () => {
    let j, close;
    let blockerPool, blocker;

    beforeEach(async () => {
        ({ j, close } = JinagaServer.create({
            pgKeystore: serverConnectionString,
            pgStore: serverConnectionString,
            purgeConditions: p => p
                .whenExists(model.given(Order).match((order, facts) => facts.ofType(OrderCancelled)
                    .join(orderCancelled => orderCancelled.order, order)
                ))
        }));

        // A connection of the test's own, outside the server's pool, so the
        // lock it takes and the backend it terminates are not the server's to
        // manage.
        blockerPool = new Pool({ connectionString, max: 2 });
        blocker = await blockerPool.connect();
    });

    afterEach(async () => {
        await blocker.query('ROLLBACK').catch(() => {});
        blocker.release();
        await blockerPool.end();
        await close();
    });

    it("Should reject the purge and leave the server serving", async () => {
        // A store of this file's own, so the facts below belong to no other
        // test file's tree and the row the blocker locks is one only this
        // purge deletes.
        const store = await j.fact(new Store("lost-connection-store"));
        const order = await j.fact(new Order(store, new Date()));
        const item = await j.fact(new Item(order, new Product(store, "product1"), 1));
        await j.fact(new OrderCancelled(order, new Date()));

        // The purge deletes the item, so holding that one row makes the
        // purge's transaction wait with its connection checked out. That is
        // the state in which issue #392 measured the process dying three
        // times in three.
        //
        // The hold is an uncommitted DELETE of the row rather than
        // `SELECT ... FOR UPDATE`, because grant.sql gives the application
        // user SELECT, INSERT and DELETE on public.fact and no UPDATE, and
        // every locking clause of SELECT needs UPDATE. A DELETE takes the
        // same row lock, and the rollback in afterEach puts the row back.
        await blocker.query('BEGIN');
        const held = await blocker.query(
            'DELETE FROM public.fact WHERE hash = $1', [j.hash(item)]);
        expect(held.rowCount).toBe(1);

        // The rejection is attached before the terminate, so it is never an
        // unhandled rejection while the poll below runs.
        const outcome = j.purge().then(
            () => ({ rejected: false, message: '' }),
            error => ({ rejected: true, message: error.message }));

        const pid = await waitingServerBackend(blocker);
        await blocker.query('SELECT pg_terminate_backend($1)', [pid]);
        await blocker.query('ROLLBACK');

        const result = await outcome;

        expect(result.rejected).toBe(true);
        // Criterion 3: the operation reports what ended it, and not the
        // failure of the ROLLBACK that followed.
        expect(result.message).not.toContain(notQueryable);

        // Criteria 1 and 4: the process is still running, and the next
        // operation is served on a connection of its own.
        const itemsInOrder = model.given(Order).match(order =>
            order.successors(Item, item => item.order)
        );
        const items = await j.query(itemsInOrder, order);
        expect(items).toHaveLength(1);
    });
});
