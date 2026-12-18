import { mkdtemp, readdir, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";

import {
    FactRecord,
    FactReference,
    MemoryStore,
    Specification,
    Storage,
    UserIdentity,
    factReferenceEquals
} from "jinaga";

import {
    ContentPolicy,
    ContentService,
    Proof,
    statusOf
} from "../../src/content/content-service";
import { MemoryContentIndex } from "../../src/content/memory-content-index";
import { ContentIndex } from "../../src/content/content-index";
import { FileSystemObjectStore, ObjectStore, contentHash as hashOfBytes } from "../../src/content/object-store";
import { proofErrors } from "../../src/content/proof-bound";
import { confirms } from "../../src/content/proof-confirms";
import { VectorReplay, replayVector } from "./replay";
import {
    ContentDeclaration,
    ContentVector,
    FactId,
    ResponseCode,
    UserId,
    VectorFact,
    holds,
    isReadStep,
    isSaveStep,
    NotReplayedReason,
    isWriteStep,
    loadContentVectors,
    loadVectorsNotReplayed
} from "./vectors";

// jinaga-spec's content vectors decide `ContentService`. Each one replays a
// sequence of saves, writes and reads against a store, and carries the
// oracle's answer for every write and read, so the vectors say what the
// endpoints must answer and in what order they must decide it.
//
// The policy is the vector's own `policy`, as data: the content declarations
// give the hash and the size limit, the writer rules give `mayCreate`, and the
// one distribution rule gives `distributes`. That is the whole point of
// parameterizing the service over a policy — the vectors and production run
// the same code, with the policy derived from different places.
//
// Each vector fails a specific wrong order, which is what makes this a test of
// the order rather than of the outcomes alone. `writer-not-authorized` and
// `repeat-by-refused-writer` go red if 403 comes after 422 or 200,
// `too-large-and-mismatched` goes red if the hash is checked before the size,
// and `no-existence-leak` goes red if the index is read before 403.
//
// The Postgres run of this file is under `integration-test`.

/**
 * The vectors whose answer still differs from the spec's, each by the reason
 * it differs for.
 *
 * The names live in `vectors-not-replayed.json` so that the Postgres run of
 * these same vectors holds itself to the same set from the same file. There
 * are two reasons, and they are not interchangeable. Every vector on the list
 * is replayed, in both runs, and asserted to differ, so neither reason can be
 * emptied without taking each name off it. The file keeps the name it was
 * given when a third reason named vectors that could not be replayed at all.
 *
 * **`read-rule`** — the vector's reads wait on #323, which brings
 * `ContentService.read` to decide by jinaga-spec's read rule. A rule returns a
 * key to a reader when some descendant of the read's specification has the
 * canonical form of some descendant of the rule's share specification, and the
 * rule's user query names the reader under that correspondence
 * (`Rule.returns`, jinaga-spec#88). `VectorPolicy.distributes` below asks the
 * user query alone, because that is all the single-rule policy of the pin
 * before this one could express. Every vector that turns on the share
 * specification therefore reads differently here. Every difference these
 * vectors show is on a `read` step: the writes, the batches and the objects
 * stored agree, which is what says the set is the read rule and nothing else.
 * Each is still replayed, and asserted to differ, so #323 cannot empty the set
 * without taking each name off it.
 *
 * **`proof-bound`** — the vector's read is one RR-1 refuses, and
 * `src/content/proof-bound.ts` finds no error in it, so the read is evaluated
 * and answered rather than refused 400. The clauses it is missing at this pin
 * are pinned by vector in `test/content/proofBoundSpec.ts`, and #334 reports
 * them as a finding (its finding 2). These are replayed and asserted to differ
 * on the same terms as the set above.
 */
const notReplayed: { [name: string]: NotReplayedReason } = loadVectorsNotReplayed();
const awaitingReadRule = Object.keys(notReplayed).filter(name => notReplayed[name] === "read-rule");
const awaitingProofBound = Object.keys(notReplayed).filter(name => notReplayed[name] === "proof-bound");

/** The title of a vector's test, which says what its answer is still waiting on. */
function titleOf(name: string): string {
    const reason = notReplayed[name];
    return reason === undefined ? `answers every step of ${name} as the spec does`
        : reason === "read-rule" ? `still answers a step of ${name} otherwise, waiting on the read rule`
            : `still answers a step of ${name} otherwise, waiting on the RR-1 clauses the proof check lacks`;
}

describe("content service over jinaga-spec's content vectors", () => {
    const vectors = loadContentVectors();
    const answeredAtOnce = vectors.filter(vector => !holds(vector));
    const held = vectors.filter(holds).map(vector => vector.name).sort();
    const decided = answeredAtOnce.filter(vector => notReplayed[vector.name] === undefined);

    it("loads the vectors the oracle answers for", () => {
        // Guards the loop below against silently checking nothing, which is
        // what a mis-joined vector path would otherwise do.
        expect(answeredAtOnce.length).toBeGreaterThan(0);
        expect(answeredAtOnce.some(vector => vector.name === "no-existence-leak")).toBe(true);
    });

    it("names every vector it leaves out, and leaves out nothing else", () => {
        // A name that names no vector would take a vector out of the suite with
        // nothing to show for it, and a vector renamed upstream when the pin
        // moves would do exactly that.
        for (const name of Object.keys(notReplayed)) {
            expect(answeredAtOnce.map(vector => vector.name)).toContain(name);
        }
        // Every reason is one of the two the comment above explains.
        expect(awaitingReadRule.length + awaitingProofBound.length)
            .toBe(Object.keys(notReplayed).length);
        // And the set is the whole of what still differs: every other vector
        // the oracle answers at once is decided below. Which a vector gets is
        // asserted vector by vector, so neither half can quietly stop being
        // true.
        expect(decided.length + Object.keys(notReplayed).length).toBe(answeredAtOnce.length);
    });

    it("gives the reason proof-bound only to a read RR-1 refuses and proofErrors does not", () => {
        // What the reason asserts about a vector, asked of the code rather
        // than of the comment that names it: the spec answers the read 400,
        // and `proofErrors` finds nothing wrong with the proof, so the read is
        // evaluated and answered instead. A clause added to
        // `src/content/proof-bound.ts` turns this red for the vector it now
        // refuses, which is the name that then has to come off the list.
        //
        // Only the count of givens is passed, because that is all any clause
        // reads of them; the other three read the specification alone. A
        // vector whose count were wrong would be refused by that clause, so it
        // would answer 400 and not be on this list at all.
        expect(awaitingProofBound.length).toBeGreaterThan(0);
        for (const name of awaitingProofBound) {
            const vector = answeredAtOnce.find(candidate => candidate.name === name);
            if (vector === undefined) {
                throw new Error(`The vector ${name} is not loaded.`);
            }
            const givens = vector.specification.given.map(given => ({
                type: given.label.type,
                hash: ""
            }));
            expect({ name, errors: proofErrors(vector.specification, givens) })
                .toEqual({ name, errors: [] });
            expect({
                name,
                refused: vector.steps.some(step =>
                    isReadStep(step) && step.expected.status === 400)
            }).toEqual({ name, refused: true });
        }
    });

    it("runs every vector that does not ask for a read to be held", () => {
        // Holding a read is RR-6, which is #261 Phase 3. Until then a store
        // that answers every read at once skips those cases, as the
        // reference harness's uncached store does.
        //
        // Pinning the skipped set is what keeps it from quietly growing. A
        // filter that started skipping more would otherwise take its vectors
        // out of the suite with nothing to show for it, and a vector that
        // gains or loses a hold step when the vendored copies are regenerated
        // shows up here rather than as a test that stopped running.
        expect(held).toEqual([
            "anonymous-not-shared",
            "hold-admitted-at-once",
            "hold-membership-arrives",
            "hold-object-uploaded",
            "hold-revoked",
            "hold-times-out",
            "rules-asked-of-every-feed"
        ]);
    });

    it("names its objects in ASCII, so a character count is a byte count", () => {
        // `maxLength` counts characters and a size limit bounds bytes. The two
        // agree only while every character is one byte, and the whole mapping
        // of `maxLength` onto `maxBytes` rests on that.
        for (const vector of answeredAtOnce) {
            for (const declaration of vector.policy.content) {
                expect(declaredBytes(declaration).length).toBe(declaration.hash.length - 1);
            }
            for (const step of vector.steps) {
                if (isWriteStep(step)) {
                    expect(asciiBytes(step.write.bytes).length).toBe(step.write.bytes.length);
                }
            }
        }
    });

    answeredAtOnce.forEach(vector => {
        const waiting = notReplayed[vector.name] !== undefined;
        it(titleOf(vector.name), async () => {
            const root = await mkdtemp(join(tmpdir(), "content-vectors-"));
            try {
                const storage = new MemoryStore();
                const objects = new FileSystemObjectStore(root);
                const index = new MemoryContentIndex();
                const declared = declaredReferences(vector);
                // The service keeps no state of its own — the storage, the
                // object store and the index hold all of it — so one instance
                // serves every step of the vector.
                const service = new ContentService(
                    storage, objects, index, new VectorPolicy(vector, declared, storage));

                const observed: StepResponse[] = [];
                const expected: StepResponse[] = [];

                await replayVector(vector, envelopes => storage.save(envelopes), async ({ index: at, step, replay }) => {
                    const reference = (id: FactId) => referenceOf(vector, declared, replay, id);
                    if (isWriteStep(step)) {
                        const { user, key, bytes } = step.write;
                        const response = await service.write(
                            identityOf(user),
                            reference(key),
                            Readable.from([asciiBytes(bytes)]));
                        observed.push({ at, status: statusOf(response.code), code: response.code, bytes: undefined });
                        expected.push({ at, status: step.expected.status, code: step.expected.code, bytes: undefined });
                    } else if (isReadStep(step)) {
                        const { user, key, givens } = step.read;
                        const proof: Proof = {
                            specification: vector.specification,
                            givens: givens.map(reference)
                        };
                        const response = await service.read(identityOf(user), reference(key), proof);
                        observed.push({
                            at,
                            status: statusOf(response.code),
                            code: response.code,
                            bytes: response.code === "ok"
                                ? (await readAll(response.content)).toString("utf8")
                                : undefined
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
                            "so this runner cannot replay it.");
                    }
                });

                if (waiting) {
                    // Pinned: the work this vector waits on is still ahead, so
                    // some step of it is answered otherwise. Asserting that
                    // keeps the set honest in both directions — a vector that
                    // starts agreeing fails here and comes off the list, rather
                    // than sitting on it unchecked.
                    expect(observed).not.toEqual(expected);
                    return;
                }
                expect(observed).toEqual(expected);
                await expectObjectsStored(vector, declared, objects, index, root);
            } finally {
                await rm(root, { recursive: true, force: true });
            }
        });
    });
});

/** One step's response, by the step's own index, so a failure names it. */
interface StepResponse {
    readonly at: number;
    readonly status: number;
    /**
     * The code, spelled as the vectors spell it. Every code the service
     * answers is one of those, so an answer assigns straight into this and a
     * code the vectors do not know would not compile. The converse does not
     * hold: `undecided` is what a held read answers (RR-6), and the vectors
     * that ask for one are skipped until #261 Phase 3.
     */
    readonly code: ResponseCode;
    /** The bytes of an `ok` read, and `undefined` for every other answer. */
    readonly bytes: string | undefined;
}

/**
 * The vector's policy, as the service asks for it.
 *
 * Everything here comes out of `vector.policy`. Nothing is configured, which
 * is the property #280 and #281 have to preserve when they derive the same
 * answers from the model instead.
 */
class VectorPolicy implements ContentPolicy {
    constructor(
        private readonly vector: ContentVector,
        private readonly declared: VectorReplay,
        private readonly storage: Storage
    ) { }

    contentHash(fact: FactRecord): string | undefined {
        const declaration = this.declarationOf(fact);
        // The real content hash of the bytes the vector declares, not the
        // vector's `"#plan"` spelling of them, so #275's hash is the one
        // under test here.
        return declaration === undefined ? undefined : hashOfBytes(declaredBytes(declaration));
    }

    maxBytes(fact: FactRecord): number {
        const declaration = this.declarationOf(fact);
        if (declaration === undefined) {
            throw new Error(
                `${fact.type} ${fact.hash} is not content-bearing in ${this.vector.name}, ` +
                "so it has no object for a limit to bound.");
        }
        return declaration.maxLength;
    }

    mayCreate(user: UserIdentity, fact: FactReference): Promise<boolean> {
        const reader = vectorUserId(user);
        return Promise.resolve(this.vector.policy.writers.some(rule =>
            rule.user === reader && this.names(rule.fact, fact)));
    }

    async distributes(user: UserIdentity, _specification: Specification, givens: FactReference[]): Promise<boolean> {
        // A vector carries a list of distribution rules, and one admits a
        // reader when it shares with everyone, or when its user query, read
        // from the read's own givens, yields them. The read's specification
        // says what the reader asks for; the rule says who may have it, so the
        // user query is the proof this check runs.
        //
        // What this does not ask is whether the rule's *share* specification
        // covers what the read asks for: that is the read rule jinaga-spec
        // states (`Rule.returns`, by canonical form), and #323 is where
        // `ContentService` comes to decide by it. Until then a vector that
        // turns on the share specification fails here, and the set of those is
        // pinned by name above.
        const reader = this.declared.reference(vectorUserId(user));
        for (const rule of this.vector.policy.rules) {
            if (rule.user === null) {
                // A rule with no user query shares with everyone.
                return true;
            }
            if (proofErrors(rule.user, givens).length > 0) {
                // `confirms` answers for a bound proof. The read's own proof
                // was held to RR-1 before this, but the user query is a
                // different specification over the same givens, so it gets its
                // own check.
                continue;
            }
            if (rule.user.given.some((given, index) => given.label.type !== givens[index].type)) {
                // The user query takes a given of another type at this
                // position, so running it with the read's givens would ask a
                // question about facts it does not describe, and `Storage.read`
                // refuses such a start outright (`validateGiven`).
                //
                // Which of a rule's givens each of the read's takes is fixed by
                // the correspondence of their canonical forms, which is #323's
                // work; until then a rule whose givens do not line up by
                // position is passed over.
                continue;
            }
            if (reader !== undefined && await confirms(this.storage, rule.user, givens, reader)) {
                return true;
            }
        }
        return false;
    }

    private declarationOf(fact: FactReference): ContentDeclaration | undefined {
        return this.vector.policy.content.find(declaration => this.names(declaration.fact, fact));
    }

    /** Whether the fact the vector calls `id` is this one. */
    private names(id: FactId, fact: FactReference): boolean {
        const reference = this.declared.reference(id);
        return reference !== undefined && factReferenceEquals(reference)(fact);
    }
}

/**
 * The objects the store holds once the vector has run.
 *
 * `expected.objects` names each object by the content key that carries it, and
 * three separate things have to hold for that to be true of this replica:
 *
 * - the index holds exactly the expected keys, which is what `hash-shortcut`
 *   and `spoof-same-hash` turn on: the same bytes under a second fact must not
 *   become readable through it;
 * - each of those keys reads back the expected bytes;
 * - the object store holds no more objects than those bytes hash to, and
 *   nothing is left staged, which is what catches an upload that was committed
 *   rather than discarded, or a staging file that was never cleaned up.
 *
 * The vector lists its objects in the order they were stored. Neither
 * `ContentIndex` nor `ObjectStore` reports an order, so the keys are compared
 * as a set and the order is not checked.
 */
async function expectObjectsStored(
    vector: ContentVector,
    declared: VectorReplay,
    objects: ObjectStore,
    index: ContentIndex,
    root: string
): Promise<void> {
    const expectedByKey = new Map(vector.expected.objects.map(object => [object.key, object.bytes]));
    const observed: { key: FactId; verified: boolean; bytes: string | undefined }[] = [];
    const expected: { key: FactId; verified: boolean; bytes: string | undefined }[] = [];
    for (const key of declaredFactIds(vector)) {
        const reference = declared.reference(key);
        if (reference === undefined) {
            continue;
        }
        const verified = await index.has(reference);
        const declaration = vector.policy.content.find(content => content.fact === key);
        const object = verified && declaration !== undefined
            ? await objects.get(hashOfBytes(declaredBytes(declaration)))
            : undefined;
        observed.push({
            key,
            verified,
            bytes: object === undefined ? undefined : (await readAll(object)).toString("utf8")
        });
        expected.push({
            key,
            verified: expectedByKey.has(key),
            bytes: expectedByKey.get(key)
        });
    }
    expect(observed).toEqual(expected);

    // The count rather than the names: the location of an object is derived
    // from its hash inside the object store, and spelling that derivation out
    // again here would be a second copy of it. Every expected object was just
    // read back through `get`, so a count that matches pins the set.
    const distinctObjects = new Set(vector.expected.objects.map(object => hashOfBytes(asciiBytes(object.bytes))));
    expect(await fileCount(join(root, "objects"))).toBe(distinctObjects.size);
    expect(await fileCount(join(root, "staging"))).toBe(0);
}

/**
 * The reference of every fact the vector declares, in any batch, together with
 * the facts its steps name that no batch declares at all.
 *
 * The references `replayVector` records are the facts the store took, and a
 * request can name one it did not: `fact-missing` writes to a key that has not
 * arrived, `batch-not-fresh` writes to one whose batch the store rejected, and
 * `given-arrives` reads from a given that arrives in a later batch. A fact's
 * reference follows from its declaration, so one pass over every save step
 * names all of those, and the reference a step uses before the fact arrives is
 * the same one it has afterwards.
 */
function declaredReferences(vector: ContentVector): VectorReplay {
    const declared = new VectorReplay(vector.name);
    for (const step of vector.steps) {
        if (isSaveStep(step)) {
            declared.declare(step.save);
        }
    }
    declared.declare(undeclaredFacts(vector, declared));
    return declared;
}

/**
 * The facts a step names that no batch of the vector declares.
 *
 * A read's given can name a fact that is simply not there, which is the case
 * `given-not-in-store` exists to describe. The proof says what type it expects
 * at that position, and a fact no batch declares has no predecessors, so the
 * fact is determined and its reference is derived exactly as a declared one's
 * is.
 *
 * A key, or a given past the end of the specification's givens, carries no
 * type the vector states. No vector names one, and a vector that did would
 * need the oracle to say what that fact is, so this reports it rather than
 * inventing a type.
 */
function undeclaredFacts(vector: ContentVector, declared: VectorReplay): VectorFact[] {
    const facts: VectorFact[] = [];
    function add(id: FactId, type: string | undefined, role: string): void {
        if (declared.reference(id) !== undefined || facts.some(fact => fact.id === id)) {
            return;
        }
        if (type === undefined) {
            throw new Error(
                `${vector.name} names ${role} ${id}, which no batch declares and ` +
                "whose type the vector does not state.");
        }
        facts.push({ id, type, predecessors: [] });
    }
    for (const step of vector.steps) {
        if (isWriteStep(step)) {
            add(step.write.key, undefined, "write key");
        } else if (isReadStep(step)) {
            add(step.read.key, undefined, "read key");
            step.read.givens.forEach((given, position) => {
                const declaration = vector.specification.given[position];
                add(given, declaration === undefined ? undefined : declaration.label.type, `given ${position}`);
            });
        }
    }
    return facts;
}

/** Every fact id the vector declares, and every key it expects an object for. */
function declaredFactIds(vector: ContentVector): FactId[] {
    const ids = new Set<FactId>(vector.expected.objects.map(object => object.key));
    for (const step of vector.steps) {
        if (isSaveStep(step)) {
            for (const fact of step.save) {
                ids.add(fact.id);
            }
        }
    }
    return [...ids];
}

/**
 * The reference the vector's id `id` names, as the declaration pass derived it.
 *
 * The two passes compute the same references from the same declarations, and
 * everything the runner does rests on that, so a disagreement is reported
 * rather than silently preferred one way.
 */
function referenceOf(
    vector: ContentVector,
    declared: VectorReplay,
    stored: VectorReplay,
    id: FactId
): FactReference {
    const reference = declared.reference(id);
    if (reference === undefined) {
        throw new Error(`No declaration in ${vector.name} names fact ${id}.`);
    }
    const inStore = stored.reference(id);
    if (inStore !== undefined && !factReferenceEquals(reference)(inStore)) {
        throw new Error(
            `Fact ${id} of ${vector.name} is ${reference.type} ${reference.hash} by ` +
            `declaration and ${inStore.type} ${inStore.hash} in the store.`);
    }
    return reference;
}

/**
 * The identity a request was authenticated as, from the user a vector names.
 *
 * A vector names a user by the id of their `Jinaga.User` fact, and `null` when
 * the request carries no valid token. The runner mints an identity from that
 * id and {@link vectorUserId} reads it back, so the two spellings of one user
 * cannot drift apart.
 */
function identityOf(user: UserId | null): UserIdentity | null {
    return user === null ? null : { provider, id: String(user) };
}

function vectorUserId(user: UserIdentity): UserId {
    if (user.provider !== provider) {
        throw new Error(`A vector's users come from ${provider}, not ${JSON.stringify(user.provider)}.`);
    }
    return Number(user.id);
}

const provider = "jinaga-spec";

/**
 * The object a content declaration names.
 *
 * The vectors spell a content hash as `"#"` followed by the bytes (`policyOf`
 * in jinaga-spec's `run-content-vectors.ts`), so a declaration of `"#plan"`
 * names the bytes `plan`. The runner hashes those bytes for real, which is
 * what puts #275's content hash under test rather than the spelling.
 */
function declaredBytes(declaration: ContentDeclaration): Buffer {
    if (!declaration.hash.startsWith("#")) {
        throw new Error(
            "A vector's content hash is \"#\" followed by the bytes, so it cannot be " +
            `${JSON.stringify(declaration.hash)}.`);
    }
    return asciiBytes(declaration.hash.slice(1));
}

/** The bytes of a vector's text, which the vectors keep to ASCII. */
function asciiBytes(text: string): Buffer {
    const bytes = Buffer.from(text, "utf8");
    if (bytes.length !== text.length) {
        throw new Error(`A vector's bytes are ASCII, so ${JSON.stringify(text)} cannot be among them.`);
    }
    return bytes;
}

async function readAll(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
}

/** The number of files under `directory`, at any depth, or 0 if it is absent. */
async function fileCount(directory: string): Promise<number> {
    let entries;
    try {
        entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return 0;
        }
        throw error;
    }
    let count = 0;
    for (const entry of entries) {
        count += entry.isDirectory() ? await fileCount(join(directory, entry.name)) : 1;
    }
    return count;
}
