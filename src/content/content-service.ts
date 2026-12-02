import { FactRecord, FactReference, Specification, Storage, UserIdentity, factReferenceEquals } from "jinaga";
import { Readable } from "stream";

import { ContentIndex } from "./content-index";
import { ByteRange, ObjectStore } from "./object-store";
import { proofErrors } from "./proof-bound";
import { confirms } from "./proof-confirms";

/**
 * The replicator's content logic: the order in which a write and a read reach
 * their answers (RW-1 to RW-9, RR-1 to RR-7, SEC-1 to SEC-5), ported from
 * `ContentStore.write` and `ContentStore.read` in jinaga-spec
 * `ports/typescript/content-store.ts`, whose properties are proved in
 * `JinagaSpec/Proofs/Content.lean`.
 *
 * The order is stated once, here (Constitution, Article 6). It is not HTTP,
 * and it does not read a configuration: an endpoint translates a request into
 * a call and a {@link ResponseCode} into a status, and nothing else decides
 * what a request answers. That is what lets jinaga-spec's conformance vectors,
 * whose policy is data, and production, whose policy is derived from the
 * model, run this one implementation.
 *
 * Why the order carries the security properties, rather than being an
 * incidental sequence:
 *
 * - A write answers `forbidden` before it says anything about the fact's
 *   content or its object, so a refused writer cannot tell a stored object
 *   from a missing one, nor a content-bearing fact from one that is not
 *   (SEC-3, SEC-5; `repeat-by-refused-writer`).
 * - A write answers `too_large` before it has a hash, because reading stopped
 *   at the limit and the digest of a prefix is not the digest of the object
 *   (RW-6; `too-large-and-mismatched`).
 * - A read answers `forbidden` before the index is consulted, so a reader the
 *   rules do not admit gets the same answer for a stored object and a missing
 *   one (RR-5, SEC-5; `no-existence-leak`).
 */
export class ContentService {
    constructor(
        private readonly storage: Storage,
        private readonly objects: ObjectStore,
        private readonly index: ContentIndex,
        private readonly policy: ContentPolicy
    ) { }

    /**
     * Upload the object of the content key `key`, reading its bytes from
     * `content`.
     *
     * The stream is read only once the write has got as far as staging, so a
     * refusal takes no bytes from it. What becomes of an unread stream is the
     * caller's: on HTTP that is a question about the request body and the
     * connection, which this service does not hold.
     */
    async write(user: UserIdentity | null, key: FactReference, content: Readable): Promise<WriteResponse> {
        if (user === null) {
            // RW-1.
            return { code: "unauthenticated" };
        }
        // One read answers both whether the fact is here and what it declares.
        // The declarations are derived from the record rather than stored
        // beside it (Constitution, Article 2), so there is nothing else to
        // fetch.
        const fact = await this.record(key);
        if (fact === undefined) {
            // RW-2. The key names a fact this replica does not hold, so there
            // is no content-bearing fact to upload for.
            return { code: "fact_missing" };
        }
        if (!await this.policy.mayCreate(user, key)) {
            // RW-4. Before anything about the fact's content or its object.
            return { code: "forbidden" };
        }
        const hash = this.policy.contentHash(fact);
        if (hash === undefined) {
            // RW-3, MD-1. The fact is not content-bearing, so it has no
            // object and never will.
            return { code: "unprocessable" };
        }
        const staged = await this.objects.stageTemp(content, this.policy.maxBytes(fact));
        if (staged.outcome === "tooLarge") {
            // RW-6, MD-2.
            return { code: "too_large" };
        }
        if (staged.hash !== hash) {
            // RW-5, SEC-2. The bytes are not the ones the fact names. Nothing
            // else will ever commit this staging name, so drop it here.
            await this.objects.discard(staged.tempId);
            return { code: "unprocessable" };
        }
        // RW-9. The object becomes readable first, and only then is the key
        // recorded as verified, so no index entry ever names an object that is
        // not yet whole. Both steps are idempotent, which is what makes a
        // repeated upload `already_stored` rather than a second object.
        await this.objects.commit(staged.tempId, staged.hash);
        const insertion = await this.index.insert(key);
        // RW-8.
        return { code: insertion === "inserted" ? "stored" : "already_stored" };
    }

    /**
     * Read the object of the content key `key`, to a reader who proves their
     * right to it with `proof`. A `proof` of `undefined` is a body that did not
     * parse as one. It is answered here, in the order RR-2 then RR-1, so a
     * reader with no identity is told that first whatever their body holds.
     *
     * A `range` asks for part of the object. It is resolved against the
     * object's own length, which only the object says, so the answer reports
     * the range it actually carries rather than the one asked for. A range
     * this object cannot satisfy is not a separate answer: the whole object is
     * served, which is the same thing a read with no range asks for.
     */
    async read(
        user: UserIdentity | null,
        key: FactReference,
        proof: Proof | undefined,
        range?: RangeRequest
    ): Promise<ReadResponse> {
        if (user === null) {
            // RR-2.
            return { code: "unauthenticated" };
        }
        if (proof === undefined || proofErrors(proof.specification, proof.givens).length > 0) {
            // RR-1. A proof that does not parse, or an unbound one, is not a
            // question with an answer: no theorem covers it, so it is refused
            // rather than evaluated.
            return { code: "bad_request" };
        }
        // RR-3 and RR-4. The rules must admit this reader, and the proof they
        // admit them by must actually yield this fact.
        const admitted =
            await this.policy.distributes(user, proof.specification, proof.givens) &&
            await confirms(this.storage, proof.specification, proof.givens, key);
        if (!admitted) {
            // RR-5, SEC-1, SEC-5. Before the index is consulted, so this
            // answer carries no news about the object.
            return { code: "forbidden" };
        }
        if (!await this.index.has(key)) {
            // RR-7. The key holds no verified object. A fact that is not
            // content-bearing holds none either, and gets this same answer,
            // because the index records only what was verified.
            return { code: "not_uploaded" };
        }
        return { code: "ok", ...await this.object(key, range) };
    }

    /** The record of `key`, or `undefined` if this replica does not hold it. */
    private async record(key: FactReference): Promise<FactRecord | undefined> {
        const envelopes = await this.storage.load([key]);
        return envelopes.map(envelope => envelope.fact).find(factReferenceEquals(key));
    }

    /**
     * The object of a key the index reports as verified, with everything about
     * it that a reader is told.
     *
     * The index holds a key only after its upload was verified against the
     * fact's own content hash and committed, so the fact is here, it is
     * content-bearing, and its object is readable. Each of those is an
     * invariant of this replica rather than a question about the request, so a
     * break in one is reported as a fault and not as a response code: a
     * reader asking a well-formed question would otherwise be told their
     * object was never uploaded.
     *
     * The hash and the media type are read here rather than by the caller.
     * Both are derived from the fact and its declaration, and this is already
     * the one place that holds the fact and the policy together, so deriving
     * them again anywhere else would be a second site to keep in step
     * (Constitution, Articles 2 and 8).
     */
    private async object(key: FactReference, requested: RangeRequest | undefined): Promise<ReadContent> {
        const fact = await this.record(key);
        const hash = fact === undefined ? undefined : this.policy.contentHash(fact);
        const size = hash === undefined ? undefined : await this.objects.size(hash);
        const range = size === undefined ? undefined : resolveRange(requested, size);
        const content = hash === undefined ? undefined : await this.objects.get(hash, range);
        if (fact === undefined || hash === undefined || size === undefined || content === undefined) {
            throw new Error(
                `The content index reports ${key.type} ${key.hash} as verified, but ` +
                (fact === undefined ? "this replica does not hold that fact."
                    : hash === undefined ? "that fact is not content-bearing."
                        : `no object is readable by its content hash ${hash}.`));
        }
        return {
            content,
            hash,
            // Optional on the policy, because a policy that answers only what
            // a write needs does not declare it.
            mediaType: this.policy.mediaType?.(fact),
            size,
            range
        };
    }
}

/**
 * The part of an object a reader asked for: an inclusive `start`, and an
 * inclusive `end` where the reader named one.
 *
 * It is what was *asked for*, so neither end is bounded by the object yet.
 * {@link resolveRange} bounds it, because only the object says where it ends.
 * An endpoint translates its own range syntax into this and reads
 * {@link ReadContent.range} back for the range that was served.
 */
export interface RangeRequest {
    readonly start: number;
    readonly end?: number;
}

/**
 * The range of an object of `size` bytes that a reader's request denotes, or
 * `undefined` where the answer is the whole object.
 *
 * `undefined` is the one spelling of "the whole object" (Constitution,
 * Article 4). A request for no range, a request this object cannot satisfy,
 * and a request that happens to cover every byte all mean the same thing, so
 * they resolve to the same value and an endpoint has one condition to read
 * rather than three. An unsatisfiable range is not refused: RFC 9110 §14.2
 * leaves a server free to ignore a `Range` it does not honour, and ignoring
 * it needs no answer of its own.
 */
function resolveRange(requested: RangeRequest | undefined, size: number): ByteRange | undefined {
    if (requested === undefined) {
        return undefined;
    }
    const { start, end: requestedEnd } = requested;
    if (!Number.isSafeInteger(start) || start < 0 || start >= size) {
        return undefined;
    }
    if (requestedEnd !== undefined && !Number.isSafeInteger(requestedEnd)) {
        return undefined;
    }
    // The last byte of the object bounds the range, so an end beyond it asks
    // for bytes that are not there and gets the ones that are.
    const end = requestedEnd === undefined ? size - 1 : Math.min(requestedEnd, size - 1);
    if (end < start) {
        return undefined;
    }
    return start === 0 && end === size - 1 ? undefined : { start, end };
}

/** The specification a read proves its right with, and the facts it names. */
export interface Proof {
    readonly specification: Specification;
    readonly givens: FactReference[];
}

/**
 * What the content endpoints ask of the rest of the replicator: what a fact
 * declares about its object, and what a user may do.
 *
 * It is a parameter rather than a dependency so that the one implementation
 * above answers both for jinaga-spec's vectors, whose policy is data, and for
 * production, whose policy is derived from the model. Neither the hash nor the
 * size limit is configured here (Constitution, Article 2).
 */
export interface ContentPolicy {
    /**
     * The content hash this fact names its object by, or `undefined` when the
     * fact is not content-bearing (MD-1).
     */
    contentHash(fact: FactRecord): string | undefined;

    /**
     * The largest object this fact may carry, in bytes (MD-2).
     *
     * Asked only of a content-bearing fact, which is the only kind that has
     * an object for a limit to bound.
     */
    maxBytes(fact: FactRecord): number;

    /**
     * The media type of this fact's object, or `undefined` when the fact's
     * type says nothing about it (MD-3).
     *
     * Optional, because a policy that answers only what a write needs — as
     * jinaga-spec's vectors do — need not answer this. A read serves the media
     * type as the object's `Content-Type` where the policy gives one.
     */
    mediaType?(fact: FactRecord): string | undefined;

    /** Whether this user may create this fact, and so upload its object (RW-4). */
    mayCreate(user: UserIdentity, fact: FactReference): Promise<boolean>;

    /**
     * Whether the distribution rules send the results of this specification,
     * read from these givens, to this user (RR-3).
     *
     * A black box in Phase 1: #280 and #281 derive it from the model.
     */
    distributes(user: UserIdentity, specification: Specification, givens: FactReference[]): Promise<boolean>;
}

/** What a write answers. */
export type WriteCode =
    | "unauthenticated"
    | "fact_missing"
    | "forbidden"
    | "unprocessable"
    | "too_large"
    | "stored"
    | "already_stored";

/** What a read answers. */
export type ReadCode =
    | "unauthenticated"
    | "bad_request"
    | "forbidden"
    | "not_uploaded"
    | "ok";

/**
 * jinaga-spec's `Code`, which is the union of what the two endpoints answer
 * rather than a third list to keep in step with them.
 */
export type ResponseCode = WriteCode | ReadCode;

export interface WriteResponse {
    readonly code: WriteCode;
}

/**
 * An object as a reader receives it: the bytes, and what a reader is told
 * about them. Every member is derived from the fact, its declaration or the
 * object itself, so none of it is stored (Constitution, Article 2).
 */
export interface ReadContent {
    /** The bytes of the range this answer carries. */
    readonly content: Readable;
    /** The content hash the fact names its object by. */
    readonly hash: string;
    /** The object's media type, where the fact's declaration gives one (MD-6). */
    readonly mediaType: string | undefined;
    /** The number of bytes in the whole object, whichever range is carried. */
    readonly size: number;
    /**
     * The range {@link content} carries, or `undefined` when it carries the
     * whole object. {@link RangeRequest} says why that is the only spelling of
     * the whole object.
     */
    readonly range: ByteRange | undefined;
}

export type ReadResponse =
    | { readonly code: Exclude<ReadCode, "ok"> }
    | ({ readonly code: "ok" } & ReadContent);

/**
 * The HTTP status of a response code, as jinaga-spec's `Code` table gives it.
 *
 * The status is a function of the code, so a response carries the code alone
 * and every endpoint derives the status from it (Constitution, Article 2). A
 * response that carried both could disagree with itself.
 */
export function statusOf(code: ResponseCode): number {
    return statusByCode[code];
}

const statusByCode: { readonly [code in ResponseCode]: number } = {
    ok: 200,
    already_stored: 200,
    stored: 201,
    bad_request: 400,
    unauthenticated: 401,
    forbidden: 403,
    fact_missing: 404,
    not_uploaded: 404,
    too_large: 413,
    unprocessable: 422
};
