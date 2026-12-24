const fs = require('fs');
const path = require('path');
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
// Issue #290. Creating a database and altering a constraint is maintenance,
// which the application role is not granted. The cascade tests at the bottom
// of this file run as the database's owner.
const adminConnectionString = `postgresql://postgres:superuser@${host}:5432/integrationtest`;

// The schema as it is committed, copied beside the built package by run.sh.
// The repair test runs the real file rather than a copy of its statements, so
// an edit to it shows up here.
const setupSqlPath = path.join(__dirname, 'jinaga-server', 'setup.sql');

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

// Issue #290. Purge deletes rows from `fact` alone and leaves every table that
// references `fact` to cascade, so a `content` row has to go with its fact.
// Before the cascade, `fk_fact_id` carried PostgreSQL's default NO ACTION and
// the delete raised a foreign key violation instead, which abandoned the whole
// statement: one statement purges every target under a root, so no target was
// purged, not only the content key's fact.
//
// These run against `public` only. `integration-test/postgres/3-alt-schema.sh`
// copies each table with `LIKE ... INCLUDING ALL`, which carries no foreign
// key, so `alt` has no constraint to cascade and nothing here to observe.
describe('A purge that reaches a content key', () => {
    const documentType = `CP${suffix}.Document`;
    const pageType = `CP${suffix}.Page`;
    const archivedType = `CP${suffix}.Document.Archived`;

    const document = { type: documentType, id: `doc-${suffix}` };
    const page = { type: pageType, document, name: 'page.png', contentHash };
    const archived = { type: archivedType, document };

    function last(fact) {
        return dehydrateFact(fact).slice(-1)[0];
    }

    function envelopes(facts) {
        const records = [];
        for (const fact of facts) {
            for (const record of dehydrateFact(fact)) {
                if (!records.some(r => r.type === record.type && r.hash === record.hash)) {
                    records.push(record);
                }
            }
        }
        return records.map(fact => ({ fact, signatures: [] }));
    }

    async function factExists(record) {
        const { rows } = await pool.query(
            `SELECT 1 FROM public.fact f
             JOIN public.fact_type t ON t.fact_type_id = f.fact_type_id
             WHERE t.name = $1 AND f.hash = $2`,
            [record.type, record.hash]);
        return rows.length > 0;
    }

    it('removes the content row with the fact it names', async () => {
        const store = new PostgresStore(pool, 'public');
        const index = new PostgresContentIndex(pool, 'public');
        await store.save(envelopes([page, archived]));
        expect(await index.insert(reference(last(page)))).toEqual('inserted');
        expect(await index.has(reference(last(page)))).toBe(true);

        // The page is a descendant of the document and is neither the trigger
        // nor an ancestor of it, so it is the one target of this purge.
        const purged = await store.purgeDescendants(
            reference(last(document)), [reference(last(archived))]);

        expect(purged).toEqual(1);
        expect(await factExists(last(page))).toBe(false);
        expect(await index.has(reference(last(page)))).toBe(false);
        // The purge spares the root and the trigger, so the statement deleted
        // the target alone rather than everything under the root.
        expect(await factExists(last(document))).toBe(true);
        expect(await factExists(last(archived))).toBe(true);
    });

    it('is performed for an application user holding no DELETE on content', async () => {
        // PostgreSQL runs a referential action as the constraint's owner, so
        // the cascade needs no grant beyond the ones grant.sql already gives.
        // The purge above ran as `dev`; this records what `dev` holds, so a
        // grant added to make the cascade work would show up as a change here
        // rather than passing unnoticed.
        const { rows } = await pool.query(
            `SELECT privilege_type FROM information_schema.role_table_grants
             WHERE table_schema = 'public' AND table_name = 'content'
               AND grantee = 'dev'
             ORDER BY privilege_type`);

        expect(rows.map(row => row.privilege_type)).toEqual(['INSERT', 'SELECT']);
    });
});

// Issue #290. A database created before the cascade holds `fk_fact_id` with no
// delete action, and running setup.sql again is how such a database is brought
// forward. This runs on a database of its own: it alters a constraint and runs
// the schema from scratch, and the integration database is shared.
describe('Running setup.sql on a database whose content key does not cascade', () => {
    const databaseName = `content_cascade_${suffix}`;
    let adminPool;
    let scratchPool;

    async function deleteRule(withPool) {
        const { rows } = await withPool.query(
            `SELECT confdeltype FROM pg_constraint
             WHERE conname = 'fk_fact_id'
               AND conrelid = 'public.content'::regclass`);
        expect(rows.length).toBe(1);
        return rows[0].confdeltype;
    }

    async function runSetupSql(withPool) {
        await withPool.query(fs.readFileSync(setupSqlPath, 'utf8'));
    }

    beforeAll(async () => {
        adminPool = new Pool({ connectionString: adminConnectionString });
        await adminPool.query(`CREATE DATABASE ${databaseName}`);
        scratchPool = new Pool({
            connectionString: adminConnectionString.replace(
                /\/integrationtest$/, `/${databaseName}`)
        });
    });

    afterAll(async () => {
        if (scratchPool) {
            await scratchPool.end();
        }
        if (adminPool) {
            await adminPool.query(`DROP DATABASE IF EXISTS ${databaseName}`);
            await adminPool.end();
        }
    });

    it('leaves the constraint cascading', async () => {
        await runSetupSql(scratchPool);
        expect(await deleteRule(scratchPool)).toEqual('c');

        // The state a database created before the cascade is in. Dropping and
        // re-adding the constraint without a delete action is how a test gets
        // one; setup.sql is what puts it right.
        await scratchPool.query(`ALTER TABLE public.content DROP CONSTRAINT fk_fact_id`);
        await scratchPool.query(
            `ALTER TABLE public.content ADD CONSTRAINT fk_fact_id
             FOREIGN KEY (fact_id) REFERENCES public.fact (fact_id)`);
        expect(await deleteRule(scratchPool)).toEqual('a');

        await runSetupSql(scratchPool);

        expect(await deleteRule(scratchPool)).toEqual('c');
    }, 120000);
});
