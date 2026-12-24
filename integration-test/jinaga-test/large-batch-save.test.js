const { Pool } = require('pg');
const { PostgresStore } = require('./jinaga-server');
const { connectionString, randomSuffix } = require('./subscription-helpers');

// One save of a batch larger than the 65,535 bind parameters one statement
// accepts. The existence check sent two parameters per fact and two per
// predecessor reference, so a batch of facts with one predecessor each failed
// past about 16,000 facts, with "bind message has ... parameter formats but 0
// parameters", before anything was stored. Every statement a save sends now
// passes its values as arrays, so its parameter count does not grow with the
// batch.
//
// The store does not check hashes, so the facts carry made-up ones, unique
// per run.

const suffix = randomSuffix();
const rootType = `LargeBatch${suffix}.Root`;
const itemType = `LargeBatch${suffix}.Item`;
const count = 20000;

const root = {
    type: rootType,
    hash: `root-${suffix}`,
    fields: { identifier: suffix },
    predecessors: {}
};

const items = Array.from({ length: count }, (_, index) => ({
    type: itemType,
    hash: `item-${suffix}-${index}`,
    fields: { index },
    predecessors: { root: { type: rootType, hash: root.hash } }
}));

const facts = [root, ...items];
const envelopes = facts.map(fact => ({ fact, signatures: [] }));
const references = facts.map(({ type, hash }) => ({ type, hash }));

jest.setTimeout(120000);

describe('PostgresStore.save with a batch past the bind-parameter limit', () => {
    let pool, store;

    beforeAll(() => {
        pool = new Pool({ connectionString });
        store = new PostgresStore(pool, 'public');
    });

    afterAll(async () => {
        await pool.end();
    });

    it('stores every fact, edge and ancestor, and finds them all on a second save', async () => {
        const saved = await store.save(envelopes);
        expect(saved).toHaveLength(facts.length);

        const { rows: [stored] } = await pool.query(
            `SELECT
                (SELECT count(*) FROM public.fact f WHERE f.fact_type_id = t.fact_type_id)::integer AS facts,
                (SELECT count(*) FROM public.fact f JOIN public.edge e ON e.successor_fact_id = f.fact_id
                    WHERE f.fact_type_id = t.fact_type_id)::integer AS edges,
                (SELECT count(*) FROM public.fact f JOIN public.ancestor a ON a.fact_id = f.fact_id
                    WHERE f.fact_type_id = t.fact_type_id)::integer AS ancestors
            FROM public.fact_type t
            WHERE t.name = $1`,
            [itemType]);
        expect(stored).toEqual({ facts: count, edges: count, ancestors: count });

        // The existence check finds the whole batch, so nothing is inserted.
        const again = await store.save(envelopes);
        expect(again).toEqual([]);
    });

    it('answers which of more references than the limit allows exist', async () => {
        // Authorization asks this of a batch and the predecessors it names.
        // Half of these were never saved.
        const absent = items.map(({ type }, index) => ({ type, hash: `absent-${suffix}-${index}` }));
        const existing = await store.whichExist([...references, ...absent]);
        expect(existing).toHaveLength(references.length);
        expect(existing).toEqual(references);
    });
});

// Before the save path indexed its batch, deduplicating it, matching each
// fact's signatures and listing each fact's ancestors each searched the whole
// batch once per fact, so a save cost time in Node that grew with the square
// of its size. Against a store of about a million facts, a save of 50,000
// facts with one predecessor each took 104 to 118 s and now takes about 10 s;
// a second save of the same facts, which inserts nothing, took 12.6 s and now
// takes about 1 s. Each bound is several times the new time, so a slow
// machine passes, and well under the old one, so a quadratic step fails it.
describe('PostgresStore.save time for a large batch', () => {
    const timedSuffix = randomSuffix();
    const timedRootType = `TimedBatch${timedSuffix}.Root`;
    const timedItemType = `TimedBatch${timedSuffix}.Item`;
    const timedCount = 50000;
    const saveBoundMilliseconds = 45000;
    const resaveBoundMilliseconds = 5000;

    const timedRoot = {
        type: timedRootType,
        hash: `root-${timedSuffix}`,
        fields: { identifier: timedSuffix },
        predecessors: {}
    };
    const timedEnvelopes = [
        timedRoot,
        ...Array.from({ length: timedCount }, (_, index) => ({
            type: timedItemType,
            hash: `item-${timedSuffix}-${index}`,
            fields: { index },
            predecessors: { root: { type: timedRootType, hash: timedRoot.hash } }
        }))
    ].map(fact => ({ fact, signatures: [] }));

    let pool, store;

    beforeAll(() => {
        pool = new Pool({ connectionString });
        store = new PostgresStore(pool, 'public');
    });

    afterAll(async () => {
        await pool.end();
    });

    it('saves 50,000 facts, and saves them again, within the bound', async () => {
        const firstStart = Date.now();
        const saved = await store.save(timedEnvelopes);
        const firstElapsed = Date.now() - firstStart;
        expect(saved).toHaveLength(timedEnvelopes.length);
        expect(firstElapsed).toBeLessThan(saveBoundMilliseconds);

        const secondStart = Date.now();
        const again = await store.save(timedEnvelopes);
        const secondElapsed = Date.now() - secondStart;
        expect(again).toEqual([]);
        expect(secondElapsed).toBeLessThan(resaveBoundMilliseconds);
    });
});
