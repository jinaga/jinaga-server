import {
    DistributionRules,
    FactManager,
    FactRecord,
    FactReference,
    Forbidden,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    Specification,
    SpecificationParser,
    User,
    UserIdentity,
    buildModel,
    dehydrateFact
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { ConfiguredContentPolicy } from "../../src/content/content-policy";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// `ConfiguredContentPolicy.distributes` answers RR-3, and in Phase 1 it
// refuses every read. The rule that admits one compares whole specifications
// by canonical form, which this server reaches through jinaga.js and jinaga.js
// does not have yet (jinaga/jinaga.js#479); the feeds a proof builds do not
// answer the question, because a feed flattens conditions into matches
// (#323, item 1).
//
// So each test below pairs a refusal with the premise that the configured
// rules would have admitted the same read. `AuthorizationKeystore.read` is the
// path `POST /read` takes through those rules, so a premise that admits is
// evidence the rules share the specification, and the refusal beside it is the
// policy's own answer rather than a rule that happens to share nothing with
// this reader. Change the fixture's rules and the premise goes red.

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

/** One rule: a group's documents, shared with the group's members. */
const documentsSharedWithGroupMembers = new DistributionRules([])
    .share(documentsInGroup)
    .with(membersOfGroup);

/**
 * A proof as it reaches the read endpoint: specification text, parsed.
 *
 * The router parses a read's proof from the request body with this same
 * parser (`src/http/router.ts`), so a proof written here is one a reader could
 * actually send.
 */
function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

/** The specification the one distribution rule shares with group members. */
const documentsOfGroup = parse(`
    (g: Content.Group) {
        d: Content.Document [
            d->group: Content.Group = g
        ]
    } => d
`);

const memberIdentity: UserIdentity = { provider: "test", id: "member" };
const strangerIdentity: UserIdentity = { provider: "test", id: "stranger" };

async function givenGroupWithOneDocument(
    distributionRules: DistributionRules | null = documentsSharedWithGroupMembers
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
        authorization,
        policy: new ConfiguredContentPolicy(authorization),
        groupReference: referenceOf(group, Group.Type)
    };
}

function referenceOf(fact: Group | Member | Document, type: string): FactReference {
    const record = dehydrateFact(fact).find(candidate => candidate.type === type);
    if (record === undefined) {
        throw new Error(`No ${type} among the records of the fact.`);
    }
    return { type: record.type, hash: record.hash };
}

/** Whether the configured rules send this read to this reader. */
async function rulesAdmit(
    authorization: AuthorizationKeystore,
    identity: UserIdentity | null,
    start: FactReference[],
    specification: Specification
): Promise<boolean> {
    try {
        await authorization.read(identity, start, specification);
        return true;
    }
    catch (error) {
        if (error instanceof Forbidden) {
            return false;
        }
        throw error;
    }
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
            }
        });
        const fact: FactReference = { type: Document.Type, hash: "a document" };

        expect(await policy.mayCreate(strangerIdentity, fact)).toBe(false);
        expect(asked).toEqual([{ user: strangerIdentity, fact }]);
    });
});

describe("ConfiguredContentPolicy.distributes", () => {
    it("refuses a member the specification the configured rules share with them", async () => {
        const { authorization, policy, groupReference } = await givenGroupWithOneDocument();

        // The premise: this is the specification the one rule shares, and the
        // member is who it shares it with, so `POST /read` serves them.
        expect(await rulesAdmit(
            authorization, memberIdentity, [groupReference], documentsOfGroup)).toBe(true);

        expect(await policy.distributes(
            memberIdentity, documentsOfGroup, [groupReference])).toBe(false);
    });

    it("refuses a reader outside the group the specification the configured rules share with members", async () => {
        const { authorization, policy, groupReference } = await givenGroupWithOneDocument();

        expect(await rulesAdmit(
            authorization, strangerIdentity, [groupReference], documentsOfGroup)).toBe(false);

        expect(await policy.distributes(
            strangerIdentity, documentsOfGroup, [groupReference])).toBe(false);
    });

    it("refuses a caller with no identity the specification the configured rules share with members", async () => {
        const { authorization, policy, groupReference } = await givenGroupWithOneDocument();

        expect(await rulesAdmit(
            authorization, null, [groupReference], documentsOfGroup)).toBe(false);

        expect(await policy.distributes(
            null, documentsOfGroup, [groupReference])).toBe(false);
    });

    const readers: [string, UserIdentity | null][] = [
        ["a member", memberIdentity],
        ["a reader outside the group", strangerIdentity],
        ["a caller with no identity", null]
    ];

    readers.forEach(([reader, identity]) => {
        it(`refuses ${reader} where no distribution rules are configured`, async () => {
            // With no rules, `POST /read` checks no read against them and
            // serves every reader
            // (`src/authorization/authorization-keystore.ts`). This policy
            // reads no rules at all, so it refuses here too rather than
            // inheriting that answer.
            const { authorization, policy, groupReference } =
                await givenGroupWithOneDocument(null);

            expect(await rulesAdmit(
                authorization, identity, [groupReference], documentsOfGroup)).toBe(true);

            expect(await policy.distributes(
                identity, documentsOfGroup, [groupReference])).toBe(false);
        });
    });
});
