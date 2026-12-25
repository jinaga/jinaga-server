import { readdir } from "fs/promises";
import { join } from "path";
import { Readable } from "stream";

import {
    FactRecord,
    FactReference,
    Storage,
    UserIdentity,
    factReferenceEquals
} from "jinaga";

import type { ContentIndex } from "../../src/content/content-index";
import type { ContentDistributionRule, ContentReadRule } from "../../src/content/content-read-rule";
import type {
    ContentPolicy,
    ContentService,
    Proof,
    ResponseCode as ServiceResponseCode
} from "../../src/content/content-service";
import type { ObjectStore } from "../../src/content/object-store";
import { VectorReplay, replayVector } from "./replay";
import {
    ContentDeclaration,
    ContentVector,
    FactId,
    ResponseCode,
    UserId,
    VectorFact,
    VectorStep,
    firstHeldStep,
    isReadStep,
    isSaveStep,
    isWriteStep
} from "./vectors";

/**
 * One conformance run of jinaga-spec's content vectors, over whichever stack a
 * runner builds.
 *
 * Two runners replay these vectors: `contentVectorsSpec.ts` over `MemoryStore`
 * under Jest, and `integration-test/jinaga-test/content-service.test.js` over
 * `PostgresStore`. Everything that reads a vector lives here, so that a fix to
 * how a vector is read reaches both of them instead of leaving one replaying
 * the old reading (#308). A runner keeps only what differs: the storage, the
 * object store and the index it builds, the name its facts carry, and the build
 * it reaches the server's own content modules through.
 *
 * The Postgres runner reaches this module through the compiled output of
 * `tsconfig.integration.json`, which `integration-test/run.sh` builds and
 * copies into the test image beside `dist`.
 *
 * Nothing here asserts. Each method returns what was observed beside what the
 * vector says to expect, and the runner compares them, so a failure names the
 * suite it belongs to.
 */

/**
 * The server's own content modules, as a runner reaches them.
 *
 * The content modules are not part of the package's public API (#276), so
 * neither runner imports them by package name: the Jest run reaches the
 * TypeScript under `src/`, which ts-jest compiles, and the Postgres run
 * reaches `dist/`, the build its image carries. This module takes them rather
 * than importing either, so that each run goes on asking the build it means to
 * test rather than a third compilation made for this module's sake.
 *
 * Every type it needs still comes from `src/content` by a type-only import, so
 * the real `ContentPolicy`, `Proof` and `ContentService` are what the code
 * below is checked against.
 */
export interface ContentModules {
    /** `ContentReadRule` from `src/content/content-read-rule`. */
    readonly ContentReadRule: new (storage: Storage, rules: ContentDistributionRule[]) => ContentReadRule;
    /** `contentHash` from `src/content/object-store`. */
    readonly contentHash: (bytes: Buffer) => string;
    /** `statusOf` from `src/content/content-service`. */
    readonly statusOf: (code: ServiceResponseCode) => number;
}

/** One step's response, by the step's own index, so a failure names it. */
export interface StepResponse {
    readonly at: number;
    readonly status: number;
    /**
     * The code, spelled as the vectors spell it. Every code the service
     * answers is one of those, so an answer assigns straight into this and a
     * code the vectors do not know would not compile. The converse does not
     * hold: `undecided` is what a held read answers (RR-6), and no replay
     * reaches a held read until #261 Phase 3.
     */
    readonly code: ResponseCode;
    /** The bytes of an `ok` read, and `undefined` for every other answer. */
    readonly bytes: string | undefined;
}

/** What a runner compares after a replay: one pair of lists, step by step. */
export interface StepComparison {
    readonly observed: StepResponse[];
    readonly expected: StepResponse[];
}

/** One content key, and what the replica holds for it. */
export interface StoredObjectRow {
    readonly key: FactId;
    readonly verified: boolean;
    readonly bytes: string | undefined;
}

/**
 * What the replica holds once the vector has run, and what the vector says it
 * should hold.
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
 *
 * `objectCount` is the number of files the object store holds, against
 * `distinctObjects`, the number of distinct objects the vector expects. The
 * count rather than the names: the location of an object is derived from its
 * hash inside the object store, and spelling that derivation out again here
 * would be a second copy of it. Every expected object is read back through
 * `get`, so a count that matches pins the set.
 *
 * A vector's expected objects describe its last step, so they say nothing
 * about the store as a cut-short replay leaves it. A runner asks for this only
 * where it replayed the vector whole.
 */
export interface StoredObjectsComparison {
    readonly observed: StoredObjectRow[];
    readonly expected: StoredObjectRow[];
    readonly objectCount: number;
    readonly distinctObjects: number;
    readonly stagingCount: number;
}

/** A conformance run over one runner's build of the content modules. */
export class VectorRunner {
    constructor(private readonly modules: ContentModules) { }

    /**
     * The vector's policy, as the service asks for it.
     *
     * Everything here comes out of `vector.policy`. Nothing is configured,
     * which is the property #280 and #281 have to preserve when they derive
     * the same answers from the model instead.
     */
    policy(vector: ContentVector, declared: VectorReplay, storage: Storage): ContentPolicy {
        return new VectorPolicy(this.modules, vector, declared, storage);
    }

    /**
     * Replay `vector` through `service`, saving to `storage`, up to its first
     * `hold` or `tick` step.
     *
     * `declared` carries the reference of every fact the replay names,
     * including the ones no batch stores, and its name is the name the
     * replayed facts carry.
     */
    async run(
        vector: ContentVector,
        storage: Storage,
        service: ContentService,
        declared: VectorReplay
    ): Promise<StepComparison> {
        const { statusOf } = this.modules;
        const observed: StepResponse[] = [];
        const expected: StepResponse[] = [];

        await replayVector(
            vector,
            envelopes => storage.save(envelopes),
            async ({ index: at, step, replay }) => {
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
            },
            firstHeldStep(vector),
            declared.name);

        return { observed, expected };
    }

    /** See {@link StoredObjectsComparison}. */
    async storedObjects(
        vector: ContentVector,
        declared: VectorReplay,
        objects: ObjectStore,
        index: ContentIndex,
        root: string
    ): Promise<StoredObjectsComparison> {
        const { contentHash } = this.modules;
        const expectedByKey = new Map(vector.expected.objects.map(object => [object.key, object.bytes]));
        const observed: StoredObjectRow[] = [];
        const expected: StoredObjectRow[] = [];
        for (const key of declaredFactIds(vector)) {
            const reference = declared.reference(key);
            if (reference === undefined) {
                continue;
            }
            const verified = await index.has(reference);
            const declaration = vector.policy.content.find(content => content.fact === key);
            const object = verified && declaration !== undefined
                ? await objects.get(contentHash(declaredBytes(declaration)))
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
        return {
            observed,
            expected,
            objectCount: await fileCount(join(root, "objects")),
            distinctObjects: new Set(
                vector.expected.objects.map(object => contentHash(asciiBytes(object.bytes)))).size,
            stagingCount: await fileCount(join(root, "staging"))
        };
    }
}

class VectorPolicy implements ContentPolicy {
    /**
     * The read rule over the vector's own rules.
     *
     * It is the implementation production asks
     * (`src/content/content-read-rule.ts`, through
     * `ConfiguredContentPolicy`), given the vector's rules instead of the
     * configured ones. The vectors decide the rule, so a second
     * implementation of it here would decide nothing (Constitution,
     * Article 4).
     */
    private readonly rule: ContentReadRule;

    constructor(
        private readonly modules: ContentModules,
        private readonly vector: ContentVector,
        private readonly declared: VectorReplay,
        storage: Storage
    ) {
        this.rule = new modules.ContentReadRule(storage, vector.policy.rules.map(rule => ({
            share: rule.share,
            user: rule.user
        })));
    }

    contentHash(fact: FactRecord): string | undefined {
        const declaration = this.declarationOf(fact);
        // The real content hash of the bytes the vector declares, not the
        // vector's `"#plan"` spelling of them, so #275's hash is the one
        // under test here.
        return declaration === undefined ? undefined : this.modules.contentHash(declaredBytes(declaration));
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

    matches(proof: Proof): boolean {
        return this.rule.matches(proof);
    }

    matchesNamed(proof: Proof): boolean {
        return this.rule.matchesNamed(proof);
    }

    admits(user: UserIdentity | null, key: FactReference, proof: Proof): Promise<boolean> {
        // A vector names its reader by id, and the replay knows which fact
        // that id stands for. A reader whose id no batch declares has no fact,
        // and is no more named by a rule's user query than an anonymous
        // reader is.
        const reader = user === null
            ? undefined
            : this.declared.reference(vectorUserId(user));
        return this.rule.admits(reader ?? null, key, proof);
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
 * The reference of every fact the replay declares, in any batch it reaches,
 * together with the facts its steps name that no batch declares at all.
 *
 * The references `replayVector` records are the facts the store took, and a
 * request can name one it did not: `fact-missing` writes to a key that has not
 * arrived, `batch-not-fresh` writes to one whose batch the store rejected, and
 * `given-arrives` reads from a given that arrives in a later batch. A fact's
 * reference follows from its declaration, so one pass over the save steps the
 * replay reaches names all of those, and the reference a step uses before the
 * fact arrives is the same one it has afterwards.
 *
 * `name` is the name the facts carry, which defaults to the vector's own. A
 * runner whose store outlives one run passes a name of its own, so that a
 * rerun's facts are not the previous run's.
 */
export function declaredReferences(vector: ContentVector, name: string = vector.name): VectorReplay {
    const declared = new VectorReplay(name);
    for (const step of replayedSteps(vector)) {
        if (isSaveStep(step)) {
            declared.declare(step.save);
        }
    }
    declared.declare(undeclaredFacts(vector, declared));
    return declared;
}

/**
 * The steps a runner replays: the vector up to its first `hold` or `tick`.
 *
 * Everything derived from a vector is derived from these, so a declaration or
 * a key that only a step past the cut names has no bearing on the replay, and
 * a vector that gains such a step does not change it.
 */
function replayedSteps(vector: ContentVector): VectorStep[] {
    return vector.steps.slice(0, firstHeldStep(vector));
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
    for (const step of replayedSteps(vector)) {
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
export function identityOf(user: UserId | null): UserIdentity | null {
    return user === null ? null : { provider, id: String(user) };
}

export function vectorUserId(user: UserIdentity): UserId {
    if (user.provider !== provider) {
        throw new Error(`A vector's users come from ${provider}, not ${JSON.stringify(user.provider)}.`);
    }
    return Number(user.id);
}

export const provider = "jinaga-spec";

/**
 * The object a content declaration names.
 *
 * The vectors spell a content hash as `"#"` followed by the bytes (`policyOf`
 * in jinaga-spec's `run-content-vectors.ts`), so a declaration of `"#plan"`
 * names the bytes `plan`. The runner hashes those bytes for real, which is
 * what puts #275's content hash under test rather than the spelling.
 */
export function declaredBytes(declaration: ContentDeclaration): Buffer {
    if (!declaration.hash.startsWith("#")) {
        throw new Error(
            "A vector's content hash is \"#\" followed by the bytes, so it cannot be " +
            `${JSON.stringify(declaration.hash)}.`);
    }
    return asciiBytes(declaration.hash.slice(1));
}

/** The bytes of a vector's text, which the vectors keep to ASCII. */
export function asciiBytes(text: string): Buffer {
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
