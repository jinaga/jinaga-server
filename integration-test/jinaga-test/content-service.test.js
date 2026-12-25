const { mkdtempSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { Pool } = require('pg');
const { PostgresStore } = require('./jinaga-server');
// The content modules are not part of the package's public API (#276), so they
// are reached by their compiled paths.
const { ContentService, statusOf } = require('./jinaga-server/dist/content/content-service');
const { FileSystemObjectStore, contentHash } = require('./jinaga-server/dist/content/object-store');
const { PostgresContentIndex } = require('./jinaga-server/dist/content/postgres-content-index');
const { ContentReadRule } = require('./jinaga-server/dist/content/content-read-rule');
// The replay, the vector policy and the vector loader, compiled from the same
// TypeScript test/content/contentVectorsSpec.ts imports. run.sh builds them
// with tsconfig.integration.json and copies them into the image with the
// vendored vectors beside them.
const { VectorRunner, declaredReferences } = require('./jinaga-server/content/vector-run');
const {
    cutShortVectors,
    firstHeldStep,
    loadContentVectors,
    vectorsCutShort
} = require('./jinaga-server/content/vectors');

// The same conformance run as test/content/contentVectorsSpec.ts, against the
// Postgres stack: `PostgresStore` for the facts and `PostgresContentIndex` for
// the keys, with the file-system object store in a temp directory as the Jest
// run uses. `ContentService` reaches both through interfaces, so the Jest run
// shows it over memory and this one shows it over Postgres, where `confirms`
// goes through specification-sql.ts.
//
// The vectors are the ones test/content/jinaga-spec.ref pins. Everything that
// reads one is in test/content/vector-run.ts, which both runs ask, so a fix to
// how a vector is read cannot leave this run replaying the old reading (#308).
// What stays here is what differs: the Postgres stack this run builds, the name
// its facts carry, and the modules it hands the runner, which are the compiled
// ones its image carries rather than the TypeScript under src/.
//
// This is also the Postgres coverage of `confirms`, which the vector policy
// calls for every read of every vector below. content-confirms.test.js checked
// it against the per-read `yields` oracle until jinaga-spec#88 replaced the
// criterion and that field went with it.

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

const pool = new Pool({ connectionString });

// Facts are immutable and a content row is keyed by fact id, so a rerun
// against the same volume would find the previous run's keys already
// recorded and answer `already_stored` where the vector expects `stored`.
// Each run carries its own name into the fields, so one run's facts, and
// therefore its keys, are not another's.
const run = Math.random().toString(36).slice(2, 10);

describe('content service over PostgresStore', () => {
    let storage;
    let index;
    const vectors = loadContentVectors();

    // The compiled modules this image carries, which is what this run means to
    // test. The Jest run hands the same runner the TypeScript under src/.
    const runner = new VectorRunner({ ContentReadRule, contentHash, statusOf });

    beforeAll(() => {
        storage = new PostgresStore(pool, 'public');
        index = new PostgresContentIndex(pool, 'public');
    });

    afterAll(async () => {
        await pool.end();
    });

    it('loads the vectors the oracle answers for', () => {
        expect(vectors.length).toBeGreaterThan(0);
        expect(vectors.some(vector => vector.name === 'no-existence-leak')).toBe(true);
    });

    it('cuts each vector that asks for a read to be held short at that step', () => {
        // The pin is `vectorsCutShort` in test/content/vectors.ts, which the
        // Jest run reads as well, so the Postgres coverage cannot shrink
        // against a list of its own. What it guards is in its own comment.
        expect(cutShortVectors(vectors)).toEqual(vectorsCutShort);
    });

    vectors.forEach(vector => {
        const until = firstHeldStep(vector);
        const whole = until === vector.steps.length;
        it(`answers every step of ${vector.name}${whole ? '' : ` before step ${until}`} as the spec does`, async () => {
            const root = mkdtempSync(join(tmpdir(), 'content-vectors-'));
            try {
                const objects = new FileSystemObjectStore(root);
                const declared = declaredReferences(vector, `${vector.name}-${run}`);
                const service = new ContentService(
                    storage, objects, index, runner.policy(vector, declared, storage));

                const steps = await runner.run(vector, storage, service, declared);
                expect(steps.observed).toEqual(steps.expected);

                if (whole) {
                    // A vector's expected objects describe its last step, so
                    // they say nothing about the store as a cut-short replay
                    // leaves it.
                    const stored = await runner.storedObjects(vector, declared, objects, index, root);
                    expect(stored.observed).toEqual(stored.expected);
                    expect(stored.objectCount).toBe(stored.distinctObjects);
                    expect(stored.stagingCount).toBe(0);
                }
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
});
