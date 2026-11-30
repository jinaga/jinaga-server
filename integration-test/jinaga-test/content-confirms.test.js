const { readdirSync, readFileSync } = require('fs');
const { join } = require('path');
const { Pool } = require('pg');
const { computeHash } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');
const { confirms } = require('./jinaga-server/dist/content/proof-confirms');

// The same conformance run as test/content/proofConfirmsSpec.ts, against
// PostgresStore. `confirms` evaluates through the `Storage` interface, so the
// Jest run shows it over MemoryStore and this one shows it over Postgres,
// where the pinned specification goes through specification-sql.ts.
//
// The vectors are the ones test/content/jinaga-spec.ref pins. run.sh copies
// test/content into the image beside dist, so this run and the Jest run read
// the same files rather than two copies of them. The replay is written again
// here because this package is plain JavaScript in its own image and cannot
// import the TypeScript one.

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

const pool = new Pool({ connectionString });

const vectorDirectory = join(__dirname, 'jinaga-server', 'content', 'vectors', 'content');

function loadContentVectors() {
    return readdirSync(vectorDirectory)
        .filter(file => file.endsWith('.json'))
        .sort()
        .map(file => JSON.parse(readFileSync(join(vectorDirectory, file), 'utf8')));
}

// A fact carries the vector's name and the vector's own id in its fields, so
// that one vector's facts are distinct from another's and from a fact of the
// same type with no fields. The Postgres store holds every vector's facts at
// once, so without the name the `Deleted` of one vector would answer the read
// of another.
function envelopesOf(name, references, facts) {
    return facts.map(fact => {
        const predecessors = {};
        for (const predecessor of fact.predecessors) {
            const reference = references.get(predecessor.id);
            if (reference === undefined) {
                throw new Error(`Fact ${fact.id} names predecessor ${predecessor.id}, which is not in the store.`);
            }
            predecessors[predecessor.role] = [...(predecessors[predecessor.role] || []), reference];
        }
        const fields = fact.type === 'Jinaga.User'
            ? { vector: name, id: fact.id, publicKey: `---PUBLIC KEY ${fact.id}---` }
            : { vector: name, id: fact.id };
        const hash = computeHash(fields, predecessors);
        references.set(fact.id, { type: fact.type, hash });
        return { fact: { type: fact.type, hash, predecessors, fields }, signatures: [] };
    });
}

describe('confirms over PostgresStore', () => {
    let store;
    const vectors = loadContentVectors();

    beforeAll(() => {
        store = new PostgresStore(pool, 'public');
    });

    afterAll(async () => {
        await pool.end();
    });

    it('loads the content vectors the oracle answers for', () => {
        expect(vectors.length).toBeGreaterThan(0);
        expect(vectors.some(vector => vector.name === 'pinned-match-keeps-conditions')).toBe(true);
    });

    vectors.forEach(vector => {
        it(`agrees with the oracle on every read of ${vector.name}`, async () => {
            const references = new Map();
            const checked = [];
            for (let index = 0; index < vector.steps.length; index++) {
                const step = vector.steps[index];
                if ('save' in step) {
                    // Only a batch the model stores is stored here: the oracle
                    // answers `fresh` and `closed` for the store before it, and
                    // a batch that is not both is not stored at all.
                    if (step.fresh && step.closed) {
                        await store.save(envelopesOf(vector.name, references, step.save));
                    }
                    continue;
                }
                if (!('read' in step) || step.expected.code === 'bad_request') {
                    continue;
                }
                const key = references.get(step.read.key);
                const givens = step.read.givens.map(id => references.get(id));
                const actual = key === undefined || givens.some(given => given === undefined)
                    ? false
                    : await confirms(store, vector.specification, givens, key);
                checked.push({ index, expected: step.yields, actual });
            }
            expect(checked.map(({ index, actual }) => ({ index, yields: actual })))
                .toEqual(checked.map(({ index, expected }) => ({ index, yields: expected })));
        });
    });
});
