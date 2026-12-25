import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";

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
    RuleSet,
    Specification,
    SpecificationParser,
    User,
    UserIdentity,
    buildModel,
    dehydrateFact
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { ConfiguredContentPolicy } from "../../src/content/content-policy";
import { ContentPolicy, ContentService, Proof, ReadCode } from "../../src/content/content-service";
import { DeclaredContentPolicy } from "../../src/content/declared-content-policy";
import { MemoryContentIndex } from "../../src/content/memory-content-index";
import { FileSystemObjectStore, contentHash } from "../../src/content/object-store";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// `ConfiguredContentPolicy` answers who may read an object, from the
// distribution rules the server is configured with. The rule it asks is
// jinaga-spec's (`Policy.admits`, jinaga-spec#88): a rule returns a key to a
// reader when some descendant of the read's specification has the canonical
// form of some descendant of the rule's share specification, the rule names
// the reader under the correspondence that fixes, and the rule's own
// descendant has a solution binding an unknown to the key.
//
// What that replaced is the question whether the rules cover the proof's
// *feeds*. These tests are built around the two reads that show why: each
// writes a proof whose feeds a rule covers and whose shape it does not share,
// and each is refused. A policy that asked about feeds would serve both.
//
// The reads go through `ContentService` rather than through the policy alone,
// because the criteria are about the answer a reader gets, and the order the
// service decides in is part of it: a refusal is given before the index is
// read, so it is the same answer whether or not the object was uploaded
// (RR-5, SEC-5).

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

/** A document withdrawn from the group, which the rules below do not share. */
class Ban {
    static Type = "Content.Ban" as const;
    type = Ban.Type;

    constructor(
        public readonly doc: Document
    ) { }
}

class Comment {
    static Type = "Content.Comment" as const;
    type = Comment.Type;

    constructor(
        public readonly doc: Document,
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
    .type(Ban, f => f
        .predecessor("doc", Document))
    .type(Comment, f => f
        .predecessor("doc", Document))
);

const documentsInGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Document)
        .join(document => document.group, group));

/** A group's documents, less the ones withdrawn from it. */
const unbannedDocumentsInGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Document)
        .join(document => document.group, group)
        .notExists(document => facts.ofType(Ban)
            .join(ban => ban.doc, document)));

/** A group's documents that someone has commented on. */
const commentedDocumentsInGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Document)
        .join(document => document.group, group)
        .exists(document => facts.ofType(Comment)
            .join(comment => comment.doc, document)));

const membersOfGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Member)
        .join(member => member.group, group)
        .selectMany(member => facts.ofType(User)
            .join(user => user, member.user)));

/** One rule: a group's documents, shared with the group's members. */
const documentsSharedWithGroupMembers = new DistributionRules([])
    .share(documentsInGroup)
    .with(membersOfGroup);

/** One rule: a group's documents that are not banned, shared with its members. */
const unbannedDocumentsSharedWithGroupMembers = new DistributionRules([])
    .share(unbannedDocumentsInGroup)
    .with(membersOfGroup);

/** One rule: a group's commented documents, shared with its members. */
const commentedDocumentsSharedWithGroupMembers = new DistributionRules([])
    .share(commentedDocumentsInGroup)
    .with(membersOfGroup);

const MaxBytes = 64;

const contentDeclarations = RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes ${MaxBytes}
        mediaType "text/plain"
    }
    Content.Comment {
        hash contentHash
        maxBytes ${MaxBytes}
        mediaType "text/plain"
    }
}
`).contentDeclarations;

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

/** The specification the rule shares with group members. */
const documentsOfGroup = parse(`
    (g: Content.Group) {
        d: Content.Document [
            d->group: Content.Group = g
        ]
    } => d
`);

/**
 * A group's banned documents, written as the rule's own specification with the
 * `Ban` turned from a negative condition into a match of its own.
 *
 * Its feeds are the feeds of the rule that shares a group's unbanned
 * documents: cutting a specification into feeds flattens a condition into a
 * match, so these two are one set of feeds and two different specifications
 * (jinaga-spec#88). The canonical form keeps them apart.
 */
const bannedDocumentsOfGroup = parse(`
    (g: Content.Group) {
        d: Content.Document [
            d->group: Content.Group = g
        ]
        b: Content.Ban [
            b->doc: Content.Document = d
        ]
    } => d
`);

/**
 * The comments on a group's documents.
 *
 * Its feeds are the feeds of the rule that shares a group's commented
 * documents, for the same reason. What the rule shares is the documents; what
 * this asks for is the comments.
 */
const commentsOfGroup = parse(`
    (g: Content.Group) {
        d: Content.Document [
            d->group: Content.Group = g
        ]
        c: Content.Comment [
            c->doc: Content.Document = d
        ]
    } => c
`);

const memberIdentity: UserIdentity = { provider: "test", id: "member" };
const strangerIdentity: UserIdentity = { provider: "test", id: "stranger" };
// A caller the authentication layer accepts and the keystore has never seen,
// because nothing has called `GET /login` for them yet (#357).
const newcomerIdentity: UserIdentity = { provider: "test", id: "newcomer" };

const planBytes = "the plan";
const commentBytes = "a note";

async function givenGroupWithDocuments(
    distributionRules: DistributionRules | null = documentsSharedWithGroupMembers
) {
    const store = new MemoryStore();
    const keystore = new MemoryKeystore();
    const directory = await mkdtemp(join(tmpdir(), "content-policy-"));

    // Both identities hold a user fact, as an authenticated caller does.
    const memberFact = await keystore.getOrCreateUserFact(memberIdentity);
    const strangerFact = await keystore.getOrCreateUserFact(strangerIdentity);
    const memberUser = new User(memberFact.fields.publicKey);
    const strangerUser = new User(strangerFact.fields.publicKey);

    const group = new Group(memberUser, "editors");
    const membership = new Member(group, memberUser);
    const document = new Document(group, contentHash(bytesOf(planBytes)));
    const banned = new Document(group, contentHash(bytesOf("withdrawn")));
    const ban = new Ban(banned);
    const comment = new Comment(document, contentHash(bytesOf(commentBytes)));

    await save(store, [
        ...dehydrateFact(memberUser),
        ...dehydrateFact(strangerUser),
        ...dehydrateFact(group),
        ...dehydrateFact(membership),
        ...dehydrateFact(document),
        ...dehydrateFact(banned),
        ...dehydrateFact(ban),
        ...dehydrateFact(comment)
    ]);

    const factManager = new FactManager(
        new PassThroughFork(store),
        new ObservableSource(store),
        store,
        new NetworkNoOp(),
        []);
    const authorization = new AuthorizationKeystore(
        factManager, store, keystore, null, distributionRules);
    const declared = new DeclaredContentPolicy(contentDeclarations);
    const configured = new ConfiguredContentPolicy(
        authorization, store, keystore, distributionRules);
    // The production policy, not a double: the declarations answer what a
    // fact says about its object, and the configured rules answer who may
    // read one.
    const policy: ContentPolicy = {
        contentHash: fact => declared.contentHash(fact),
        maxBytes: fact => declared.maxBytes(fact),
        mediaType: fact => declared.mediaType(fact),
        mayCreate: (user, fact) => configured.mayCreate(user, fact),
        matches: proof => configured.matches(proof),
        matchesNamed: proof => configured.matchesNamed(proof),
        admits: (user, key, proof) => configured.admits(user, key, proof)
    };
    const service = new ContentService(
        store,
        new FileSystemObjectStore(directory),
        new MemoryContentIndex(),
        policy);

    return {
        authorization,
        policy: configured,
        service,
        keystore,
        directory,
        groupReference: referenceOf(group, Group.Type),
        documentReference: referenceOf(document, Document.Type),
        bannedReference: referenceOf(banned, Document.Type),
        commentReference: referenceOf(comment, Comment.Type)
    };
}

function bytesOf(text: string): Buffer {
    return Buffer.from(text, "utf8");
}

/** Save each distinct record once, as a store that already holds one would. */
async function save(store: MemoryStore, records: FactRecord[]): Promise<void> {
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
}

function referenceOf(
    fact: Group | Member | Document | Ban | Comment,
    type: string
): FactReference {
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

/** The code `ContentService.read` answers, with the bytes it served. */
async function read(
    service: ContentService,
    identity: UserIdentity | null,
    key: FactReference,
    specification: Specification,
    givens: FactReference[]
): Promise<{ code: ReadCode; bytes: string | undefined }> {
    const proof: Proof = { specification, givens };
    const response = await service.read(identity, key, proof);
    return {
        code: response.code,
        bytes: response.code === "ok" ? await text(response.content) : undefined
    };
}

async function text(content: Readable): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of content) {
        chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
}

describe("ConfiguredContentPolicy.mayCreate", () => {
    it("asks the authorization it was given, about the user and the fact it was asked about", async () => {
        // Whether the rules admit a writer is #274's decision, and
        // `test/authorization/mayCreateSpec.ts` is where it is checked. What
        // this policy adds is the forwarding, so that is what this asserts:
        // the answer is the authorization's, and the question reaches it
        // unaltered.
        const asked: { user: UserIdentity; fact: FactReference }[] = [];
        const policy = new ConfiguredContentPolicy(
            {
                mayCreate(user: UserIdentity, fact: FactReference) {
                    asked.push({ user, fact });
                    return Promise.resolve(false);
                }
            },
            new MemoryStore(),
            new MemoryKeystore(),
            null);
        const fact: FactReference = { type: Document.Type, hash: "a document" };

        expect(await policy.mayCreate(strangerIdentity, fact)).toBe(false);
        expect(asked).toEqual([{ user: strangerIdentity, fact }]);
    });
});

describe("the content read rule over the configured rules", () => {
    let directories: string[] = [];

    async function given(rules: DistributionRules | null) {
        const fixture = await givenGroupWithDocuments(rules);
        directories.push(fixture.directory);
        return fixture;
    }

    afterEach(async () => {
        for (const directory of directories) {
            await rm(directory, { recursive: true, force: true });
        }
        directories = [];
    });

    it("serves a member the object of a document the rule's own specification yields", async () => {
        const { service, groupReference, documentReference } =
            await given(documentsSharedWithGroupMembers);

        expect(await service.write(
            memberIdentity, documentReference, Readable.from([bytesOf(planBytes)])))
            .toEqual({ code: "stored" });

        expect(await read(
            service, memberIdentity, documentReference, documentsOfGroup, [groupReference]))
            .toEqual({ code: "ok", bytes: planBytes });
    });

    it("refuses a reader the rule does not name the object it otherwise shares", async () => {
        // The shape is the one the rule shares; the reader is not one its user
        // query yields. So some rule matches the proof, and none returns the
        // key to this reader.
        const { service, groupReference, documentReference } =
            await given(documentsSharedWithGroupMembers);

        await service.write(
            memberIdentity, documentReference, Readable.from([bytesOf(planBytes)]));

        expect(await read(
            service, strangerIdentity, documentReference, documentsOfGroup, [groupReference]))
            .toEqual({ code: "forbidden", bytes: undefined });
    });

    it("challenges a reader with no identity where a rule with a user query matches", async () => {
        // A token is the one thing the reader lacks: the rule that matches
        // names its readers through a user query, so one could name them.
        const { service, groupReference, documentReference } =
            await given(documentsSharedWithGroupMembers);

        await service.write(
            memberIdentity, documentReference, Readable.from([bytesOf(planBytes)]));

        expect(await read(
            service, null, documentReference, documentsOfGroup, [groupReference]))
            .toEqual({ code: "unauthenticated", bytes: undefined });
    });

    // `admits` is the lookup the content read route will use once it exists
    // (#283), so the fix for #357 is tested on the policy rather than on that
    // route. A reader who never called `GET /login` has no keystore row, and
    // the lookup used to throw `Public key not found` rather than answer.
    describe("a reader who never logged in", () => {
        /**
         * Whether the rules admit the newcomer, from a fixture in which the
         * newcomer's key pair either has or has not been issued already.
         *
         * Two fixtures, so the only difference between the legs is the row
         * that `GET /login` would have created. A leg that throws fails the
         * comparison rather than passing it.
         */
        async function admitsTheNewcomer(loggedIn: boolean): Promise<boolean> {
            const { policy, keystore, groupReference, documentReference } =
                await given(documentsSharedWithGroupMembers);
            if (loggedIn) {
                await keystore.getOrCreateUserFact(newcomerIdentity);
            }
            return await policy.admits(newcomerIdentity, documentReference, {
                specification: documentsOfGroup,
                givens: [groupReference]
            });
        }

        it("is answered as it is after logging in, rather than throwing", async () => {
            expect(await admitsTheNewcomer(false)).toBe(await admitsTheNewcomer(true));
        });

        it("is refused, as a reader the rule's user query does not yield", async () => {
            // The answer the two legs agree on is the rule's own: the
            // newcomer's fact is named by no membership, so the rule that
            // shares these documents does not return the key to them. Pinning
            // it keeps the agreement above from being satisfied by two legs
            // that both answer wrongly.
            expect(await admitsTheNewcomer(false)).toBe(false);
        });
    });

    describe("a condition the proof turns into a match", () => {
        // The rule shares a group's documents that carry no `Ban`. The proof
        // asks for the banned ones, by writing the `Ban` as a match. Its feeds
        // are the rule's feeds, and its shape is not the rule's shape.

        it("is refused before the object is uploaded", async () => {
            const { authorization, service, groupReference, bannedReference } =
                await given(unbannedDocumentsSharedWithGroupMembers);

            // The premise: `POST /read` serves this proof to this member,
            // because the rules cover its feeds. Change the fixture's rule and
            // this goes red, which is what says the refusal below is the read
            // rule's answer rather than a rule that shares nothing.
            expect(await rulesAdmit(
                authorization, memberIdentity, [groupReference], bannedDocumentsOfGroup))
                .toBe(true);

            expect(await read(
                service, memberIdentity, bannedReference, bannedDocumentsOfGroup, [groupReference]))
                .toEqual({ code: "forbidden", bytes: undefined });
        });

        it("is refused after the object is uploaded, with the same answer", async () => {
            // The refusal comes before the index is read, so a reader the
            // rules do not admit cannot tell a stored object from a missing
            // one (RR-5, SEC-5).
            const { service, groupReference, bannedReference } =
                await given(unbannedDocumentsSharedWithGroupMembers);

            expect(await service.write(
                memberIdentity, bannedReference, Readable.from([bytesOf("withdrawn")])))
                .toEqual({ code: "stored" });

            expect(await read(
                service, memberIdentity, bannedReference, bannedDocumentsOfGroup, [groupReference]))
                .toEqual({ code: "forbidden", bytes: undefined });
        });
    });

    it("refuses a comment read through a rule that shares the documents it hangs from", async () => {
        // The rule shares a group's documents that have a comment. The proof
        // walks the same facts and asks for the comments. Its feeds are the
        // rule's feeds; what the rule returns is the document, and a comment
        // is no solution of it.
        const { authorization, service, groupReference, commentReference } =
            await given(commentedDocumentsSharedWithGroupMembers);

        expect(await rulesAdmit(
            authorization, memberIdentity, [groupReference], commentsOfGroup))
            .toBe(true);

        expect(await service.write(
            memberIdentity, commentReference, Readable.from([bytesOf(commentBytes)])))
            .toEqual({ code: "stored" });

        expect(await read(
            service, memberIdentity, commentReference, commentsOfGroup, [groupReference]))
            .toEqual({ code: "forbidden", bytes: undefined });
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
            // (`src/authorization/authorization-keystore.ts`). The content
            // read rule reads the configured rules, and an empty set matches
            // no proof, so it refuses here rather than inheriting that answer.
            // No rule with a user query matches either, so the refusal is
            // `forbidden` and not a challenge.
            const { authorization, service, groupReference, documentReference } =
                await given(null);

            expect(await rulesAdmit(
                authorization, identity, [groupReference], documentsOfGroup)).toBe(true);

            expect(await read(
                service, identity, documentReference, documentsOfGroup, [groupReference]))
                .toEqual({ code: "forbidden", bytes: undefined });
        });
    });
});
