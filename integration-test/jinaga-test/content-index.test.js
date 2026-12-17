const { createHash } = require('crypto');
const { Pool } = require('pg');
const { dehydrateFact } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');
// The content index is not part of the package's public API (#276), so it is
// reached by its compiled path, as content-service.test.js reaches
// `ContentService`.
const { PostgresContentIndex } = require('./jinaga-server/dist/content/postgres-content-index');

// Issue #276, ST-1. The Postgres content index answers the same questions the
// memory one does in `test/content/contentIndexSpec.ts`, against the `content`
// table, plus the one only a database can answer: a key that names no stored
// fact is refused rather than recorded.
//
// The property behind the `hash-shortcut` vector is that a key maps to an
// object only because that key's own upload was verified. The table has no
// content hash column, so no row can name a hash that differs from its fact's,
// and two facts carrying the same content hash field remain two keys.
//
// Issue #292. The index takes a schema, as `PostgresStore` does, so every
// question here is asked of both schemas the integration database offers.
// `alt` is derived from `public` by `integration-test/postgres/3-alt-schema.sh`,
// which copies each table with `LIKE ... INCLUDING ALL`; running against it is
// what shows the derivation reaches `content`, the table #276 added. Every
// question holds in either schema, the refusal included: the copy carries the
// primary key, and the primary key is what refuses a key naming no fact.

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

const pool = new Pool({
    connectionString
});

afterAll(async () => {
    await pool.end();
});

// Facts are immutable and a content row is keyed by fact id, so a rerun
// against the same volume would find the previous run's keys already
// recorded. Each run uses its own type names, so one run's keys are not
// another's.
const suffix = Math.random().toString(36).slice(2, 10);
const imageType = `CI${suffix}.Image`;
const attachmentType = `CI${suffix}.Attachment`;

// The same bytes, so the same content hash, named by two different facts. The
// hash is computed rather than written out, so it is the hash of these bytes
// and not a literal that happens to look like one. Verifying bytes against it
// belongs to the object store, not here: to this index it is only a field.
const bytes = Buffer.from("the bytes both facts name", "utf8");
const contentHash = createHash('sha512').update(bytes).digest('base64');

function contentRecord(type, name) {
    const records = dehydrateFact({ type, name, contentHash });
    return records[records.length - 1];
}

function reference(record) {
    return { type: record.type, hash: record.hash };
}

const firstRecord = contentRecord(imageType, 'first.png');
const secondRecord = contentRecord(imageType, 'second.png');
const unsavedRecord = contentRecord(imageType, 'never-saved.png');

describe.each(['public', 'alt'])('PostgresContentIndex in %s', (schema) => {
    let index;

    beforeAll(async () => {
        const store = new PostgresStore(pool, schema);
        // Both facts are saved; neither upload has been verified yet. The
        // unsaved one is deliberately left out of `fact`. Each schema has its
        // own `fact` and `content`, so one schema's rows are not the other's.
        await store.save([
            { fact: firstRecord, signatures: [] },
            { fact: secondRecord, signatures: [] }
        ]);
        index = new PostgresContentIndex(pool, schema);
    });

    it('should not hold a key that was never inserted', async () => {
        expect(await index.has(reference(firstRecord))).toBe(false);
        expect(await index.has(reference(secondRecord))).toBe(false);
    });

    it('should hold a key after its verified upload is inserted, and answer existing the second time', async () => {
        expect(await index.insert(reference(firstRecord))).toEqual('inserted');
        expect(await index.has(reference(firstRecord))).toBe(true);

        expect(await index.insert(reference(firstRecord))).toEqual('existing');
        expect(await index.has(reference(firstRecord))).toBe(true);
    });

    it('should not hold a key whose own upload was never verified, even when another key names the same content hash', async () => {
        // This runs after the test above, which inserted the first key. The
        // two facts carry one content hash between them, so an index that
        // recorded the hash would answer this question wrongly.
        expect(firstRecord.hash).not.toEqual(secondRecord.hash);
        expect(firstRecord.fields.contentHash).toEqual(secondRecord.fields.contentHash);
        expect(await index.has(reference(firstRecord))).toBe(true);

        expect(await index.has(reference(secondRecord))).toBe(false);
    });

    it('should distinguish two keys of different types that share a fact hash', async () => {
        const sameHashOtherType = {
            type: attachmentType,
            hash: firstRecord.hash
        };

        expect(await index.has(sameHashOtherType)).toBe(false);
    });

    it('should refuse a key that names no stored fact', async () => {
        // The fact id comes from a scalar subquery over `fact`, so a key with
        // no stored fact yields NULL and the database refuses the row. The
        // primary key is what rejects it: `fact_id` is NOT NULL because it is
        // the primary key, and the insert never reaches the foreign key. That
        // is why this holds in `alt` as well, which carries the primary key
        // `LIKE ... INCLUDING ALL` copies and none of the foreign keys it
        // does not.
        await expect(index.insert(reference(unsavedRecord))).rejects.toThrow();

        expect(await index.has(reference(unsavedRecord))).toBe(false);
    });
});
