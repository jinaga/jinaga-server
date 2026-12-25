import express from "express";
import { AddressInfo } from "net";

import {
    DistributionRules,
    FactManager,
    FactReference,
    FeedCache,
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
import { HttpRouter, RequestUser } from "../../src/http/router";
import { MemoryKeystore } from "../../src/memory/memory-keystore";
import { VectorReplay } from "./replay";
import {
    FactId,
    FactReadCode,
    FactReadReadStep,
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
// A read is answered through `POST /read` itself: the request carries a
// declaration built from the step's own givens, and the status, the code and
// the facts are read back off the wire (issue #347). Below the router, a shape
// no declaration can express reaches the store, and #334 pinned one such
// answer as a divergence; the route cannot receive it, so the replay now
// derives which steps those are and reports them instead of pinning them.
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
 * None of the three is a disagreement about a read's answer: each is a rule
 * jinaga refuses to load.
 *
 * A fourth entry, `anonymous-unbound-proof`, was pinned here by #334 and is
 * gone. Its read steps carry more start facts than the specification declares
 * givens, which is a request no declaration can express, so the route cannot
 * receive it at all. {@link expressibleOverHttp} derives that from the step
 * and the specification, and the replay reports those steps rather than
 * pinning the vector (issue #347). Its feed steps are replayed with every
 * other vector's.
 */
const diverges: { readonly [name: string]: string } = {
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

    it("reports every read step no declaration can express", () => {
        // Derived from each step and its own specification rather than read
        // off a list of names. `selectStart` binds one start fact per given,
        // found by the given's own name, so a step whose givens outnumber or
        // fall short of the specification's is a request `POST /read` cannot
        // be sent, whatever the store would make of it when called directly.
        const inexpressible = vectors.flatMap(vector => {
            const specification = parseSpecification(vector.text);
            const declared = specification === undefined
                ? undefined
                : specification.given.length;
            return vector.steps.flatMap((step, index) => isFactReadReadStep(step)
                && !expressibleOverHttp(step, declared)
                ? [{ at: `${vector.name} step ${index}`, expected: step.expected }]
                : []);
        });

        // The corpus carries such a step, so the skip in the replay below is
        // not vacuous. A corpus that stopped carrying one would fail here
        // rather than quietly leave the derivation untested.
        expect(inexpressible.length).toBeGreaterThan(0);
        // And each one is a 400 in the spec. That is the finding this replaces
        // #334's pin with: the answer the vector asks for is the answer to a
        // request no client can send, so it is the route's start-fact binding
        // that rules the shape out rather than any check inside the read.
        for (const { expected } of inexpressible) {
            expect(expected.status).toBe(400);
        }
    });

    vectors.filter(vector => diverges[vector.name] === undefined).forEach(vector => {
        it(`answers every read and feed of ${vector.name} as the spec does`, async () => {
            const replica = await replicaOf(vector);
            try {
                await compare(vector, replica);
            }
            finally {
                await replica.close();
            }
        });
    });

    /**
     * Every read and feed of one vector, compared with what it states.
     *
     * Separated from the `it` so that the replica's HTTP server is closed on
     * every exit, including a failed expectation.
     */
    async function compare(vector: FactReadVector, replica: Replica): Promise<void> {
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

            if (expressibleOverHttp(step, replica.declaredGivens())) {
                observed.push({ at, ...await replica.read(identity, step.read.givens) });
                expected.push({ at, ...answerOf(step.expected, at, replica.statedResult) });
            }
            else {
                // Reported by the test above and left out of the
                // comparison, because no request carries this step. The
                // skip is derived: it fires only where the step's givens
                // and the specification's disagree in number.
                expect(step.read.givens.length).not.toBe(replica.declaredGivens());
            }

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
                    ...answerOf(
                        step.feeds[i].expected, feedAt, replica.statedResult,
                        step.feeds[i].givens),
                    // A page is read from the store exactly when it is
                    // served, which is criterion 2 for every refused feed.
                    storeRead: step.feeds[i].expected.status === 200
                });
            }
        }

        expect(observed).toEqual(expected);
    }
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

});

/**
 * Whether a read step can be written as a request `POST /read` can receive.
 *
 * The route resolves one start fact per given, by the given's own name, from
 * the request's declaration (`selectStart`). So a step that binds a different
 * number of start facts than the specification declares givens is a shape no
 * declaration can carry, and the answer the vector states for it is unreachable
 * over HTTP. jinaga-spec reaches such a step by calling the read directly.
 *
 * `declaredGivens` is undefined where the parser refused the specification. The
 * route refuses that request before it reads any declaration, so the step is
 * expressible: it is sent as the specification text alone.
 */
function expressibleOverHttp(step: FactReadReadStep, declaredGivens: number | undefined): boolean {
    return declaredGivens === undefined || step.read.givens.length === declaredGivens;
}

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
    /** The values a read returned, as sets at every depth. */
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
function answerOf(
    response: FactReadResponse,
    at: string,
    stated: (result: FactReadResult) => WireResult,
    givens: FactId[] = []
): Outcome {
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
            : asSet(response.results.map(result => resultKey(stated(result)))),
        tuples: response.tuples === undefined
            ? undefined
            : asSet(response.tuples.map(tuple => tupleKey([...givens, ...tuple])))
    };
}

function asSet(keys: string[]): string[] {
    return [...new Set(keys)].sort();
}

/**
 * One result, in the shape the two sides are compared in.
 *
 * A row holds what `POST /read` carries for each component of the projection:
 * a fact as `type|hash`, a hash as the hash itself, and a field as the field's
 * value. The vector states the id of the fact each component is read from, and
 * `vectors/README.md` ("fact-read") states that a server returns the field's
 * value or the hash in its place, so the expected side translates each id into
 * that value through the fact the vector saved for it, and the observed side
 * reads it off the response.
 */
interface WireResult {
    readonly row: unknown[];
    readonly children: WireResult[][];
}

/** A result as a string that ignores the order of, and repeats among, children. */
function resultKey(result: WireResult): string {
    return JSON.stringify([result.row, result.children.map(children => asSet(children.map(resultKey)))]);
}

/**
 * A projected fact, as the fact the vector's own id names.
 *
 * `POST /read` returns a projected fact hydrated, and a hydrated fact carries
 * no hash. Nor can one be computed back from it: `extractResults` reads every
 * array it meets as a list of projected results, so each element of a
 * multi-valued predecessor reaches the client as null, and the predecessors a
 * hash is computed over are gone. That is a defect of the route rather than of
 * this replay, and the pull request reports it.
 *
 * A fact is therefore identified by its type and its fields. `VectorReplay`
 * gives every fact the vector's name and the vector's own id, exactly so that
 * two facts of one type cannot collide, so no two facts of a vector share both,
 * and the comparison is as exact as one over ids. The keys are sorted, so the
 * order a response happens to carry them in is not part of it.
 */
function fieldsKey(fields: { [field: string]: any }): string {
    return JSON.stringify(Object.keys(fields).sort().map(name => [name, fields[name]]));
}

/** The fields of a projected fact: every value that is not a predecessor. */
function fieldsOfProjected(value: any): { [field: string]: any } {
    return Object.fromEntries(Object.entries(value)
        .filter(([name, field]) => name !== "type" && typeof field !== "object"));
}

/**
 * Every field name a projection reads, at any depth.
 *
 * A vector states the id of the fact a field is read from and no value for the
 * field itself, and `VectorReplay` gives a fact only the fields that keep its
 * hash apart, so nothing carries a projected field's name and every such cell
 * reads as absent on both sides of the comparison. The replay gives each fact
 * a value of its own under each of these names, derived from the vector rather
 * than stated by it, so that a field read from the wrong fact, or left out of
 * the response altogether, no longer compares equal to the right answer.
 */
function projectedFieldNames(projection: any): string[] {
    const { singular, children } = componentsOf(projection);
    return [
        ...singular.filter(component => component.type === "field").map(component => component.field),
        ...children.flatMap(component => projectedFieldNames(component.projection))
    ];
}

/**
 * The components of a projection, in the order a vector's row and children
 * state them: every component that is not a child specification contributes one
 * cell of the row, and every child specification one list of children.
 */
function componentsOf(projection: any): { singular: any[], children: any[] } {
    const components: any[] = projection.type === "composite" ? projection.components : [projection];
    return {
        singular: components.filter(component => component.type !== "specification"),
        children: components.filter(component => component.type === "specification")
    };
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
    /**
     * The number of givens the read's specification declares, or undefined
     * where the parser refused it. {@link expressibleOverHttp} reads it.
     */
    declaredGivens(): number | undefined;
    /** The answer `POST /read` gives this reader for these givens. */
    read(identity: UserIdentity | null, givens: FactId[]): Promise<Outcome>;
    feed(identity: UserIdentity | null, feed: Specification, start: FactReference[]): Promise<Outcome>;
    /** Each feed of the read's specification, or undefined where it has none. */
    feedsOf(givens: FactId[]): Feed[] | undefined;
    /** One result the vector states, in the shape the answer is compared in. */
    statedResult(result: FactReadResult): WireResult;
    /** Stop the server this replica answers reads through. */
    close(): Promise<void>;
}

/**
 * The fact read codes, by the status each one carries.
 *
 * `POST /read` answers in plain text and carries no machine-readable code, so
 * the code is derived from the status rather than parsed out of the body. A
 * status outside this map is reported as `status_<n>`, which compares unequal
 * to whatever the vector states and so shows up in the diff rather than
 * throwing out of the replay.
 */
const codeByStatus: { readonly [status: number]: FactReadCode } = {
    200: "ok",
    400: "bad_request",
    401: "unauthenticated",
    403: "forbidden"
};

function codeOf(status: number): string {
    return codeByStatus[status] ?? `status_${status}`;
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
    const fieldNames = [...new Set(projectedFieldNames(vector.specification.projection))];
    const replay = new VectorReplay(
        vector.name,
        id => {
            const key = publicKeys.get(id);
            if (key === undefined) {
                throw new Error(`${vector.name} names user ${id}, whom no save step declares.`);
            }
            return key;
        },
        // One value per fact under each name the projection reads, so the
        // comparison of a field cell is of a value only the right fact carries.
        fact => Object.fromEntries(fieldNames.map(name => [name, `${name} of ${fact.id}`])));

    const factManager = new FactManager(
        new PassThroughFork(storage),
        new ObservableSource(storage),
        storage,
        new NetworkNoOp(),
        []);
    const authorization = new AuthorizationKeystore(
        factManager, storage, keystore, null, rulesOf(vector));

    // The route itself, so a read is the request a client sends rather than a
    // call below it. The reader of the step in hand is applied by the
    // middleware: `POST /read` takes its identity from `req.user`, as whatever
    // authentication a host mounts in front of this router leaves it.
    let currentUser: RequestUser | undefined;
    const router = new HttpRouter(factManager, authorization, new FeedCache(), "*");
    const app = express();
    app.use(express.text());
    app.use((req, _res, next) => {
        (req as any).user = currentUser;
        next();
    });
    app.use(router.handler);
    const server = app.listen(0);
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const specification = parseSpecification(vector.text);
    const idByHash = new Map<string, FactId>();
    // Each saved fact's fields, by the id the vector names it with. A field
    // component of a projection returns the field's value over HTTP, and this
    // is where the expected value for the fact the vector's row names is read
    // from. The vectors state no field values of their own: `VectorReplay`
    // gives every fact the fields that keep its hash distinct, so a component
    // naming any other field reads undefined on both sides.
    const fieldsById = new Map<FactId, { [field: string]: any }>();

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

    /** `let g: Group = #hash` for each given, as a request declares them. */
    function declarationOf(givens: FactId[]): string {
        return specification!.given
            .map((given, index) =>
                `let ${given.label.name}: ${given.label.type} = #${reference(givens[index]).hash}`)
            .join("\n");
    }

    /** What the response carries for one component of the fact an id names. */
    function statedValue(component: any, id: FactId | null): unknown {
        if (id === null) {
            return null;
        }
        if (component.type === "fact") {
            const fields = fieldsById.get(id);
            if (fields === undefined) {
                throw new Error(`${vector.name} names fact ${id}, which no save step declares.`);
            }
            return `${reference(id).type}|${fieldsKey(fields)}`;
        }
        if (component.type === "hash") {
            return reference(id).hash;
        }
        if (component.type === "field") {
            const fields = fieldsById.get(id);
            if (fields === undefined) {
                throw new Error(`${vector.name} names fact ${id}, which no save step declares.`);
            }
            return fields[component.field] ?? null;
        }
        throw new Error(`${vector.name} projects a ${component.type}, which this replay cannot read.`);
    }

    /** One result the vector states, as the response would carry it. */
    function statedAt(projection: any, result: FactReadResult): WireResult {
        const { singular, children } = componentsOf(projection);
        return {
            row: singular.map((component, index) => statedValue(component, result.row[index])),
            children: children.map((component, index) => result.children[index]
                .map(child => statedAt(component.projection, child)))
        };
    }

    /** One result the response carried, in the same shape. */
    function observedResult(projection: any, value: any): WireResult {
        const { singular, children } = componentsOf(projection);
        // A projection of one component projects the value itself; a composite
        // one names each component, and the response is an object of those
        // names.
        const composite = projection.type === "composite";
        return {
            row: singular.map(component => {
                const found = composite ? value[component.name] : value;
                if (found === undefined || found === null) {
                    return null;
                }
                return component.type === "fact"
                    ? `${found.type}|${fieldsKey(fieldsOfProjected(found))}`
                    : found;
            }),
            children: children.map(component => (value[component.name] as any[])
                .map(child => observedResult(component.projection, child)))
        };
    }

    return {
        reads: () => feedReads,

        async save(facts) {
            const envelopes = replay.envelopes(facts);
            for (let index = 0; index < facts.length; index++) {
                const fact = facts[index];
                const found = reference(fact.id);
                idByHash.set(`${found.type}|${found.hash}`, fact.id);
                fieldsById.set(fact.id, envelopes[index].fact.fields);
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

        declaredGivens: () => specification === undefined
            ? undefined
            : specification.given.length,

        async read(identity, givens) {
            // The request a client sends: a declaration that binds each given
            // of the specification to the fact the step names, and then the
            // vector's own text. Where the parser refuses the specification
            // there are no givens to declare, and the route refuses the body
            // before it reads a declaration, so the text goes on its own.
            const body = specification === undefined
                ? vector.text
                : `${declarationOf(givens)}\n${vector.text}`;
            currentUser = identity === null
                ? undefined
                : { provider: identity.provider, id: identity.id, profile: { displayName: identity.id } };
            const response = await fetch(`${baseUrl}/read`, {
                method: "POST",
                headers: { "Content-Type": "text/plain", "Accept": "application/json" },
                body
            });
            if (response.status !== 200) {
                // A 401 carries the challenge the server built (#324). Its
                // scheme is read off the header the response actually sent,
                // rather than rebuilt here, so this cannot agree with a vector
                // while the client is told to authenticate another way.
                const challenge = response.headers.get("WWW-Authenticate");
                return {
                    status: response.status,
                    code: codeOf(response.status),
                    ...(challenge === null ? {} : { wwwAuthenticate: schemeOfChallenge(challenge) })
                };
            }
            const projected = await response.json() as any[];
            return {
                status: 200,
                code: "ok",
                // Read against the vector's own projection, which is what
                // fixes the order of a row's cells; the response names each
                // component, so a cell is found by name rather than by
                // position, and the order the parsed text happens to declare
                // them in does not enter. A component the response does not
                // carry reads as null and shows up in the comparison.
                results: asSet(projected.map(value =>
                    resultKey(observedResult(vector.specification.projection, value))))
            };
        },

        statedResult(result) {
            return statedAt(vector.specification.projection, result);
        },

        close() {
            return new Promise<void>(resolve => server.close(() => resolve()));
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
