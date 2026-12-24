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
