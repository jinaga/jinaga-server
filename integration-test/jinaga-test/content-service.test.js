const { mkdtempSync, readdirSync, readFileSync, rmSync } = require('fs');
const { tmpdir } = require('os');
const { join } = require('path');
const { Readable } = require('stream');
const { Pool } = require('pg');
const { computeHash, factReferenceEquals } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');
// The content modules are not part of the package's public API (#276), so they
// are reached by their compiled paths.
const { ContentService, statusOf } = require('./jinaga-server/dist/content/content-service');
const { FileSystemObjectStore, contentHash: hashOfBytes } = require('./jinaga-server/dist/content/object-store');
const { PostgresContentIndex } = require('./jinaga-server/dist/content/postgres-content-index');
const { proofErrors } = require('./jinaga-server/dist/content/proof-bound');
const { confirms } = require('./jinaga-server/dist/content/proof-confirms');

// The same conformance run as test/content/contentVectorsSpec.ts, against the
// Postgres stack: `PostgresStore` for the facts and `PostgresContentIndex` for
// the keys, with the file-system object store in a temp directory as the Jest
// run uses. `ContentService` reaches both through interfaces, so the Jest run
// shows it over memory and this one shows it over Postgres, where `confirms`
// goes through specification-sql.ts.
//
// The vectors are the ones test/content/jinaga-spec.ref pins. run.sh copies
// test/content into the image beside dist, so this run and the Jest run read
// the same files rather than two copies of them. The replay and the vector
// policy are written again here because this package is plain JavaScript in
// its own image and cannot import the TypeScript ones; the set of vectors left
// out, and the vectors themselves, are read from files rather than written
// again.
//
// This is also the Postgres coverage of `confirms`, which `policyOf` calls for
// every read of every vector below. content-confirms.test.js checked it
// against the per-read `yields` oracle until jinaga-spec#88 replaced the
// criterion and that field went with it.

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

const pool = new Pool({ connectionString });

const vectorDirectory = join(__dirname, 'jinaga-server', 'content', 'vectors', 'content');

// Facts are immutable and a content row is keyed by fact id, so a rerun
// against the same volume would find the previous run's keys already
// recorded and answer `already_stored` where the vector expects `stored`.
// Each run carries its own name into the fields, so one run's facts, and
// therefore its keys, are not another's.
const run = Math.random().toString(36).slice(2, 10);

const provider = 'jinaga-spec';

function loadContentVectors() {
    return readdirSync(vectorDirectory)
        .filter(file => file.endsWith('.json'))
        .sort()
        .map(file => JSON.parse(readFileSync(join(vectorDirectory, file), 'utf8')));
}

/**
 * The content vectors whose answer still differs from the spec's, each by the
 * reason it differs for: `read-rule` for a vector whose reads wait on #323,
 * and `proof-bound` for one whose read RR-1 refuses whereas
 * src/content/proof-bound.ts finds no error in it. contentVectorsSpec.ts
 * carries what each reason means. Every vector on the list is replayed here
 * and asserted to differ, as it is in the Jest run.
 *
 * Read from the file the Jest run reads, which run.sh copies into this image
 * beside the vectors, so one list governs both runs.
 */
function loadVectorsNotReplayed() {
    return JSON.parse(readFileSync(
        join(__dirname, 'jinaga-server', 'content', 'vectors-not-replayed.json'), 'utf8'));
}

const notReplayed = loadVectorsNotReplayed();
const awaitingReadRule = Object.keys(notReplayed).filter(name => notReplayed[name] === 'read-rule');
const awaitingProofBound = Object.keys(notReplayed).filter(name => notReplayed[name] === 'proof-bound');

/** The title of a vector's test, which says what its answer is still waiting on. */
function titleOf(name) {
    const reason = notReplayed[name];
    return reason === undefined ? `answers every step of ${name} as the spec does`
        : reason === 'read-rule' ? `still answers a step of ${name} otherwise, waiting on the read rule`
            : `still answers a step of ${name} otherwise, waiting on the RR-1 clauses the proof check lacks`;
}

/** A vector with a hold or a tick, which only a store that holds (RR-6) runs. */
function holds(vector) {
    return vector.steps.some(step => 'hold' in step || 'tick' in step);
}

/**
 * The references of a vector's facts.
 *
 * A fact carries the vector's name and the vector's own id in its fields, so
 * that one vector's facts are distinct from another's and from a fact of the
 * same type with no fields. The Postgres store holds every vector's facts at
 * once, so without the name the `Deleted` of one vector would answer the read
 * of another.
 */
function newReferences(name) {
    const references = new Map();

    function record(fact) {
        const predecessors = {};
        for (const predecessor of fact.predecessors) {
            const reference = references.get(predecessor.id);
            if (reference === undefined) {
                return undefined;
            }
            predecessors[predecessor.role] = [...(predecessors[predecessor.role] || []), reference];
        }
        const fields = fact.type === 'Jinaga.User'
            ? { vector: name, id: fact.id, publicKey: `---PUBLIC KEY ${fact.id}---` }
            : { vector: name, id: fact.id };
        const hash = computeHash(fields, predecessors);
        references.set(fact.id, { type: fact.type, hash });
        return { fact: { type: fact.type, hash, predecessors, fields }, signatures: [] };
    }

    return {
        reference: id => references.get(id),
        /**
         * Record the references of facts without producing their envelopes,
         * for a batch the store does not take. A fact whose predecessors are
         * not yet recorded is skipped: a batch that is not `closed` names one
         * that is not in the store, and a later batch declares it.
         */
        declare(facts) {
            for (const fact of facts) {
                if (references.has(fact.id)) {
                    // The first declaration of an id wins. A batch that gives
                    // one id to two different facts is refused whole
                    // (`batch-ids-not-unique`), so the second never enters the
                    // store and the id goes on naming the first.
                    continue;
                }
                record(fact);
            }
        },
        envelopes(facts) {
            return facts.map(fact => {
                const envelope = record(fact);
                if (envelope === undefined) {
                    throw new Error(`Fact ${fact.id} names a predecessor that is not in the store.`);
                }
                return envelope;
            });
        }
    };
}

/**
 * The reference of every fact the vector declares, in any batch, together with
 * the facts its steps name that no batch declares at all.
 *
 * A request can name a fact the store does not hold: `fact-missing` writes to
 * a key that has not arrived, `batch-not-fresh` writes to one whose batch the
 * store rejected, `given-arrives` reads from a given that arrives later, and
 * `given-not-in-store` reads from one the vector never declares. A fact's
 * reference follows from its declaration, so the reference a step uses before
 * the fact arrives is the one it has afterwards.
 */
function declaredReferences(vector, name) {
    const declared = newReferences(name);
    for (const step of vector.steps) {
        if ('save' in step) {
            declared.declare(step.save);
        }
    }
    declared.declare(undeclaredFacts(vector, declared));
    return declared;
}

function undeclaredFacts(vector, declared) {
    const facts = [];
    function add(id, type, role) {
        if (declared.reference(id) !== undefined || facts.some(fact => fact.id === id)) {
            return;
        }
        if (type === undefined) {
            throw new Error(
                `${vector.name} names ${role} ${id}, which no batch declares and ` +
                'whose type the vector does not state.');
        }
        facts.push({ id, type, predecessors: [] });
    }
    for (const step of vector.steps) {
        if ('write' in step) {
            add(step.write.key, undefined, 'write key');
        } else if ('read' in step) {
            add(step.read.key, undefined, 'read key');
            step.read.givens.forEach((given, position) => {
                const declaration = vector.specification.given[position];
                add(given, declaration === undefined ? undefined : declaration.label.type, `given ${position}`);
            });
        }
    }
    return facts;
}

/**
 * The bytes of a vector's text, which the vectors keep to ASCII. `maxLength`
 * counts characters and a size limit bounds bytes, and the two agree only
 * while every character is one byte.
 */
function asciiBytes(text) {
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.length !== text.length) {
        throw new Error(`A vector's bytes are ASCII, so ${JSON.stringify(text)} cannot be among them.`);
    }
    return bytes;
}

/**
 * The object a content declaration names. The vectors spell a content hash as
 * `"#"` followed by the bytes, so `"#plan"` names the bytes `plan`, and the
 * runner hashes those for real.
 */
function declaredBytes(declaration) {
    if (!declaration.hash.startsWith('#')) {
        throw new Error(
            'A vector\'s content hash is "#" followed by the bytes, so it cannot be ' +
            `${JSON.stringify(declaration.hash)}.`);
    }
    return asciiBytes(declaration.hash.slice(1));
}

/** The vector's policy, as the service asks for it. Nothing here is configured. */
function policyOf(vector, declared, storage) {
    function names(id, fact) {
        const reference = declared.reference(id);
        return reference !== undefined && factReferenceEquals(reference)(fact);
    }
    function declarationOf(fact) {
        return vector.policy.content.find(declaration => names(declaration.fact, fact));
    }
    return {
        contentHash(fact) {
            const declaration = declarationOf(fact);
            return declaration === undefined ? undefined : hashOfBytes(declaredBytes(declaration));
        },
        maxBytes(fact) {
            const declaration = declarationOf(fact);
            if (declaration === undefined) {
                throw new Error(
                    `${fact.type} ${fact.hash} is not content-bearing in ${vector.name}, ` +
                    'so it has no object for a limit to bound.');
            }
            return declaration.maxLength;
        },
        async mayCreate(user, fact) {
            const reader = vectorUserId(user);
            return vector.policy.writers.some(rule => rule.user === reader && names(rule.fact, fact));
        },
        async distributes(user, _specification, givens) {
            // A vector carries a list of rules, and one admits a reader when it
            // shares with everyone, or when its user query, read from the
            // read's own givens, yields them. What this does not ask is whether
            // the rule's share specification covers what the read asks for:
            // that is the read rule jinaga-spec states, and #323 is where
            // `ContentService` comes to decide by it. Until then a vector that
            // turns on the share specification reads differently here, and
            // those are pinned in vectors-not-replayed.json under `read-rule`.
            const reader = declared.reference(vectorUserId(user));
            for (const rule of vector.policy.rules) {
                if (rule.user === null) {
                    return true;
                }
                if (proofErrors(rule.user, givens).length > 0) {
                    continue;
                }
                if (rule.user.given.some((given, index) => given.label.type !== givens[index].type)) {
                    // The user query takes a given of another type at this
                    // position, so running it with the read's givens would ask
                    // a question about facts it does not describe, and
                    // `Storage.read` refuses such a start outright
                    // (`validateGiven`). Which of a rule's givens each of the
                    // read's takes is fixed by the correspondence of their
                    // canonical forms, which is #323's work.
                    continue;
                }
                if (reader !== undefined && await confirms(storage, rule.user, givens, reader)) {
                    return true;
                }
            }
            return false;
        }
    };
}

function identityOf(user) {
    return user === null ? null : { provider, id: String(user) };
}

function vectorUserId(user) {
    if (user.provider !== provider) {
        throw new Error(`A vector's users come from ${provider}, not ${JSON.stringify(user.provider)}.`);
    }
    return Number(user.id);
}

async function readAll(stream) {
    const chunks = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

/** The number of files under `directory`, at any depth, or 0 if it is absent. */
function fileCount(directory) {
    let entries;
    try {
        entries = readdirSync(directory, { withFileTypes: true });
    } catch (error) {
        if (error.code === 'ENOENT') {
            return 0;
        }
        throw error;
    }
    return entries.reduce((count, entry) =>
        count + (entry.isDirectory() ? fileCount(join(directory, entry.name)) : 1), 0);
}

function declaredFactIds(vector) {
    const ids = new Set(vector.expected.objects.map(object => object.key));
    for (const step of vector.steps) {
        if ('save' in step) {
            for (const fact of step.save) {
                ids.add(fact.id);
            }
        }
    }
    return [...ids];
}

describe('content service over PostgresStore', () => {
    let storage;
    let index;
    const allVectors = loadContentVectors();
    const vectors = allVectors.filter(vector => !holds(vector));
    const held = allVectors.filter(holds).map(vector => vector.name).sort();
    const decided = vectors.filter(vector => notReplayed[vector.name] === undefined);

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

    it('runs every vector that does not ask for a read to be held', () => {
        // Holding a read is RR-6, which is #261 Phase 3. Until then a store
        // that answers every read at once skips those cases.
        //
        // Pinning the skipped set is what keeps the Postgres coverage from
        // shrinking unnoticed, as it does in test/content/contentVectorsSpec.ts.
        // The guard above only says that something ran, so a broader filter, or
        // a vector that gains a hold step when the vendored copies are
        // regenerated, would take cases out of this suite with nothing to show
        // for it.
        expect(held).toEqual([
            'anonymous-not-shared',
            'hold-admitted-at-once',
            'hold-membership-arrives',
            'hold-object-uploaded',
            'hold-revoked',
            'hold-times-out',
            'rules-asked-of-every-feed'
        ]);
    });

    it('names every vector it leaves out, and leaves out nothing else', () => {
        // The same set the Jest run holds itself to, read from the same file,
        // so the two runs cannot drift apart over which vectors are left out.
        for (const name of Object.keys(notReplayed)) {
            expect(vectors.map(vector => vector.name)).toContain(name);
        }
        expect(awaitingReadRule.length + awaitingProofBound.length)
            .toBe(Object.keys(notReplayed).length);
        expect(decided.length + Object.keys(notReplayed).length).toBe(vectors.length);
    });

    vectors.forEach(vector => {
        const waiting = notReplayed[vector.name] !== undefined;
        it(titleOf(vector.name), async () => {
            const root = mkdtempSync(join(tmpdir(), 'content-vectors-'));
            try {
                const name = `${vector.name}-${run}`;
                const objects = new FileSystemObjectStore(root);
                const declared = declaredReferences(vector, name);
                const stored = newReferences(name);
                const service = new ContentService(
                    storage, objects, index, policyOf(vector, declared, storage));

                const observed = [];
                const expected = [];

                function reference(id) {
                    const result = declared.reference(id);
                    if (result === undefined) {
                        throw new Error(`No declaration in ${vector.name} names fact ${id}.`);
                    }
                    return result;
                }

                for (let at = 0; at < vector.steps.length; at++) {
                    const step = vector.steps[at];
                    if ('save' in step) {
                        // A batch adds exactly the facts its `new` list names,
                        // and only when it is `closed` and `idsUnique`: the
                        // oracle answers all three for the store before it, and
                        // a batch that is not both is not stored at all.
                        if (step.closed && step.idsUnique) {
                            await storage.save(stored.envelopes(step.new.map(id => {
                                const fact = step.save.find(candidate => candidate.id === id);
                                if (fact === undefined) {
                                    throw new Error(
                                        `The batch's new list names fact ${id}, which the batch does not carry.`);
                                }
                                return fact;
                            })));
                        }
                        continue;
                    }
                    if ('write' in step) {
                        const response = await service.write(
                            identityOf(step.write.user),
                            reference(step.write.key),
                            Readable.from([asciiBytes(step.write.bytes)]));
                        observed.push({ at, status: statusOf(response.code), code: response.code, bytes: undefined });
                        expected.push({ at, status: step.expected.status, code: step.expected.code, bytes: undefined });
                    } else if ('read' in step) {
                        const response = await service.read(
                            identityOf(step.read.user),
                            reference(step.read.key),
                            {
                                specification: vector.specification,
                                givens: step.read.givens.map(reference)
                            });
                        observed.push({
                            at,
                            status: statusOf(response.code),
                            code: response.code,
                            bytes: response.code === 'ok' ? (await readAll(response.content)).toString('utf8') : undefined
                        });
                        expected.push({
                            at,
                            status: step.expected.status,
                            code: step.expected.code,
                            bytes: step.expected.bytes
                        });
                    } else {
                        throw new Error(
                            `Step ${at} of ${vector.name} is neither a write nor a read, ` +
                            'so this runner cannot replay it.');
                    }
                }

                if (waiting) {
                    // Pinned: the work this vector waits on is still ahead, so
                    // some step of it is answered otherwise. Asserting that
                    // keeps the set honest in both directions, as the Jest run
                    // does.
                    expect(observed).not.toEqual(expected);
                    return;
                }

                expect(observed).toEqual(expected);

                // The objects the store holds once the vector has run. The
                // index must hold exactly the expected keys, each must read
                // back the expected bytes, and the object store must hold no
                // more objects than those bytes hash to, with nothing left
                // staged.
                const expectedByKey = new Map(vector.expected.objects.map(object => [object.key, object.bytes]));
                const observedObjects = [];
                const expectedObjects = [];
                for (const key of declaredFactIds(vector)) {
                    const factReference = declared.reference(key);
                    if (factReference === undefined) {
                        continue;
                    }
                    const verified = await index.has(factReference);
                    const declaration = vector.policy.content.find(content => content.fact === key);
                    const object = verified && declaration !== undefined
                        ? await objects.get(hashOfBytes(declaredBytes(declaration)))
                        : undefined;
                    observedObjects.push({
                        key,
                        verified,
                        bytes: object === undefined ? undefined : (await readAll(object)).toString('utf8')
                    });
                    expectedObjects.push({
                        key,
                        verified: expectedByKey.has(key),
                        bytes: expectedByKey.get(key)
                    });
                }
                expect(observedObjects).toEqual(expectedObjects);

                const distinctObjects = new Set(
                    vector.expected.objects.map(object => hashOfBytes(asciiBytes(object.bytes))));
                expect(fileCount(join(root, 'objects'))).toBe(distinctObjects.size);
                expect(fileCount(join(root, 'staging'))).toBe(0);
            } finally {
                rmSync(root, { recursive: true, force: true });
            }
        });
    });
});
