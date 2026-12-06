import {
    DistributionRules,
    FactManager,
    FactRecord,
    FactReference,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    Specification,
    SpecificationParser,
    User,
    UserIdentity,
    buildFeeds,
    buildModel,
    dehydrateFact
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { ConfiguredContentPolicy } from "../../src/content/content-policy";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// `ConfiguredContentPolicy.distributes` answers RR-3 from the distribution
// rules the server is configured with. The shape it exists to close is
// jinaga-spec's `content-fact-as-given`: a proof with no matches, which
// `buildFeeds` renders as no feeds at all, and which
// `DistributionEngine.canDistributeToAll` then admits vacuously. The first
// group of tests below is red on an implementation that passes those feeds
// straight through.
//
// The rules here are the smallest set that tells the two answers apart: one
// rule, sharing a group's documents with the group's members. A member is
// admitted for the specification that rule covers, and nobody is admitted for
// a specification no rule covers.

class Group {
    static Type = "Content.Group" as const;
    type = Group.Type;

    constructor(
        public readonly creator: User,
        public readonly name: string
    ) { }
}

class Member {
    static Type = "Content.Member" as const;
    type = Member.Type;

    constructor(
        public readonly group: Group,
        public readonly user: User
    ) { }
}

class Document {
    static Type = "Content.Document" as const;
    type = Document.Type;

    constructor(
        public readonly group: Group,
        public readonly contentHash: string
    ) { }
}

const model = buildModel(b => b
    .type(Group, f => f
        .predecessor("creator", User))
    .type(Member, f => f
        .predecessor("group", Group)
        .predecessor("user", User))
    .type(Document, f => f
        .predecessor("group", Group))
);

const documentsInGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Document)
        .join(document => document.group, group));

const membersOfGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Member)
        .join(member => member.group, group)
        .selectMany(member => facts.ofType(User)
            .join(user => user, member.user)));

const membersOfDocumentGroup = model.given(Document).match((document, facts) =>
    facts.ofType(Member)
        .join(member => member.group, document.group));

/** One rule: a group's documents, shared with the group's members. */
const documentsSharedWithGroupMembers = new DistributionRules([])
    .share(documentsInGroup)
    .with(membersOfGroup);

/**
 * One rule: the members of a document's group, shared with everyone.
 *
 * This is the configuration #280 reopened on. The rule covers a match that
 * starts at a document, so a proof bound to the content fact can carry a feed
 * the rule admits for every reader, which is what made the given riding
 * alongside it invisible.
 */
const groupMembersSharedWithEveryone = new DistributionRules([])
    .share(membersOfDocumentGroup)
    .withEveryone();

/**
 * A proof as it reaches the read endpoint: specification text, parsed.
 *
 * The router parses a read's proof from the request body with this same
 * parser (`src/http/router.ts`), so a proof written here is one a reader could
 * actually send, including the match-less one the DSL has no way to express.
 */
function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

/** jinaga-spec's `content-fact-as-given`: the content key, proved by itself. */
const contentFactAsGiven = parse(`
    (d: Content.Document) {
    } => d
`);

/** The specification the one distribution rule covers. */
const documentsOfGroup = parse(`
    (g: Content.Group) {
        d: Content.Document [
            d->group: Content.Group = g
        ]
    } => d
`);

/** A specification no rule covers, over the same givens. */
const membersOfGroupProof = parse(`
    (g: Content.Group) {
        m: Content.Member [
            m->group: Content.Group = g
        ]
    } => m
`);

/**
 * The composite proof of #280: the content fact as a given, named in the
 * projection, beside a match that `groupMembersSharedWithEveryone` covers.
 */
const documentWithItsGroupMembers = parse(`
    (d: Content.Document) {
        m: Content.Member [
            m->group: Content.Group = d->group: Content.Group
        ]
    } => {
        doc = d
        mem = m
    }
`);

/** The same, with the given named one level down, in a child specification. */
const documentWithGroupMembersInChild = parse(`
    (d: Content.Document) {
    } => {
        kids = {
            m: Content.Member [
                m->group: Content.Group = d->group: Content.Group
            ]
        } => {
            doc = d
            mem = m
        }
    }
`);

/** The same match, projecting only its unknown: what that rule covers. */
const groupMembersOfDocument = parse(`
    (d: Content.Document) {
        m: Content.Member [
            m->group: Content.Group = d->group: Content.Group
        ]
    } => m
`);

/**
 * The **Alias** row of #280: an unknown bound to the given by identity.
 *
 * `x = d` discovers no successor, so `buildFeeds` gives the proof no feed at
 * all, and the label the projection names is an unknown rather than a given,
 * so a feed built per projected given does not reach it either.
 */
const documentAliased = parse(`
    (d: Content.Document) {
        x: Content.Document [
            x = d
        ]
    } => x
`);

/**
 * The **Predecessor walk** row of #280: an unknown reached by walking from the
 * given to its predecessor.
 *
 * Also no successor and so no feed. The fact this proof yields is the
 * document's group, not the document, which is what makes the row a disclosure
 * of a second fact's object to anyone holding a document's hash. `distributes`
 * is not shown a key, so its refusal is of the proof itself, for every key the
 * proof could yield.
 */
const documentGroupByWalk = parse(`
    (d: Content.Document) {
        g: Content.Group [
            g = d->group: Content.Group
        ]
    } => g
`);

const memberIdentity: UserIdentity = { provider: "test", id: "member" };
const strangerIdentity: UserIdentity = { provider: "test", id: "stranger" };

async function givenGroupWithOneDocument(
    distributionRules: DistributionRules = documentsSharedWithGroupMembers
) {
    const store = new MemoryStore();
    const keystore = new MemoryKeystore();

    // Both identities hold a user fact, as an authenticated caller does.
    const memberFact = await keystore.getOrCreateUserFact(memberIdentity);
    const strangerFact = await keystore.getOrCreateUserFact(strangerIdentity);
    const memberUser = new User(memberFact.fields.publicKey);
    const strangerUser = new User(strangerFact.fields.publicKey);

    const group = new Group(memberUser, "editors");
    const membership = new Member(group, memberUser);
    const document = new Document(group, "the content hash");

    const records: FactRecord[] = [
        ...dehydrateFact(memberUser),
        ...dehydrateFact(strangerUser),
        ...dehydrateFact(group),
        ...dehydrateFact(membership),
        ...dehydrateFact(document)
    ];
    const seen = new Set<string>();
    await store.save(records
        .filter(record => {
            const key = `${record.type}|${record.hash}`;
            if (seen.has(key)) {
                return false;
            }
            seen.add(key);
            return true;
        })
        .map(fact => ({ fact, signatures: [] })));

    const factManager = new FactManager(
        new PassThroughFork(store),
        new ObservableSource(store),
        store,
        new NetworkNoOp(),
        []);
    const authorization = new AuthorizationKeystore(
        factManager, store, keystore, null, distributionRules);

    return {
        policy: new ConfiguredContentPolicy(authorization),
        groupReference: referenceOf(group, Group.Type),
        documentReference: referenceOf(document, Document.Type)
    };
}

function referenceOf(fact: Group | Member | Document, type: string): FactReference {
    const record = dehydrateFact(fact).find(candidate => candidate.type === type);
    if (record === undefined) {
        throw new Error(`No ${type} among the records of the fact.`);
    }
    return { type: record.type, hash: record.hash };
}

describe("ConfiguredContentPolicy.mayCreate", () => {
    it("asks the authorization it was given, about the user and the fact it was asked about", async () => {
        // Whether the rules admit a writer is #274's decision, and
        // `test/authorization/mayCreateSpec.ts` is where it is checked. What
        // this policy adds is the forwarding, so that is what this asserts:
        // the answer is the authorization's, and the question reaches it
        // unaltered.
        const asked: { user: UserIdentity; fact: FactReference }[] = [];
        const policy = new ConfiguredContentPolicy({
            mayCreate(user: UserIdentity, fact: FactReference) {
                asked.push({ user, fact });
                return Promise.resolve(false);
            },
            verifyDistribution() {
                throw new Error("A write asks nothing of the distribution rules.");
            }
        });
        const fact: FactReference = { type: Document.Type, hash: "a document" };

        expect(await policy.mayCreate(strangerIdentity, fact)).toBe(false);
        expect(asked).toEqual([{ user: strangerIdentity, fact }]);
    });
});

describe("ConfiguredContentPolicy.distributes", () => {
    it("builds no feeds for a proof that is only its given", () => {
        // The premise the rest of this file rests on, stated where a jinaga
        // release that changed it would fail one test rather than silently
        // making three of them vacuous.
        expect(buildFeeds(contentFactAsGiven)).toHaveLength(0);
        expect(buildFeeds(documentsOfGroup)).toHaveLength(1);
    });

    it("denies a proof that yields its own given to a reader no rule admits", async () => {
        const { policy, documentReference } = await givenGroupWithOneDocument();

        const distributes = await policy.distributes(
            strangerIdentity, contentFactAsGiven, [documentReference]);

        expect(distributes).toBe(false);
    });

    it("denies a proof that yields its own given to a caller with no identity", async () => {
        const { policy, documentReference } = await givenGroupWithOneDocument();

        const distributes = await policy.distributes(
            null, contentFactAsGiven, [documentReference]);

        expect(distributes).toBe(false);
    });

    it("answers a proof that yields its own given from the rules, so a member is denied it too", async () => {
        // No rule shares `(d: Document) { } => d`, so the answer for a member
        // is the rules' answer and not a concession to the reader's standing.
        // That is what makes the two denials above the rules' decision rather
        // than a guard that rejects the empty feed list.
        const { policy, documentReference } = await givenGroupWithOneDocument();

        const distributes = await policy.distributes(
            memberIdentity, contentFactAsGiven, [documentReference]);

        expect(distributes).toBe(false);
    });

    it("denies a specification no rule covers", async () => {
        const { policy, groupReference } = await givenGroupWithOneDocument();

        const distributes = await policy.distributes(
            memberIdentity, membersOfGroupProof, [groupReference]);

        expect(distributes).toBe(false);
    });

    it("admits the specification a rule shares to a member of the group", async () => {
        const { policy, groupReference } = await givenGroupWithOneDocument();

        const distributes = await policy.distributes(
            memberIdentity, documentsOfGroup, [groupReference]);

        expect(distributes).toBe(true);
    });

    it("denies the specification a rule shares to a reader outside the group", async () => {
        const { policy, groupReference } = await givenGroupWithOneDocument();

        const distributes = await policy.distributes(
            strangerIdentity, documentsOfGroup, [groupReference]);

        expect(distributes).toBe(false);
    });

    it("admits any reader where no distribution rules are configured", async () => {
        // What `POST /read` answers for the same configuration
        // (`src/authorization/authorization-keystore.ts`): with no rules, no
        // read is checked against them. The policy inherits that answer rather
        // than deciding one of its own, so this is the one case where the
        // match-less proof is admitted.
        const store = new MemoryStore();
        const keystore = new MemoryKeystore();
        await keystore.getOrCreateUserFact(strangerIdentity);
        const factManager = new FactManager(
            new PassThroughFork(store),
            new ObservableSource(store),
            store,
            new NetworkNoOp(),
            []);
        const authorization = new AuthorizationKeystore(
            factManager, store, keystore, null, null);
        const policy = new ConfiguredContentPolicy(authorization);

        const distributes = await policy.distributes(
            strangerIdentity, contentFactAsGiven,
            [{ type: Document.Type, hash: "any document" }]);

        expect(distributes).toBe(true);
    });
});

// The shape #280 reopened on. A proof names the content fact as a given and
// names that given in its projection, so the fact is in the proof's results
// and `confirms` yields the content key from it. `buildFeeds` produces one
// feed per match, and a given is not a match, so no feed covers the given: the
// rules are asked about everything the proof reaches except the content fact
// itself. Where the proof's matches are covered — and a rule that shares the
// members of a document's group with everyone covers them for every reader —
// the whole proof is admitted, and a stranger is served the object.
//
// The six denials below are red on an implementation that asks the rules about
// `buildFeeds(specification)` alone, whether or not it falls back to the
// specification itself when that list is empty: this proof's list is not
// empty.
describe("ConfiguredContentPolicy.distributes, where a rule covers a match beside the given", () => {
    it("admits the covered match, projected on its own", async () => {
        // The premise the denials below rest on. The rule does reach this
        // proof's match, for a reader it has never heard of, so each denial
        // that follows comes from the given's own feed rather than from the
        // rule failing to cover the match.
        const { policy, documentReference } = await givenGroupWithOneDocument(
            groupMembersSharedWithEveryone);

        const distributes = await policy.distributes(
            strangerIdentity, groupMembersOfDocument, [documentReference]);

        expect(distributes).toBe(true);
    });

    it("denies a proof that names its given beside a covered match, to a reader no rule admits", async () => {
        const { policy, documentReference } = await givenGroupWithOneDocument(
            groupMembersSharedWithEveryone);

        const distributes = await policy.distributes(
            strangerIdentity, documentWithItsGroupMembers, [documentReference]);

        expect(distributes).toBe(false);
    });

    it("denies a proof that names its given beside a covered match, to a caller with no identity", async () => {
        const { policy, documentReference } = await givenGroupWithOneDocument(
            groupMembersSharedWithEveryone);

        const distributes = await policy.distributes(
            null, documentWithItsGroupMembers, [documentReference]);

        expect(distributes).toBe(false);
    });

    it("denies a proof that names its given beside a covered match, to a member of the group", async () => {
        // No configured rule shares the document itself, so the answer for a
        // member is the rules' answer too. A member who may have the object
        // proves it through a match, which this change leaves alone.
        const { policy, documentReference } = await givenGroupWithOneDocument(
            groupMembersSharedWithEveryone);

        const distributes = await policy.distributes(
            memberIdentity, documentWithItsGroupMembers, [documentReference]);

        expect(distributes).toBe(false);
    });

    it("denies a proof that names its given inside a child specification, to a reader no rule admits", async () => {
        const { policy, documentReference } = await givenGroupWithOneDocument(
            groupMembersSharedWithEveryone);

        const distributes = await policy.distributes(
            strangerIdentity, documentWithGroupMembersInChild, [documentReference]);

        expect(distributes).toBe(false);
    });

    it("denies a proof that names its given inside a child specification, to a caller with no identity", async () => {
        const { policy, documentReference } = await givenGroupWithOneDocument(
            groupMembersSharedWithEveryone);

        const distributes = await policy.distributes(
            null, documentWithGroupMembersInChild, [documentReference]);

        expect(distributes).toBe(false);
    });

    it("denies a proof that names its given inside a child specification, to a member of the group", async () => {
        const { policy, documentReference } = await givenGroupWithOneDocument(
            groupMembersSharedWithEveryone);

        const distributes = await policy.distributes(
            memberIdentity, documentWithGroupMembersInChild, [documentReference]);

        expect(distributes).toBe(false);
    });
});

// The two zero-feed rows of #280. Neither names its given in the projection,
// so the feed built per projected given does not reach either of them, and
// `buildFeeds` builds nothing for a label reached by identity or by a
// predecessor walk. The proof therefore arrives at the rules as an empty feed
// list, and `canDistributeToAll` over no feeds succeeds vacuously: every rule
// holds of every member of the empty set.
//
// The refusal under test is of the empty list itself, so each row is run under
// both rule sets. `groupMembersSharedWithEveryone` admits a stranger for a
// proof bound to the same given that does build a feed — the premise test in
// the group above — so a denial here is the empty list and not a rule set that
// happens to share nothing with this reader.
describe("ConfiguredContentPolicy.distributes, where the proof builds no feeds", () => {
    it("builds no feeds for a label reached by identity or by a predecessor walk", () => {
        // The premise the denials below rest on, stated where a jinaga release
        // that gave either shape a feed would fail one test rather than
        // silently making the rest of them vacuous.
        expect(buildFeeds(documentAliased)).toHaveLength(0);
        expect(buildFeeds(documentGroupByWalk)).toHaveLength(0);
    });

    const rows: [string, Specification][] = [
        ["an unknown aliased to its given", documentAliased],
        ["an unknown walked to its given's predecessor", documentGroupByWalk]
    ];

    const readers: [string, UserIdentity | null][] = [
        ["a reader no rule admits", strangerIdentity],
        ["a caller with no identity", null],
        ["a member of the group", memberIdentity]
    ];

    const ruleSets: [string, DistributionRules][] = [
        ["documents shared with group members", documentsSharedWithGroupMembers],
        ["group members shared with everyone", groupMembersSharedWithEveryone]
    ];

    rows.forEach(([row, specification]) => {
        readers.forEach(([reader, identity]) => {
            ruleSets.forEach(([ruleSet, rules]) => {
                it(`denies a proof that yields ${row}, to ${reader}, under ${ruleSet}`, async () => {
                    const { policy, documentReference } = await givenGroupWithOneDocument(rules);

                    const distributes = await policy.distributes(
                        identity, specification, [documentReference]);

                    expect(distributes).toBe(false);
                });
            });
        });
    });
});
