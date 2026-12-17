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
import { projectsOutputs } from "../../src/authorization/read-projection";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// Issue #321. `POST /read` asked the distribution rules about the feeds a
// specification builds, and a projection can name a fact that no feed
// delivers: the given itself, a label the matches equate with a given
// (`x = d`), or one reached by walking to a predecessor (`g = d->group`). A
// specification that builds no feed at all was admitted outright, because
// `canDistributeToAll` fails only when some feed fails. So an authenticated
// caller who knew a fact's hash read that fact and its predecessors, and no
// rule was asked.
//
// The check that closes this is stated and proved in jinaga-spec
// (`Replicator.readFacts` in `JinagaSpec/FactRead.lean`, theorem
// `readFacts_authorized`): a read is admitted only when the specification
// builds at least one feed, every feed is covered for the reader, and every
// label the projection names, at every depth, is not an input or is reached by
// a path condition of a projected label that is not one.
//
// Each case below names the jinaga-spec vector it comes from, under
// `vectors/fact-read/`, where one exists. The vectors themselves are not
// vendored here; #334 does that.

class Group {
    static Type = "Read.Group" as const;
    type = Group.Type;

    constructor(
        public readonly creator: User,
        public readonly name: string
    ) { }
}

class Member {
    static Type = "Read.Member" as const;
    type = Member.Type;

    constructor(
        public readonly group: Group,
        public readonly user: User
    ) { }
}

class Document {
    static Type = "Read.Document" as const;
    type = Document.Type;

    constructor(
        public readonly group: Group,
        public readonly title: string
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

/** `(g: Group) { d: Document [d->group: Group = g] } => d`. */
const documentsInGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Document)
        .join(document => document.group, group));

/** `(d: Document) { m: Member [m->group: Group = d->group: Group] } => m`. */
const membersBesideDocument = model.given(Document).match((document, facts) =>
    facts.ofType(Member)
        .join(member => member.group, document.group));

/** The users a group's `Member` facts name, given the group. */
const usersOfGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Member)
        .join(member => member.group, group)
        .selectMany(member => facts.ofType(User)
            .join(user => user, member.user)));

/** The same users, given a document in the group. */
const usersBesideDocument = model.given(Document).match((document, facts) =>
    facts.ofType(Member)
        .join(member => member.group, document.group)
        .selectMany(member => facts.ofType(User)
            .join(user => user, member.user)));

/** The one rule of the issue's **Demonstrated** table. */
const documentsSharedWithMembers = new DistributionRules([])
    .share(documentsInGroup)
    .with(usersOfGroup);

/** That rule and the second one the table's last row adds. */
const documentsAndMembersSharedWithMembers = new DistributionRules([])
    .share(documentsInGroup)
    .with(usersOfGroup)
    .share(membersBesideDocument)
    .with(usersBesideDocument);

/**
 * A specification as it reaches the read endpoint: specification text, parsed.
 *
 * The router parses a read's specification from the request body with this
 * same parser (`src/http/router.ts`), so one written here is one a reader
 * could actually send.
 */
function parse(text: string): Specification {
    const parser = new SpecificationParser(text);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

// Row 1 of the issue's table, vector `the-document`: the given itself, with no
// matches at all.
const theDocument = parse(`
    (d: Read.Document) { } => d
`);

// Row 2, vector `alias-without-feeds`: an unknown the matches equate with the
// given.
const aliasOfTheDocument = parse(`
    (d: Read.Document) {
        x: Read.Document [
            x = d
        ]
    } => x
`);

// Row 3, vector `predecessor-without-feeds`: a label reached by walking from
// the given to a predecessor.
const groupOfTheDocument = parse(`
    (d: Read.Document) {
        g: Read.Group [
            g = d->group: Read.Group
        ]
    } => g
`);

// Row 4: one feed, for `m`, beside a projected alias of the given. The feed
// is covered once the second rule is configured, and the alias rides along.
const documentBesideItsMembers = parse(`
    (d: Read.Document) {
        x: Read.Document [
            x = d
        ]
        m: Read.Member [
            m->group: Read.Group = x->group: Read.Group
        ]
    } => {
        doc = x
        mem = m
    }
`);

// Vector `alias-of-a-given`: the same alias, projected from a child
// specification rather than beside the member.
const aliasInAChild = parse(`
    (d: Read.Document) {
        x: Read.Document [
            x = d
        ]
    } => {
        members = {
            m: Read.Member [
                m->group: Read.Group = x->group: Read.Group
            ]
        } => {
            doc = x
            mem = m
        }
    }
`);

// The specification the one rule shares, vector `document-and-its-group`.
const documentsOfGroup = parse(`
    (g: Read.Group) {
        d: Read.Document [
            d->group: Read.Group = g
        ]
    } => d
`);

// The given alone, projected from a specification that does build a feed.
const groupAlone = parse(`
    (g: Read.Group) {
        d: Read.Document [
            d->group: Read.Group = g
        ]
    } => g
`);

// The given beside the document that reaches it, vector
// `document-and-its-group`.
const documentAndItsGroup = parse(`
    (g: Read.Group) {
        d: Read.Document [
            d->group: Read.Group = g
        ]
    } => {
        document = d
        group = g
    }
`);

// A predecessor reached by walking, vector `document-and-its-parent`.
const documentAndItsParent = parse(`
    (g: Read.Group) {
        d: Read.Document [
            d->group: Read.Group = g
        ]
        p: Read.Group [
            p = d->group: Read.Group
        ]
    } => {
        doc = d
        parent = p
    }
`);

// A hash and a field read from the given, vector `fields-and-hashes-admitted`.
const fieldsAndHashes = parse(`
    (g: Read.Group) {
        d: Read.Document [
            d->group: Read.Group = g
        ]
    } => {
        doc = d
        grp = #g
        id = #d
        title = d.title
    }
`);

const memberIdentity: UserIdentity = { provider: "test", id: "member" };
const strangerIdentity: UserIdentity = { provider: "test", id: "stranger" };

/**
 * One group, one member of it, and one document in it.
 *
 * The stranger holds a user fact, as an authenticated caller does, and no rule
 * names them.
 */
async function givenGroupWithOneDocument(
    distributionRules: DistributionRules | null = documentsSharedWithMembers
) {
    const store = new MemoryStore();
    const keystore = new MemoryKeystore();

    const memberFact = await keystore.getOrCreateUserFact(memberIdentity);
    const strangerFact = await keystore.getOrCreateUserFact(strangerIdentity);
    const memberUser = new User(memberFact.fields.publicKey);
    const strangerUser = new User(strangerFact.fields.publicKey);

    const group = new Group(memberUser, "editors");
    const membership = new Member(group, memberUser);
    const document = new Document(group, "the title");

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

/**
 * Whether `POST /read` serves this specification to this reader, and what it
 * returns when it does.
 *
 * A refusal is `Forbidden`, which the router maps to a status. Any other
 * error is a defect in the fixture and is rethrown rather than read as a
 * refusal.
 */
async function read(
    authorization: AuthorizationKeystore,
    identity: UserIdentity | null,
    start: FactReference[],
    specification: Specification
): Promise<{ admitted: boolean; results?: any[] }> {
    try {
        const results = await authorization.read(identity, start, specification);
        return { admitted: true, results };
    }
    catch (error) {
        if (error instanceof Forbidden) {
            return { admitted: false };
        }
        throw error;
    }
}

const readers: [string, UserIdentity][] = [
    ["a member of the group", memberIdentity],
    ["a stranger", strangerIdentity]
];

describe("POST /read, a projection that names a fact no feed delivers", () => {
    const feedless: [string, Specification][] = [
        ["the given itself, with no matches", theDocument],
        ["an alias of the given", aliasOfTheDocument],
        ["a predecessor of the given", groupOfTheDocument]
    ];

    feedless.forEach(([shape, specification]) => {
        readers.forEach(([reader, identity]) => {
            it(`refuses ${shape} to ${reader}`, async () => {
                const { authorization, documentReference } = await givenGroupWithOneDocument();

                const outcome = await read(
                    authorization, identity, [documentReference], specification);

                expect(outcome.admitted).toBe(false);
            });
        });
    });

    it("refuses an alias of the given projected beside a member, where a rule covers the member feed", async () => {
        const { authorization, documentReference } = await givenGroupWithOneDocument(
            documentsAndMembersSharedWithMembers);

        // The premise: the second rule covers this specification's one feed
        // for the member, so the refusal below is the projection check and not
        // a feed the rules do not share. The stranger is refused by the rules
        // either way.
        expect((await read(
            authorization, memberIdentity, [documentReference], membersBesideDocument.specification)).admitted)
            .toBe(true);

        const outcome = await read(
            authorization, memberIdentity, [documentReference], documentBesideItsMembers);

        expect(outcome.admitted).toBe(false);
    });

    it("refuses an alias of the given projected from a child specification", async () => {
        const { authorization, documentReference } = await givenGroupWithOneDocument(
            documentsAndMembersSharedWithMembers);

        const outcome = await read(
            authorization, memberIdentity, [documentReference], aliasInAChild);

        expect(outcome.admitted).toBe(false);
    });

    readers.forEach(([reader, identity]) => {
        it(`refuses a specification that projects only its given to ${reader}`, async () => {
            const { authorization, groupReference } = await givenGroupWithOneDocument();

            const outcome = await read(
                authorization, identity, [groupReference], groupAlone);

            expect(outcome.admitted).toBe(false);
        });
    });
});

describe("POST /read, a projection the rules deliver", () => {
    const admitted: [string, Specification][] = [
        ["the documents of a group", documentsOfGroup],
        ["a document beside the group its own path condition reaches", documentAndItsGroup],
        ["a document beside hashes and a field", fieldsAndHashes]
    ];

    admitted.forEach(([shape, specification]) => {
        it(`serves ${shape} to a member of the group`, async () => {
            const { authorization, groupReference } = await givenGroupWithOneDocument();

            const outcome = await read(
                authorization, memberIdentity, [groupReference], specification);

            expect(outcome.admitted).toBe(true);
            expect(outcome.results).toHaveLength(1);
        });

        it(`refuses ${shape} to a stranger`, async () => {
            const { authorization, groupReference } = await givenGroupWithOneDocument();

            const outcome = await read(
                authorization, strangerIdentity, [groupReference], specification);

            expect(outcome.admitted).toBe(false);
        });
    });

    // Issue #321's criterion 4 lists this shape among those "admitted for the
    // member and refused for the stranger, as on main". It is refused for the
    // member on main, and the refusal is not this check's: `buildFeeds` puts
    // `p`'s match inside the one feed it builds, so that feed's skeleton
    // carries a fact the rule's feed does not and jinaga 6.18.0's engine
    // answers `spec-more-restrictive-than-rule`. What the criterion is for is
    // that this check refuses nothing the rules admit, so that is what is
    // asserted here: the check admits the specification, and the verdict is
    // left entirely to the rules.
    it("admits a document beside a predecessor reached by walking, leaving the verdict to the rules", async () => {
        expect(projectsOutputs(documentAndItsParent)).toBe(true);

        const { authorization, groupReference } = await givenGroupWithOneDocument();

        expect((await read(
            authorization, memberIdentity, [groupReference], documentAndItsParent)).admitted)
            .toBe(false);
    });
});

describe("POST /read, where no distribution rules are configured", () => {
    const everyShape: [string, "document" | "group", Specification][] = [
        ["the given itself, with no matches", "document", theDocument],
        ["an alias of the given", "document", aliasOfTheDocument],
        ["a predecessor of the given", "document", groupOfTheDocument],
        ["an alias of the given beside a member", "document", documentBesideItsMembers],
        ["a specification that projects only its given", "group", groupAlone]
    ];

    everyShape.forEach(([shape, from, specification]) => {
        readers.forEach(([reader, identity]) => {
            it(`serves ${shape} to ${reader}`, async () => {
                const { authorization, groupReference, documentReference } =
                    await givenGroupWithOneDocument(null);

                const start = from === "document" ? documentReference : groupReference;
                const outcome = await read(authorization, identity, [start], specification);

                expect(outcome.admitted).toBe(true);
            });
        });
    });
});
