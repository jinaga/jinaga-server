import {
    Authorization,
    AuthorizationEngine,
    AuthorizationRuleError,
    AuthorizationRules,
    DistributionDenialCode,
    DistributionEngine,
    DistributionFailure,
    DistributionRules,
    FactEnvelope,
    FactFeed,
    FactManager,
    FactRecord,
    FactReference,
    Forbidden,
    ReferencesByName,
    Specification,
    Storage,
    Trace,
    UserIdentity,
    buildFeeds,
    factReferenceEquals,
    getAllFactTypes
} from "jinaga";

/**
 * The decision `POST /feeds` reports for a specification (issue #168 S1).
 *
 * It is derived from the same per-feed check every page read runs, and from
 * nothing else: `reactive` is the engine's `principal-excluded`, which says
 * that a rule's shape matches the specification but no rule names this reader
 * yet, so a later save can bring them in. Every other denial code is `denied`.
 * An anonymous reader is therefore never `reactive`: `not-authenticated`
 * means no user is logged in, and no save changes which rules name nobody.
 */
export type FeedDistributionDecision =
    | { decision: "authorized"; reason: string; code?: undefined }
    | { decision: "reactive"; reason: string; code: DistributionDenialCode }
    | { decision: "denied"; reason: string; code: DistributionDenialCode };

export type FeedResult =
    | { type: "success"; feed: FactFeed }
    | { type: "denied"; reason: string };

export interface SubscriptionAuthorizer {
    decideDistribution(
        userIdentity: UserIdentity | null,
        specification: Specification,
        namedStart: ReferencesByName
    ): Promise<FeedDistributionDecision>;
    feedWithDistribution(
        userIdentity: UserIdentity | null,
        specification: Specification,
        start: FactReference[],
        bookmark: string
    ): Promise<FeedResult>;
    /**
     * The fact types a distribution rule's user specification reads, at any
     * depth. A save that carries one of them can change which rules name a
     * reader, so it is what wakes a subscription whose last page was refused.
     */
    distributionUserFactTypes(): string[];
}

/**
 * Whether a user may create a fact, asked of a fact this replica already
 * holds.
 *
 * `Authorization.save` cannot answer this. The engine reads the store first
 * and answers `Existing` for a fact that is already there before any rule
 * runs (`authorization-engine.ts:299` in jinaga 6.17.2), so every caller
 * passes, an anonymous one included. That is right for a save, which is
 * idempotent and has nothing left to decide once the fact is stored, and
 * wrong for a question about the writer: a content upload is accepted only if
 * the writer may create the fact that names its object (RW-4).
 */
export interface CreationAuthorizer {
    /**
     * Whether `userIdentity` may create `fact`, evaluated with the rules for
     * the fact's type on the current store.
     */
    mayCreate(userIdentity: UserIdentity, fact: FactReference): Promise<boolean>;
}

import { instanceKey } from "../feeds/feed-identity";
import { Unauthenticated } from "../http/errors";
import { Keystore } from "../keystore";
import { CappedReadStore, DefaultMaxReadRows, readWithRowCap } from "../read-cap";
import { DistributedFactCache } from "./distributed-fact-cache";
import { projectsOutputs } from "./read-projection";

function factKey(reference: FactReference): string {
    return `${reference.type}:${reference.hash}`;
}

function namedStartOf(specification: Specification, start: FactReference[]): ReferencesByName {
    return specification.given.reduce((map, given, index) => ({
        ...map,
        [given.label.name]: start[index]
    }), {} as ReferencesByName);
}

/**
 * The identity of one feed read: which feed instance, at which bookmark.
 *
 * `instanceKey` is the one definition of feed identity in this series, so
 * this composes it with the bookmark and derives nothing of its own. A feed
 * read's result depends on the feed, the facts it starts from and the
 * bookmark, and on nothing about the user, so two reads carrying equal keys
 * would return equal results.
 *
 * A given that takes no part in any match is absent from the skeleton, so
 * `instanceKey` does not carry it. That is correct rather than lossy: such a
 * start fact reaches neither the feed's output labels nor its query
 * parameters, so it cannot change what the read returns.
 */
function feedReadKey(specification: Specification, start: FactReference[], bookmark: string): string {
    return `${instanceKey(specification, namedStartOf(specification, start))}|${bookmark}`;
}

export class AuthorizationKeystore implements Authorization, SubscriptionAuthorizer, CreationAuthorizer {
    private authorizationEngine: AuthorizationEngine | null;
    private distributionEngine: DistributionEngine | null;
    private distributedFacts: DistributedFactCache = new DistributedFactCache();
    // The feed reads that are in flight right now, by feed read key.
    //
    // A save wakes every FeedStreamSession subscribed to the specification,
    // and each one queries on its own: `wake` starts its cycle with
    // `void this.runCycle()` (src/feeds/feed-stream-session.ts), so the
    // listener returns before the query runs and nothing upstream waits for
    // it. N sessions on one feed therefore issued N identical queries in the
    // same tick, and queued N connection acquisitions behind the pool
    // (issue #187). Merging the identical ones leaves one read per feed
    // instance and bookmark.
    private feedReadsInFlight: Map<string, Promise<FactFeed>> = new Map();
    // The answer `distributionUserFactTypes` returns, computed on first ask.
    private userFactTypes: string[] | null = null;

    constructor(
        private factManager: FactManager,
        private store: CappedReadStore,
        private keystore: Keystore,
        // Kept, not only given to the engine: `mayCreate` asks the rules
        // directly, because the engine cannot be asked about a stored fact.
        private authorizationRules: AuthorizationRules | null,
        // Kept, not only given to the engine: `distributionUserFactTypes`
        // reads each rule's user specification, which the engine does not
        // expose.
        private distributionRules: DistributionRules | null,
        // How many rows one statement of a `POST /read` may return before the
        // read is refused, or `null` for no cap (#236). This is the only read
        // of the store that carries one: the distribution check below and the
        // write rules' tails read the store through their engines and pass
        // none, so a rule that names many users refuses no feed page and no
        // save. `JinagaServer.create` resolves the configured value, and the
        // default is stated once, on {@link DefaultMaxReadRows}.
        private maxReadRows: number | null = DefaultMaxReadRows
    ) {
        this.authorizationEngine = authorizationRules &&
            new AuthorizationEngine(authorizationRules, store);
        this.distributionEngine = distributionRules &&
            new DistributionEngine(distributionRules, store);
    }

    async getOrCreateUserFact(userIdentity: UserIdentity) {
        const userFact = await this.keystore.getOrCreateUserFact(userIdentity);
        const envelopes = [
            <FactEnvelope>{
                fact: userFact,
                signatures: []
            }
        ];
        await this.store.save(envelopes);
        return userFact;
    }

    /**
     * The fact that stands for an authenticated caller, creating their key
     * pair if this server has not issued one yet.
     *
     * Every decision below is about a caller the authentication layer has
     * already accepted, so the fact that stands for them is derived from
     * that identity wherever it is needed, rather than only on the routes
     * that happen to create it (Constitution, Article 2). That is what
     * `GET /login` does, and it is idempotent: the fact is a function of the
     * key. A caller who never called it is therefore decided as the rules
     * decide any user no stored fact names, instead of meeting the 500 that
     * `Keystore.getUserFact` threw on a keystore holding no row for them.
     *
     * One place makes that choice for every decision that needs only the
     * caller's reference, so no route can answer the same caller differently
     * for having been reached first, and the answer does not depend on the
     * order the client called routes in (Constitution, Article 8).
     *
     * This does not put the fact in the store, and for these decisions that
     * changes no answer. A rule's user query reaches the caller only by
     * walking from the given, so naming them takes a stored fact that already
     * names them, and a stored fact naming them could not have been saved
     * unless their user fact was already there. A caller no stored fact names
     * is therefore decided identically whether or not the bare fact is held,
     * which is the premise #357 rests on.
     *
     * {@link save} is the exception and says why. `Keystore.getUserFact`
     * stays in the exported interface for anyone implementing it (#357).
     */
    private readerFact(userIdentity: UserIdentity): Promise<FactRecord> {
        return this.keystore.getOrCreateUserFact(userIdentity);
    }

    async read(userIdentity: UserIdentity | null, start: FactReference[], specification: Specification) {
        if (this.distributionEngine) {
            // Break the specification into feeds and check distribution.
            const feeds = buildFeeds(specification);
            // Two checks read the specification alone, so they run before the
            // user fact is resolved and before any store read. Their refusal
            // is the same for every reader and reveals nothing about what this
            // replica holds (#321).
            //
            // `canDistributeToAll` fails only when some feed fails, so a
            // specification that builds no feed passed it with no rule asked.
            if (feeds.length === 0) {
                throw new Forbidden("The specification has no feeds, so no distribution rule governs what it returns.");
            }
            // A feed is built only for a match that finds successors, so a
            // projection can name a fact no feed delivers: a given, a label
            // the matches equate with one, or one reached by walking to a
            // predecessor. `projectsOutputs` is the check jinaga-spec proves
            // admits only a fact bound to a label that is not an input, or an
            // ancestor of one.
            if (!projectsOutputs(specification)) {
                throw new Forbidden("The specification projects a fact that no feed delivers.");
            }
            const userReference: FactReference | null = userIdentity
                ? await this.readerFact(userIdentity)
                : null;
            const namedStart = namedStartOf(specification, start);
            const canDistribute = await this.distributionEngine.canDistributeToAll(feeds, namedStart, userReference);
            if (canDistribute.type === "failure") {
                throw this.refusalOf(canDistribute, userReference);
            }
        }
        return await readWithRowCap(this.factManager, this.store, start, specification, this.maxReadRows);
    }

    /**
     * Which refusal a distribution failure is: one a token would lift, or one
     * it would not.
     *
     * The engine has already decided why this reader was refused, so the status
     * is derived from the code it reports rather than judged a second time here
     * (Constitution, Article 2). `not-authenticated` says that a rule's shape
     * matched the specification and no user is logged in, so what the request
     * lacks is a token: 401, with the challenge that asks for one. Every other
     * code refuses the specification's shape, which no token changes, or names
     * a reader no rule admits, which a different token would not help either:
     * 403 to every reader, anonymous included.
     *
     * The reader is checked as well as the code. The engine reports
     * `not-authenticated` only for an anonymous reader today, and this is what
     * keeps a named user's refusal a 403 if that ever stops holding: asking a
     * client that already sent a token to authenticate tells it nothing it can
     * act on.
     */
    private refusalOf(failure: DistributionFailure, userReference: FactReference | null): Error {
        if (userReference === null && failure.code === "not-authenticated") {
            return new Unauthenticated(failure.reason);
        }
        return new Forbidden(failure.reason);
    }

    async feed(userIdentity: UserIdentity | null, specification: Specification, start: FactReference[], bookmark: string): Promise<FactFeed> {
        const result = await this.feedWithDistribution(userIdentity, specification, start, bookmark);
        if (result.type === "denied") {
            throw new Forbidden(result.reason);
        }
        return result.feed;
    }

    async feedWithDistribution(userIdentity: UserIdentity | null, specification: Specification, start: FactReference[], bookmark: string): Promise<FeedResult> {
        if (this.distributionEngine) {
            const userReference: FactReference | null = userIdentity
                ? await this.readerFact(userIdentity)
                : null;
            const namedStart = namedStartOf(specification, start);
            const canDistribute = await this.distributionEngine.canDistributeToAll([specification], namedStart, userReference);
            if (canDistribute.type === "failure") {
                return { type: "denied", reason: canDistribute.reason };
            }
            const factFeed = await this.feedOnce(specification, start, bookmark);
            // Duplicates need no removing: the cache holds one entry per fact
            // and reader, so adding the same reference twice sets one entry
            // twice (#402).
            const factReferences = factFeed.tuples
                .flatMap(tuple => tuple.facts);
            this.distributedFacts.add(factReferences, userReference);
            return { type: "success", feed: factFeed };
        }
        return { type: "success", feed: await this.feedOnce(specification, start, bookmark) };
    }

    /**
     * Read a feed page, sharing a read that is already in flight for the same
     * feed instance and bookmark.
     *
     * Only the read is shared. Everything that depends on who is asking stays
     * per call: the distribution check runs before this, and
     * `distributedFacts.add` after it.
     */
    private feedOnce(specification: Specification, start: FactReference[], bookmark: string): Promise<FactFeed> {
        const key = feedReadKey(specification, start, bookmark);
        const inFlight = this.feedReadsInFlight.get(key);
        if (inFlight) {
            return inFlight;
        }
        const read = this.store.feed(specification, start, bookmark);
        this.feedReadsInFlight.set(key, read);
        // Nothing is kept past the moment the read settles, success or
        // failure, so a call that arrives afterwards reads the store again.
        const forget = () => {
            if (this.feedReadsInFlight.get(key) === read) {
                this.feedReadsInFlight.delete(key);
            }
        };
        read.then(forget, forget);
        return read;
    }

    async load(userIdentity: UserIdentity, references: FactReference[]) {
        if (this.distributionEngine) {
            const userFact = userIdentity ? await this.readerFact(userIdentity) : null;
            const canDistribute = this.distributedFacts.includesAll(references, userFact);
            if (!canDistribute) {
                // 403, not 401: what is missing is a feed page, not a
                // credential. `DistributedFactCache.includesAll` admits a
                // batch keyed to this reader, and one keyed to no reader,
                // which an anonymous feed read records. So this client
                // authenticating as itself, which is the whole of what 401
                // asks for, cannot turn this refusal into an answer. (Becoming
                // a different reader a page *was* served to would, because a
                // batch keyed to that reader admits only them; that is a
                // different request, not a response to a challenge.)
                //
                // The body therefore states the refusal the status makes.
                // "Unauthorized" is the reason phrase of 401, and jinaga.js
                // reports this body as `ForbiddenError`'s `forbiddenReason`,
                // so that word reached applications as the reason a read was
                // refused (#356).
                //
                // It names no fact. Which references this replica holds, and
                // which of them a feed served, is what the refusal is about;
                // repeating one back would answer part of the question the
                // refusal declines to answer.
                throw new Forbidden("Not every requested fact was served to this reader by a feed.");
            }
        }
        return await this.factManager.load(references);
    }

    async save(userIdentity: UserIdentity | null, envelopes: FactEnvelope[]): Promise<FactEnvelope[]> {
        if (this.authorizationEngine) {
            // Through the persisting wrapper, not {@link readerFact}, because
            // this is the one decision whose answer depends on the fact being
            // in the store and not merely on the caller's reference: the
            // engine resolves a batch's predecessors from storage, so a save
            // of a fact naming the caller's own user fact, with that fact left
            // out of the batch, fails to resolve it where the same request
            // after `GET /login` succeeds. `/login` and `getKnownFacts` call
            // this same wrapper, so the two now answer alike (#357).
            //
            // The read, feed, load and content decisions deliberately do not
            // come through here: none of them needs the stored fact, and a
            // store write on every feed page is a cost this issue has no
            // reason to add.
            const userFact = userIdentity ? await this.getOrCreateUserFact(userIdentity) : null;
            const results = await this.authorizationEngine.authorizeFacts(envelopes, userFact);
            const userKeys : string[] = (userFact && userFact.fields.hasOwnProperty("publicKey"))
                ? [ userFact.fields.publicKey ]
                : [];
            const factsToSign = results
                .filter(r => r.verdict === "Accept" && r.newPublicKeys.some(k => userKeys.includes(k)))
                .map(r => r.fact);
            const signedFacts = (userIdentity && factsToSign.length > 0)
                ? await this.keystore.signFacts(userIdentity, factsToSign)
                : [];
            const envelopeByFact = new Map<string, FactEnvelope>(
                envelopes.map(e => [factKey(e.fact), e]));
            const signedFactByFact = new Map<string, FactEnvelope>(
                signedFacts.map(f => [factKey(f.fact), f]));
            const authorizedEnvelopes: FactEnvelope[] = results.map(r => {
                const envelope = envelopeByFact.get(factKey(r.fact));
                if (!envelope) {
                    throw new Error("Fact not found in envelopes.");
                }
                if (r.verdict === "Accept") {
                    const signedFact = signedFactByFact.get(factKey(r.fact));
                    const userSignatures = signedFact
                        ? signedFact.signatures
                        : [];
                    return {
                        fact: r.fact,
                        signatures: envelope.signatures
                            .filter(s => r.newPublicKeys.includes(s.publicKey))
                            .concat(userSignatures)
                    };
                }
                else if (r.verdict === "Existing") {
                    return envelope;
                }
                else {
                    throw new Error("Unexpected verdict.");
                }
            });
            const savedEnvelopes = await this.factManager.save(authorizedEnvelopes);
            return savedEnvelopes;
        }
        else {
            const savedEnvelopes = await this.factManager.save(envelopes);
            return savedEnvelopes;
        }
    }

    /**
     * Whether this user may create this stored fact (RW-4).
     *
     * The question is not "was this fact admitted when it was saved", which
     * the store already answers by holding it, but "may user U create this
     * fact now". So the rules for the fact's type are evaluated afresh, with
     * U as the only candidate, on the current store.
     *
     * `AuthorizationRules` is the one place that decides who may create a
     * fact (Constitution, Article 2), so this method keeps no list of writers
     * of its own and derives its answer from the configured rules alone.
     *
     * One mechanism makes the answer be about U: the authorized population is
     * tested for U's key. A rule's population is the intersection of the
     * available keys with the keys the rule projects, and the available keys
     * are the candidates plus every key that signed the envelope
     * (`authorizationRules.ts:304`). So a non-empty population can name U or
     * F's signer, and the membership test below is what asks about U.
     *
     * F's stored envelope is therefore passed to the rules as the store
     * returned it, signatures included. Dropping them would leave U as the
     * only available key, making a non-empty population mean "U is
     * authorized" a second time, and two representations of one meaning drift
     * (Constitution, Article 4).
     *
     * The rules are evaluated on the store as it is now, and the store holds
     * F. A rule whose negative existential F itself satisfies therefore
     * denies a writer who was admitted when F was saved. That is the policy
     * as jinaga-spec states it (`Policy.mayCreate user store fact`); a
     * different answer for RW-4 is a change to the spec rather than to this
     * method.
     */
    async mayCreate(userIdentity: UserIdentity, fact: FactReference): Promise<boolean> {
        if (!this.authorizationRules) {
            // No rules are configured, so `save` accepts every fact and
            // creation is open to anyone. Answering the same way keeps this
            // method from being a second, stricter policy.
            return true;
        }
        const userFact = await this.readerFact(userIdentity);
        const candidateKeys: string[] = userFact.fields.hasOwnProperty("publicKey")
            ? [ userFact.fields.publicKey ]
            : [];
        const envelopes = await this.store.load([fact]);
        const envelope = envelopes
            .find(candidate => factReferenceEquals(fact)(candidate.fact));
        if (envelope === undefined) {
            // This replica does not hold the fact, so there is no record for
            // the rules to read and no creation to admit. A caller that has
            // already established the fact is here (RW-2) never reaches this.
            return false;
        }
        // The stored envelope is the only fact the rule's head is given:
        // everything else it needs, the fact's predecessors included, the
        // rules load from the store.
        try {
            const population = await this.authorizationRules
                .getAuthorizedPopulationForEnvelope(candidateKeys, envelope, [ envelope ], this.store);
            if (population.quantifier === "everyone") {
                return true;
            }
            if (population.quantifier === "some") {
                return population.authorizedKeys.some(key => candidateKeys.includes(key));
            }
            return false;
        }
        catch (error) {
            if (error instanceof AuthorizationRuleError) {
                // The rule is written wrongly, which is an authoring mistake
                // rather than a verdict on this user. Refusing is the safe
                // reading of a rule that cannot be solved, and it keeps a
                // misconfigured rule from answering 500 to a well-formed
                // request.
                Trace.warn(`An authorization rule for ${fact.type} could not be solved while deciding whether a user may create it: ${error.message}`);
                return false;
            }
            throw error;
        }
    }

    async verifyDistribution(userIdentity: UserIdentity | null, feeds: Specification[], namedStart: ReferencesByName): Promise<void> {
        if (!this.distributionEngine) {
            return;
        }

        const userReference: FactReference | null = userIdentity
            ? await this.readerFact(userIdentity)
            : null;
        const canDistribute = await this.distributionEngine.canDistributeToAll(feeds, namedStart, userReference);
        if (canDistribute.type === "failure") {
            throw new Forbidden(canDistribute.reason);
        }
    }

    /**
     * What `POST /feeds` reports about this reader and this specification.
     *
     * This decides nothing a page read then relies on: every page of every
     * feed is still read through {@link feedWithDistribution}, which checks
     * that page on its own. So this asks the same question the page check
     * asks, and reports its answer (Constitution, Article 2).
     */
    async decideDistribution(
        userIdentity: UserIdentity | null,
        specification: Specification,
        namedStart: ReferencesByName
    ): Promise<FeedDistributionDecision> {
        if (!this.distributionEngine) {
            return { decision: "authorized", reason: "No distribution rules are configured." };
        }
        const userReference: FactReference | null = userIdentity
            ? await this.readerFact(userIdentity)
            : null;
        const targetFeeds = buildFeeds(specification);
        const canDistribute = await this.distributionEngine.canDistributeToAll(targetFeeds, namedStart, userReference);
        if (canDistribute.type === "success") {
            return { decision: "authorized", reason: "Distribution authorized." };
        }
        if (canDistribute.code === "principal-excluded") {
            return { decision: "reactive", reason: canDistribute.reason, code: canDistribute.code };
        }
        return { decision: "denied", reason: canDistribute.reason, code: canDistribute.code };
    }

    /**
     * The fact types a distribution rule's user specification reads, at any
     * depth.
     *
     * Derived from the configured rules and from nothing else (Constitution,
     * Article 2), and derived once: the rules do not change for the life of
     * this instance, so a second list kept per connection would be the same
     * answer written twice.
     */
    distributionUserFactTypes(): string[] {
        if (this.userFactTypes === null) {
            const types = (this.distributionRules?.rules ?? [])
                .flatMap(rule => rule.user === null ? [] : getAllFactTypes(rule.user));
            this.userFactTypes = Array.from(new Set(types));
        }
        return this.userFactTypes;
    }
}
