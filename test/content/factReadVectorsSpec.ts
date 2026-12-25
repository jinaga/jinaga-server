import {
    DistributionRules,
    FactManager,
    FactReference,
    Forbidden,
    Invalid,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    Specification,
    SpecificationParser,
    UserIdentity,
    buildFeeds
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { authenticationChallenge, schemeOfChallenge } from "../../src/http/authentication-challenge";
import { Unauthenticated } from "../../src/http/errors";
import { MemoryKeystore } from "../../src/memory/memory-keystore";
import { VectorReplay } from "./replay";
import {
    FactId,
    FactReadResponse,
    FactReadResult,
    FactReadVector,
    UserId,
    VectorFact,
    isFactReadLoadStep,
    isFactReadReadStep,
    isFactReadSaveStep,
    loadFactReadVectors
} from "./vectors";

// jinaga-spec's fact read vectors (`vectors/fact-read/`) decide `POST /read`
// and the feed endpoint. Each one carries a set of distribution rules, a
// history of saves, and for every read the answer `Replicator.readFacts`
// gives, together with the answer the feed endpoint gives the same reader for
// each feed of the read's specification.
//
// Nothing here restates a vector. The rules are built from each rule's own
// `shareText` and `userText`, the specification every read proves with from
// the vector's `text`, the store from its `save` steps, and every expected
// answer is read from the vendored file. So a vector that changes when
// `scripts/update-spec-vectors.sh` moves the pin changes what this asserts,
// and this file does not have to be edited to keep up (Constitution,
// Article 2).
//
// The decision under test is the one jinaga.js's `DistributionEngine` makes:
// since jinaga 6.19.0 `canDistributeToAll` compares canonical forms, so
// `merged-under-the-alias-rule` and `alias-under-the-merged-rule` are served
// and `alias-beside-members` is refused. Those are guards here rather than a
// change: they hold on the jinaga this repository depends on.
//
// A feed page is answered through `feedWithDistribution`, which is where the
// server decides a page's distribution. The HTTP route then answers a denial
// with an empty page, so an accepted subscription can keep polling and pick
// the facts up when an authorizing fact arrives (issue #168 S4); that is a
// later translation of this same answer, and the decision the vectors state is
// the one made here.
//
// Two groups of answers are known not to match, and both are pinned by name
// below rather than filtered out silently. Every other mismatch is a finding
// and fails this file.

/**
 * The finding the three product-feed vectors are.
 *
 * jinaga.js refuses a specification whose feed would be a product, for the
 * whole specification and at parse time, so neither the read nor the rule of
 * such a vector can be written here. The read is the 400 the vector states;
 * the per-feed answers it states cannot be reached.
 */
const PRODUCT_FEED =
    "jinaga refuses this specification whole (DisconnectedSpecificationError), "
    + "as the read and as the rule, so the read is the 400 the vector states and "
    + "the rule cannot be configured. The vector's per-feed answers, which serve "
    + "one feed of it and refuse the rest, are not reachable.";

/** A vector names its users by id; the replay mints an identity from each. */
const provider = "jinaga-spec";

function identityOf(user: UserId | null): UserIdentity | null {
    return user === null ? null : { provider, id: String(user) };
}

/**
 * Every answer the vectors state as 401: an anonymous reader that some rule's
 * shape admits but whose user query never names, which lacks a token rather
 * than permission (jinaga-spec#118).
 *
 * Each entry is `<vector> step <index>` for a read, and `<vector> step <index>
 * feed <index>` for one feed of that read.
 */
const answers401: string[] = [
    "anonymous-not-shared step 2",
    "anonymous-not-shared step 2 feed 0",
    "anonymous-unbound-proof step 2 feed 0",
    "comments-beside-a-shared-feed step 4 feed 0"
];

/**
 * The 401 answers this replay still asserts as the 403 the server gives.
 *
 * #324 made `POST /read` answer 401 with the challenge, so the read of
 * `anonymous-not-shared` is now compared against the 401 its vector states. The
 * entries that remain are feeds of a read, which this replay answers through
 * `feedWithDistribution` and maps to 403 itself rather than reading a code
 * (`feed` in `replicaOf`). #354 carries the feed endpoint's own 401s, on
 * registration and on a stream, and empties what is left here.
 */
const awaiting401: string[] = [
    "anonymous-not-shared step 2 feed 0",
    "anonymous-unbound-proof step 2 feed 0",
    "comments-beside-a-shared-feed step 4 feed 0"
];

/**
 * The `load` steps, which this file does not cover.
 *
 * `/load` serves what the pages served to the same reader named, which
 * `DistributedFactCache` records. Deciding it against these vectors is
 * successor work to #334, not part of it.
 */
const loadSteps: string[] = [
    "load-anonymous-record step 3",
    "load-anonymous-record step 4",
    "load-named-record step 3",
    "load-named-record step 4"
];

/**
 * The vectors this replay reports rather than answers, each with the finding
 * it is.
 *
 * #334 asks for a vector that fails for any reason other than #324 or `/load`
 * to be reported rather than skipped, and for no such vector to be made to
 * pass by loosening the replay or the code. Reporting it and leaving the suite
 * red would break the verification bar every push is held to, so each one is
 * named here, reported in the pull request, and *asserted* below: the describe
 * block that follows states what this server does today for each, so a
 * divergence that closes shows up as a red test rather than as a pin nobody
 * reads.
 *
 * None of the four is a disagreement about a read's answer. Three are rules
 * jinaga refuses to load, and the fourth is a request `POST /read` cannot
 * receive.
 */
const diverges: { readonly [name: string]: string } = {
    // `POST /read` takes one start fact per given, which the router resolves
    // from the request's own declaration, so a proof with two givens for one
    // cannot reach it over HTTP. Called with one anyway, jinaga's
    // specification runner refuses it with an error the router classifies as
    // neither `Invalid` nor `Forbidden`, so `handleError` answers 500 where
    // the vector says 400. `POST /feeds` already carries the check that would
    // answer 400 ("The number of start facts ... does not equal the number of
    // inputs"); `read` does not.
    "anonymous-unbound-proof":
        "POST /read does not check that the proof is bound (RR-1). Given more "
        + "start facts than givens it asks the rules first, so the anonymous "
        + "reader is answered 401 with the challenge (#324) and one the rules "
        + "admit reaches the store read, which fails with an error the router "
        + "answers 500. The vector says 400 to both. The check POST /feeds "
        + "already makes is missing from read.",
    // jinaga.js refuses a specification one of whose feeds would be the
    // product of two chains (`DisconnectedSpecificationError`,
    // jinaga-server#250), at parse time and for the whole specification. The
    // three vectors below carry exactly such a specification, as the read and
    // as the rule, so this server refuses the read 400 — which is what the
    // vector says — and cannot be configured with the rule at all. What it
    // cannot do is answer the vector's `feeds` field, which decides each feed
    // of that specification on its own and serves the first.
    "sprint-board-archived-placed": PRODUCT_FEED,
    "sprint-board-plan-last-placed": PRODUCT_FEED,
    "team-alerts-product": PRODUCT_FEED
};

describe("the read and feed endpoints over jinaga-spec's fact read vectors", () => {
    const vectors = loadFactReadVectors();

    it("loads the vectors the oracle answers for", () => {
        // Guards every loop below against silently checking nothing, which is
        // what a mis-joined vector path would otherwise do.
        expect(vectors.length).toBeGreaterThan(0);
        const names = vectors.map(vector => vector.name);
        expect(names).toContain("alias-beside-members");
        expect(names).toContain("merged-under-the-alias-rule");
        expect(names).toContain("alias-under-the-merged-rule");
    });

    it("names every pinned step in a vector it loads", () => {
        // A pinned entry that names no step would take an answer out of the
        // comparison with nothing to show for it, and a vector renamed or
        // re-stepped upstream would do exactly that.
        for (const pinned of [...answers401, ...loadSteps]) {
            expect(stepNames(vectors)).toContain(pinned);
        }
    });

    it("pins every answer that is 401, so a new one cannot pass unanswered", () => {
        // Derived from the vectors rather than counted by hand: a vector that
        // gains a 401 shows up here rather than as a comparison that quietly
        // started asserting the wrong status.
        const unauthenticated = vectors.flatMap(vector => vector.steps.flatMap((step, index) => {
            if (!isFactReadReadStep(step)) {
                return [];
            }
            const at = `${vector.name} step ${index}`;
            return [
                ...(step.expected.status === 401 ? [at] : []),
                ...step.feeds.flatMap((feed, i) =>
                    feed.expected.status === 401 ? [`${at} feed ${i}`] : [])
            ];
        }));
        expect(unauthenticated.sort()).toEqual([...answers401].sort());
        // Everything still answered as a 403 is one of those, so an entry that
        // leaves the vectors cannot stay behind here as a pin on nothing.
        expect(answers401).toEqual(expect.arrayContaining(awaiting401));
    });

    it("pins every load step, so a new one cannot pass unanswered", () => {
        const loads = vectors.flatMap(vector => vector.steps.flatMap((step, index) =>
            isFactReadLoadStep(step) ? [`${vector.name} step ${index}`] : []));
        expect(loads.sort()).toEqual([...loadSteps].sort());
    });

    it("reports a divergence only for a vector it loads", () => {
        // A named divergence that names no vector would take one out of the
        // comparison with nothing to show for it.
        for (const name of Object.keys(diverges)) {
            expect(vectors.map(vector => vector.name)).toContain(name);
        }
    });

    vectors.filter(vector => diverges[vector.name] === undefined).forEach(vector => {
        it(`answers every read and feed of ${vector.name} as the spec does`, async () => {
            const replica = await replicaOf(vector);
            const observed: Answer[] = [];
            const expected: Answer[] = [];

            for (let index = 0; index < vector.steps.length; index++) {
                const step = vector.steps[index];
                if (isFactReadSaveStep(step)) {
                    await replica.save(step.save);
                    continue;
                }
                if (isFactReadLoadStep(step)) {
                    // Pinned above, and skipped rather than answered wrongly.
                    expect(loadSteps).toContain(`${vector.name} step ${index}`);
                    continue;
                }
                const at = `${vector.name} step ${index}`;
                const identity = identityOf(step.read.user);

                observed.push({ at, ...await replica.read(identity, step.read.givens) });
                expected.push({ at, ...answerOf(step.expected, at) });

                // Each feed of the read's specification, in `buildFeeds`'
                // order, answered for the same reader. The givens are compared
                // too: a feed uses some of the read's givens, and which ones is
                // part of what the vector states.
                const feeds = replica.feedsOf(step.read.givens);
                expect(feeds === undefined || feeds.length).toBe(
                    feeds === undefined || step.feeds.length);
                for (let i = 0; i < step.feeds.length; i++) {
                    const feedAt = `${at} feed ${i}`;
                    const feed = feeds === undefined ? undefined : feeds[i];
                    const before = replica.reads();
                    observed.push({
                        at: feedAt,
                        ...(feed === undefined
                            // The parser refused the specification, so it has
                            // no feeds: a client can neither read it nor
                            // subscribe to any feed of it, and each one is the
                            // same 400 the read is.
                            ? { status: 400, code: "bad_request", storeRead: false }
                            : {
                                givens: feed.givens,
                                ...await replica.feed(identity, feed.specification, feed.start),
                                storeRead: replica.reads() > before
                            })
                    });
                    expected.push({
                        at: feedAt,
                        ...(feed === undefined ? {} : { givens: step.feeds[i].givens }),
                        ...answerOf(step.feeds[i].expected, feedAt, step.feeds[i].givens),
                        // A page is read from the store exactly when it is
                        // served, which is criterion 2 for every refused feed.
                        storeRead: step.feeds[i].expected.status === 200
                    });
                }
            }

            expect(observed).toEqual(expected);
        });
    });
});

describe("what this server does with the fact read vectors it diverges from", () => {
    // Each of these states today's answer, so that a divergence which closes —
    // because jinaga stops refusing a product feed whole, or because `read`
    // gains the bound check `feeds` already has — shows up here as a red test
    // and the entry in `diverges` is revisited.
    const vectors = loadFactReadVectors();

    function vectorNamed(name: string): FactReadVector {
        const vector = vectors.find(candidate => candidate.name === name);
        if (vector === undefined) {
            throw new Error(`No fact read vector is named ${name}.`);
        }
        return vector;
    }

    ["sprint-board-archived-placed", "sprint-board-plan-last-placed", "team-alerts-product"]
        .forEach(name => {
            it(`refuses ${name}'s specification whole, as a read and as a rule`, () => {
                const vector = vectorNamed(name);
                // The read is the 400 the vector states, reached because the
                // parser refuses the specification rather than because any feed
                // of it was decided.
                expect(parseSpecification(vector.text)).toBeUndefined();
                // And the same text is the rule, so no server can be configured
                // the way the vector describes.
                expect(vector.rules.length).toBeGreaterThan(0);
                for (const rule of vector.rules) {
                    expect(() => parseRule(rule.shareText)).toThrow();
                }
                // The vector does expect one feed of it to be served, which is
                // the part this server cannot reach.
                const served = vector.steps.flatMap(step => isFactReadReadStep(step)
                    ? step.feeds.filter(feed => feed.expected.status === 200)
                    : []);
                expect(served.length).toBeGreaterThan(0);
            });
        });

    it("answers anonymous-unbound-proof's read with an error POST /read reports as 500", async () => {
        const vector = vectorNamed("anonymous-unbound-proof");
        const replica = await replicaOf(vector);
        for (const step of vector.steps) {
            if (isFactReadSaveStep(step)) {
                await replica.save(step.save);
            }
        }
        const unbound = vector.steps.flatMap((step, index) => isFactReadReadStep(step)
            ? [{ index, step }]
            : []);
        // Every read of this vector is the unbound one, and the vector says
        // each is 400.
        expect(unbound.length).toBeGreaterThan(0);
        for (const { step } of unbound) {
            expect(step.expected.status).toBe(400);
            expect(step.read.givens.length).toBeGreaterThan(1);
            const answer = replica.read(identityOf(step.read.user), step.read.givens);
            if (step.read.user === null) {
                // Nothing checks the proof, so the rules are asked first and
                // refuse this reader for want of a token (#324). The answer is
                // 401 rather than the 400 the vector states, and it is about
                // the reader rather than about the proof.
                await expect(answer).resolves.toEqual({
                    status: 401,
                    code: "unauthenticated",
                    wwwAuthenticate: schemeOfChallenge(authenticationChallenge())
                });
            }
            else {
                // A reader the rules admit reaches the store read, which
                // refuses the unbound proof with an error the router classifies
                // as neither `Invalid` nor `Forbidden`. Its classification is an
                // allow-list, so anything outside it is answered 500.
                // `replica.read` maps the two it knows and rethrows the rest,
                // which is what rejects here.
                await expect(answer).rejects.toThrow(/number of start references/);
            }
        }
    });
});

/** Every step a pinned entry could name, spelled as the pins spell it. */
function stepNames(vectors: FactReadVector[]): string[] {
    return vectors.flatMap(vector => vector.steps.flatMap((step, index) => {
        const at = `${vector.name} step ${index}`;
        if (isFactReadReadStep(step)) {
            return [at, ...step.feeds.map((_, feed) => `${at} feed ${feed}`)];
        }
        return isFactReadLoadStep(step) ? [at] : [];
    }));
}

/**
 * One answer, by the step it answers, so a failure names the step the vector
 * names.
 *
 * `results` and `tuples` are compared as sets at every depth, which
 * {@link asSet} and {@link resultKey} do before the answer is built, because
 * neither the read nor a feed page promises an order.
 */
interface Answer {
    readonly at: string;
    readonly status: number;
    readonly code: string;
    /** The ids of the facts a read returned, as sets at every depth. */
    readonly results?: string[];
    /** A feed page's tuples, as a set. */
    readonly tuples?: string[];
    /** The facts the read binds to the givens this feed uses. */
    readonly givens?: FactId[];
    /**
     * The scheme of the challenge a 401 carries, which is what a vector's
     * `wwwAuthenticate` field names (jinaga-spec#205). The header's parameters
     * are the deployment's and no vector states them, so the comparison is of
     * the scheme and not of the whole header.
     */
    readonly wwwAuthenticate?: string;
    /**
     * Whether answering this feed read the store.
     *
     * A refused feed must not: `feedWithDistribution` decides distribution
     * before it reads, so a denial never reaches `Storage.feed` and therefore
     * never reaches `sqlFromFeed`, which is the SQL the Postgres store builds
     * from a feed. This is #334's acceptance criterion 2, held for every
     * refused feed of every vector rather than for one.
     */
    readonly storeRead?: boolean;
}

type Outcome = Omit<Answer, "at" | "givens">;

/**
 * A vector's expected answer, in the shape {@link Answer} compares.
 *
 * `givens` is the facts the read binds to the givens a feed uses, and is
 * passed for a feed's answer alone. A feed page delivers the facts of each
 * solution's whole tuple, its givens included, with repeats removed
 * (`uniqueFactReferences(Object.values(result.tuple))` in jinaga's
 * `MemoryStore.feed`), and the feed route hands exactly those references to
 * the client. A vector's tuple states the facts bound to the feed's unknowns,
 * so the comparison adds the givens back and holds each tuple to a set, which
 * is how the vectors ask for tuples to be compared.
 */
function answerOf(response: FactReadResponse, at: string, givens: FactId[] = []): Outcome {
    const unauthenticated = response.status === 401;
    if (unauthenticated && !answers401.includes(at)) {
        throw new Error(`${at} answers 401, which no pinned entry names.`);
    }
    // A pinned entry is asserted as the 403 this replay still answers it.
    const asForbidden = unauthenticated && awaiting401.includes(at);
    return {
        status: asForbidden ? 403 : response.status,
        code: asForbidden ? "forbidden" : response.code,
        wwwAuthenticate: asForbidden ? undefined : response.wwwAuthenticate,
        results: response.results === undefined
            ? undefined
            : asSet(response.results.map(resultKey)),
        tuples: response.tuples === undefined
            ? undefined
            : asSet(response.tuples.map(tuple => tupleKey([...givens, ...tuple])))
    };
}

function asSet(keys: string[]): string[] {
    return [...new Set(keys)].sort();
}

/** A result as a string that ignores the order of, and repeats among, children. */
function resultKey(result: FactReadResult): string {
    return JSON.stringify([result.row, result.children.map(children => asSet(children.map(resultKey)))]);
}

/** A tuple as a set of ids, because a page promises no order within one. */
function tupleKey(tuple: (FactId | null)[]): string {
    return JSON.stringify(asSet(tuple.map(id => JSON.stringify(id))));
}

/** One feed of a read: the specification, and the facts it starts from. */
interface Feed {
    specification: Specification;
    /** The facts the read binds to the givens this feed uses. */
    givens: FactId[];
    start: FactReference[];
}

interface Replica {
    save(facts: VectorFact[]): Promise<void>;
    /** How many times the store's `feed` has been called. */
    reads(): number;
    read(identity: UserIdentity | null, givens: FactId[]): Promise<Outcome>;
    feed(identity: UserIdentity | null, feed: Specification, start: FactReference[]): Promise<Outcome>;
    /** Each feed of the read's specification, or undefined where it has none. */
    feedsOf(givens: FactId[]): Feed[] | undefined;
}

/**
 * The replica a vector runs against: a `MemoryStore`, a `MemoryKeystore` that
 * knows the vector's users, and an `AuthorizationKeystore` carrying the
 * vector's distribution rules.
 *
 * The specification every read proves with is parsed from the vector's `text`
 * with the parser `POST /read` itself uses, so a read here is one a client
 * could actually send.
 */
async function replicaOf(vector: FactReadVector): Promise<Replica> {
    const storage = new MemoryStore();
    const keystore = new MemoryKeystore();
    // Every user the vector names, resolved through the keystore before the
    // store is built, so the `Jinaga.User` facts it saves are the facts the
    // keystore answers with and `AuthorizationKeystore` resolves a reader
    // exactly as it does for a request.
    const publicKeys = new Map<FactId, string>();
    for (const step of vector.steps) {
        if (isFactReadSaveStep(step)) {
            for (const fact of step.save) {
                if (fact.type === "Jinaga.User" && !publicKeys.has(fact.id)) {
                    const userFact = await keystore.getOrCreateUserFact(identityOf(fact.id)!);
                    publicKeys.set(fact.id, userFact.fields.publicKey);
                }
            }
        }
    }
    const replay = new VectorReplay(vector.name, id => {
        const key = publicKeys.get(id);
        if (key === undefined) {
            throw new Error(`${vector.name} names user ${id}, whom no save step declares.`);
        }
        return key;
    });

    const factManager = new FactManager(
        new PassThroughFork(storage),
        new ObservableSource(storage),
        storage,
        new NetworkNoOp(),
        []);
    const authorization = new AuthorizationKeystore(
        factManager, storage, keystore, null, rulesOf(vector));

    const specification = parseSpecification(vector.text);
    const idByHash = new Map<string, FactId>();

    // Counting the store's own feed reads, which is where a feed page becomes
    // SQL in the Postgres store (`sqlFromFeed`). A denial is decided before
    // this is reached, and the count is what shows it.
    let feedReads = 0;
    const readFeed = storage.feed.bind(storage);
    storage.feed = (feed, start, bookmark) => {
        feedReads++;
        return readFeed(feed, start, bookmark);
    };

    function reference(id: FactId): FactReference {
        const found = replay.reference(id);
        if (found === undefined) {
            throw new Error(`${vector.name} names fact ${id}, which no save step declares.`);
        }
        return found;
    }

    function idOf(found: FactReference): FactId | null {
        return idByHash.get(`${found.type}|${found.hash}`) ?? null;
    }

    return {
        reads: () => feedReads,

        async save(facts) {
            const envelopes = replay.envelopes(facts);
            for (const fact of facts) {
                const found = reference(fact.id);
                idByHash.set(`${found.type}|${found.hash}`, fact.id);
            }
            await storage.save(envelopes);
        },

        feedsOf(givens) {
            if (specification === undefined) {
                return undefined;
            }
            const named = Object.fromEntries(specification.given.map((given, index) =>
                [given.label.name, { id: givens[index], reference: reference(givens[index]) }]));
            return buildFeeds(specification).map(feed => ({
                specification: feed,
                givens: feed.given.map(given => named[given.label.name].id),
                start: feed.given.map(given => named[given.label.name].reference)
            }));
        },

        async read(identity, givens) {
            if (specification === undefined) {
                // The parser refused the specification, which `toInvalidInput`
                // in the router classifies as `Invalid` and `handleError`
                // answers 400. That is what the vectors whose proof is not
                // bound (RR-1) expect.
                return { status: 400, code: "bad_request" };
            }
            try {
                const results = await authorization.read(
                    identity, givens.map(reference), specification);
                return {
                    status: 200,
                    code: "ok",
                    // The vector's own projection says which labels a row holds
                    // and in which order, and the parsed one says the same
                    // labels in the order the text declares them. A row is read
                    // from the vector's, so the two orders cannot disagree.
                    results: asSet(results.map(solution =>
                        resultKey(resultAt(vector.specification.projection, solution, idOf))))
                };
            }
            catch (error) {
                return refusalOf(error);
            }
        },

        async feed(identity, feed, start) {
            try {
                const result = await authorization.feedWithDistribution(identity, feed, start, "");
                if (result.type === "denied") {
                    return { status: 403, code: "forbidden" };
                }
                return {
                    status: 200,
                    code: "ok",
                    tuples: asSet(result.feed.tuples.map(tuple =>
                        tupleKey(tuple.facts.map(idOf))))
                };
            }
            catch (error) {
                return refusalOf(error);
            }
        }
    };
}

/** The answer a thrown refusal is, as the router reports it. */
function refusalOf(error: unknown): Outcome {
    if (error instanceof Unauthenticated) {
        // `handleError` answers 401 with the challenge this server builds, and
        // the scheme is read back out of that challenge rather than written
        // here, so this cannot agree with a vector while the header the server
        // sends names something else (#324).
        return {
            status: 401,
            code: "unauthenticated",
            wwwAuthenticate: schemeOfChallenge(authenticationChallenge())
        };
    }
    if (error instanceof Forbidden) {
        return { status: 403, code: "forbidden" };
    }
    if (error instanceof Invalid) {
        return { status: 400, code: "bad_request" };
    }
    throw error;
}

/**
 * The result the vector states, read out of what the replica returned.
 *
 * A read returns one `{ tuple, result }` per solution, and the tuple binds
 * every label the specification names to the fact it holds. So a row is read
 * from the tuple rather than from the projected value, which is what lets a
 * component that reads a field or a hash hold the id of the fact it is read
 * from, as the vectors state it (`vectors/README.md`, "fact-read"); the server
 * returns the field's value or the hash in its place.
 */
function resultAt(
    projection: any,
    solution: any,
    idOf: (reference: FactReference) => FactId | null
): FactReadResult {
    const components: any[] = projection.type === "composite" ? projection.components : [projection];
    const row = components
        .filter(component => component.type !== "specification")
        .map(component => {
            const found = solution.tuple[component.label] as FactReference | undefined;
            return found === undefined ? null : idOf(found);
        });
    const children = components
        .filter(component => component.type === "specification")
        .map(component => (solution.result[component.name] as any[])
            .map(child => resultAt(component.projection, child, idOf)));
    return { row, children };
}

/**
 * The specification a vector's reads prove with, or undefined where the parser
 * refuses it.
 *
 * `POST /read` parses the specification from the request body with this same
 * parser and then calls `expectEnd`, so text left over after the specification
 * is a refusal there and is one here. The router classifies any parse failure
 * as `Invalid`, which it answers 400. A specification it refuses therefore has
 * no feeds either: a client can neither read it nor subscribe to a feed of it.
 */
function parseSpecification(text: string): Specification | undefined {
    try {
        return parseWholeOf(text);
    }
    catch (error) {
        return undefined;
    }
}

/**
 * One specification, parsed from the whole of `text`.
 *
 * The parser is the one the read endpoint uses, and `expectEnd` is the rest of
 * that endpoint's contract: without it a vector whose text gained a second
 * specification, or lost a brace, would be replayed as whatever prefix parsed
 * rather than refused the way a request carrying it would be.
 */
function parseWholeOf(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    const specification = parser.parseSpecification();
    parser.expectEnd();
    return specification;
}

/**
 * The vector's distribution rules, built from each rule's own text.
 *
 * `DistributionRules.combine` takes a share specification and a user query, or
 * `null` for a rule that shares with everyone, and computes the rule's feeds
 * itself. So the rules the engine decides with are derived from the vendored
 * file and from jinaga's own loader, and nothing here restates them.
 */
function rulesOf(vector: FactReadVector): DistributionRules {
    return vector.rules.reduce(
        (rules, rule) => DistributionRules.combine(
            rules,
            parseRule(rule.shareText),
            rule.userText === null ? null : parseRule(rule.userText)),
        new DistributionRules([]));
}

function parseRule(text: string): Specification {
    return parseWholeOf(text);
}
