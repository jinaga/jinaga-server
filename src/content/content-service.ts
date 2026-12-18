import { FactRecord, FactReference, Specification, Storage, UserIdentity, factReferenceEquals } from "jinaga";
import { Readable } from "stream";

import { ContentIndex } from "./content-index";
import { ObjectStore } from "./object-store";
import { proofErrors } from "./proof-bound";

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
     * right to it with `proof`.
     *
     * An anonymous reader is not refused before their proof is read. Which
     * answer they get is the rules' to give, and it is given at the same step
     * as every other reader's (jinaga-spec#118): a challenge where a token
     * could help, and `forbidden` where it could not.
     */
    async read(user: UserIdentity | null, key: FactReference, proof: Proof): Promise<ReadResponse> {
        if (proofErrors(proof.specification, proof.givens).length > 0) {
            // RR-1. An unbound proof is not a question with an answer: no
            // theorem covers it, so it is refused rather than evaluated. A
            // token would not make it bound, so an anonymous reader gets this
            // answer too.
            return { code: "bad_request" };
        }
        if (!this.policy.matches(proof)) {
            // RR-3. No rule shares the shape this proof asks for. The
            // question reads no store and no identity, so the answer is
            // `forbidden` to every reader alike.
            return { code: "forbidden" };
        }
        if (!await this.policy.admits(user, key, proof)) {
            // RR-5, SEC-1, SEC-5. Before the index is consulted, so this
            // answer carries no news about the object.
            //
            // A challenge only where a token could help: some rule with a
            // user query matches, so a reader a rule might name is the one
            // thing missing. Where only rules with no user query match, every
            // rule that matches names every reader already
            // (`admits_token_useless`), and an anonymous reader is refused
            // for what the proof asks rather than for who they are.
            return { code: this.policy.matchesNamed(proof) ? refused(user) : "forbidden" };
        }
        if (!await this.index.has(key)) {
            // RR-7. The key holds no verified object. A fact that is not
            // content-bearing holds none either, and gets this same answer,
            // because the index records only what was verified.
            return { code: "not_uploaded" };
        }
        return { code: "ok", content: await this.object(key) };
    }

    /** The record of `key`, or `undefined` if this replica does not hold it. */
    private async record(key: FactReference): Promise<FactRecord | undefined> {
        const envelopes = await this.storage.load([key]);
        return envelopes.map(envelope => envelope.fact).find(factReferenceEquals(key));
    }

    /**
     * The object of a key the index reports as verified.
     *
     * The index holds a key only after its upload was verified against the
     * fact's own content hash and committed, so the fact is here, it is
     * content-bearing, and its object is readable. Each of those is an
     * invariant of this replica rather than a question about the request, so a
     * break in one is reported as a fault and not as a response code: a
     * reader asking a well-formed question would otherwise be told their
     * object was never uploaded.
     */
    private async object(key: FactReference): Promise<Readable> {
        const fact = await this.record(key);
        const hash = fact === undefined ? undefined : this.policy.contentHash(fact);
        const content = hash === undefined ? undefined : await this.objects.get(hash);
        if (content === undefined) {
            throw new Error(
                `The content index reports ${key.type} ${key.hash} as verified, but ` +
                (fact === undefined ? "this replica does not hold that fact."
                    : hash === undefined ? "that fact is not content-bearing."
                        : `no object is readable by its content hash ${hash}.`));
        }
        return content;
    }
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
     * Whether some rule's share specification matches this proof
     * (`Policy.matches`, RR-3).
     *
     * Synchronous because it reads no store and no identity: it is a question
     * about shapes, and its answer is the same for every reader. That is what
     * makes the refusal it produces `forbidden` to all of them.
     */
    matches(proof: Proof): boolean;

    /**
     * Whether some rule **with a user query** matches this proof
     * (`Policy.matchesNamed`): whether a token could help.
     *
     * Synchronous, for the same reason as {@link matches}.
     */
    matchesNamed(proof: Proof): boolean;

    /**
     * Whether some rule returns the fact `key` to this reader through this
     * proof (`Policy.admits`, RR-3 and RR-4).
     *
     * `user` is `null` for an anonymous reader, who is not refused before this
     * question is asked: a rule that shares with everyone names them, and no
     * other rule does.
     */
    admits(user: UserIdentity | null, key: FactReference, proof: Proof): Promise<boolean>;
}

/**
 * How a read that the rules do not admit is refused: a challenge to an
 * anonymous reader, and `forbidden` to a user (jinaga-spec's `refused`).
 *
 * Asked only where a rule with a user query matches the proof, which is the
 * one case where a token is the thing the reader lacks.
 */
function refused(user: UserIdentity | null): Extract<ReadCode, "unauthenticated" | "forbidden"> {
    return user === null ? "unauthenticated" : "forbidden";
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

export type ReadResponse =
    | { readonly code: Exclude<ReadCode, "ok"> }
    | { readonly code: "ok"; readonly content: Readable };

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
