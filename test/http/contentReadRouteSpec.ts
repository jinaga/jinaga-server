import express from "express";
import { mkdtemp, rm } from "fs/promises";
import { Server } from "http";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";
import { Pool } from "pg";
import { Readable } from "stream";

import {
    AuthorizationRules,
    DistributionRules,
    FactEnvelope,
    FactManager,
    FactRecord,
    FactReference,
    FeedCache,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    RuleSet,
    User,
    UserIdentity,
    buildModel,
    dehydrateFact
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { ConfiguredContentPolicy } from "../../src/content/content-policy";
import { ContentPolicy, ContentService } from "../../src/content/content-service";
import { DeclaredContentPolicy } from "../../src/content/declared-content-policy";
import { MemoryContentIndex } from "../../src/content/memory-content-index";
import { FileSystemObjectStore, contentHash } from "../../src/content/object-store";
import { exceptContentRoutes, HttpRouter, RequestUser } from "../../src/http/router";
import { JinagaServer } from "../../src/jinaga-server";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// `POST /content/:factType/:factHash/read` (#283) translates a request into
// `ContentService.read` and that call's answer into a status, a set of headers
// and the object's bytes. The order in which a read reaches its answer belongs
// to the service (#279) and is pinned by jinaga-spec's vectors; what is tested
// here is that each code reaches its status over real HTTP, that a proof in
// `POST /feeds`' text format is what admits a reader, that a refused reader is
// told the same thing whether or not the object is there, and that the headers
// RR-8 and RR-9 ask for are the ones sent.

class Group {
    static Type = "Content.Group" as const;
    type = Group.Type;
    constructor(
        public readonly owner: User,
        public readonly identifier: string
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
        public readonly contentHash: string,
        public readonly mediaType: string
    ) { }
}

/**
 * A content-bearing type whose declaration names no media type field, so its
 * objects have no declared media type at all. It is what distinguishes the
 * `Content-Type` a declaration gives from the fallback for one it does not.
 */
class Attachment {
    static Type = "Content.Attachment" as const;
    type = Attachment.Type;
    constructor(
        public readonly group: Group,
        public readonly contentHash: string
    ) { }
}

const model = buildModel(b => b
    .type(User)
    .type(Group, g => g.predecessor("owner", User))
    .type(Member, m => m
        .predecessor("group", Group)
        .predecessor("user", User))
    .type(Document, d => d.predecessor("group", Group))
    .type(Attachment, a => a.predecessor("group", Group))
);

const MaxBytes = 1024;

// The declarations arrive as the `content` section of a policy file, which is
// how a replicator is configured, so the grammar jinaga parses is what these
// tests run against rather than a hand-built declaration object. `maxBytes`
// bounds a write and plays no part in a read.
const contentDeclarations = RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes ${MaxBytes}
        mediaType field mediaType in "text/plain", "text/markdown"
    }
    Content.Attachment {
        hash contentHash
        maxBytes ${MaxBytes}
    }
}
`).contentDeclarations;

const documentsInGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Document)
        .join(document => document.group, group));

const attachmentsInGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Attachment)
        .join(attachment => attachment.group, group));

const membersOfGroup = model.given(Group).match((group, facts) =>
    facts.ofType(Member)
        .join(member => member.group, group)
        .selectMany(member => facts.ofType(User)
            .join(user => user, member.user)));

/**
 * A group's content, shared with the group's members.
 *
 * RR-3 and RR-4 ask the configured distribution rules whether one of them
 * returns this fact to this reader through the proof they presented (#323), so
 * a read is refused by the absence of a rule that shares the shape they wrote
 * with them. With no rules configured at all every read is refused, so the
 * rules below are what makes a member a member and a non-member a non-member
 * here.
 */
const distribution = (d: DistributionRules) => d
    .share(documentsInGroup).with(membersOfGroup)
    .share(attachmentsInGroup).with(membersOfGroup);

// A member of a group may create its content. That is the rule RW-4 asks
// about, and it is what lets the uploads in these tests' setup stand.
const authorization = (a: AuthorizationRules) => a
    .any(User.Type)
    .any(Group.Type)
    .type(Member, member => member.group.owner)
    .type(Document, (document, facts) => facts.ofType(Member)
        .join(member => member.group, document.group)
        .selectMany(member => facts.ofType(User)
            .join(user => user, member.user)))
    .type(Attachment, (attachment, facts) => facts.ofType(Member)
        .join(member => member.group, attachment.group)
        .selectMany(member => facts.ofType(User)
            .join(user => user, member.user)));

const ownerIdentity = { provider: "mock", id: "owner" };
const memberIdentity = { provider: "mock", id: "member" };
const strangerIdentity = { provider: "mock", id: "stranger" };

function requestUserOf(identity: { provider: string, id: string }): RequestUser {
    return { provider: identity.provider, id: identity.id, profile: {} as any };
}

function referenceOf(records: FactRecord[], type: string): FactReference {
    const record = records.find(r => r.type === type)!;
    return { type: record.type, hash: record.hash };
}

/**
 * A document of `group` whose own fact hash holds `character`, together with
 * the bytes it names.
 *
 * Both hashes here are base64, so either may hold a `/` or a `+`. The one in
 * the path is the fact's, so it is the fact's that has to be found rather than
 * written down: which content produces a fact hash holding a slash follows
 * from the digest and from how the fact is dehydrated, and a literal would
 * stop being such a hash the moment either changed.
 */
function documentWhoseFactHashHolds(group: Group, character: string): { bytes: Buffer, records: FactRecord[] } {
    for (let i = 0; i < 20000; i++) {
        const bytes = Buffer.from(`content-${i}`, "utf8");
        const records = dehydrateFact(new Document(group, contentHash(bytes), "text/plain"));
        if (referenceOf(records, Document.Type).hash.includes(character)) {
            return { bytes, records };
        }
    }
    throw new Error(`No document among the first 20000 candidates has a fact hash holding '${character}'.`);
}

/**
 * A proof, as a reader sends it: a declaration of the facts the specification
 * starts from, then the specification. This is `POST /feeds`' own text format,
 * which is the whole point of Article 4 here — a reader has one way to say
 * which results they are entitled to, not two.
 */
function proof(declarations: { name: string, reference: FactReference }[], specification: string): string {
    const lets = declarations
        .map(d => `    let ${d.name}: ${d.reference.type} = #${d.reference.hash}`)
        .join("\n");
    return `${lets}\n\n${specification}`;
}

/** The specification the distribution rule for documents covers. */
const DOCUMENTS_OF_GROUP = `
    (g: Content.Group) {
        d: Content.Document [
            d->group: Content.Group = g
        ]
    } => d
`;

/** The same, over attachments. */
const ATTACHMENTS_OF_GROUP = `
    (g: Content.Group) {
        a: Content.Attachment [
            a->group: Content.Group = g
        ]
    } => a
`;

/**
 * A disconnected proof: two givens, each with its own chain, and nothing
 * joining the two. RR-1 refuses it with 400, through the parser jinaga has
 * refused one with since 6.17.0 (#272, and jinaga/jinaga-spec#76).
 *
 * The issue writes this case as `(g: Group) { d: Document [d->group: Group =
 * g], e: Other } => d`, which no reader can send: the parser refuses a match
 * with no conditions before it ever reaches the connectedness check, so `e:
 * Other` has no spelling. The shape below is one a reader can send and is
 * disconnected for the same reason — a label that no path reaches from the
 * rest of the proof.
 */
const DISCONNECTED_PROOF = `
    (g: Content.Group, h: Content.Group) {
        d: Content.Document [
            d->group: Content.Group = g
        ]
        m: Content.Member [
            m->group: Content.Group = h
        ]
    } => d
`;

/**
 * The same two chains, joined by one path condition. The control: it shares
 * the givens, the types, the projection and the declaration with the proof
 * above, so a 400 there and an answer about the object here can only be the
 * connectedness of the matches.
 */
const CONNECTED_TWO_GIVEN_PROOF = `
    (g: Content.Group, h: Content.Group) {
        d: Content.Document [
            d->group: Content.Group = g
        ]
        m: Content.Member [
            m->group: Content.Group = h
            m->group: Content.Group = d->group: Content.Group
        ]
    } => d
`;

// Where these tests mount the handler, named once, so the exclusion pattern
// and the request URLs are derived from one value rather than agreeing by
// hand.
const jinagaPath = "/jinaga";

describe("POST /content/:factType/:factHash/read", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;
    let currentUser: RequestUser | null;
    let group: FactReference;
    let plainBytes: Buffer;
    let plainDocument: FactReference;
    let attachmentBytes: Buffer;
    let attachment: FactReference;
    let neverUploaded: FactReference;
    let slashHashBytes: Buffer;
    let slashHashDocument: FactReference;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-read-"));
        const storage = new MemoryStore();
        const keystore = new MemoryKeystore();
        const ownerFact = await keystore.getOrCreateUserFact(ownerIdentity);
        const memberFact = await keystore.getOrCreateUserFact(memberIdentity);
        // The stranger holds an identity and a key of their own, as a real
        // caller the rules refuse would. Only group membership is withheld.
        await keystore.getOrCreateUserFact(strangerIdentity);
        const owner = new User(ownerFact.fields.publicKey);
        const memberUser = new User(memberFact.fields.publicKey);

        const groupFact = new Group(owner, "group-1");
        plainBytes = Buffer.from("the quick brown fox", "utf8");
        attachmentBytes = Buffer.from("%PDF-1.4 pretend", "utf8");
        const slashHashed = documentWhoseFactHashHolds(groupFact, "/");
        slashHashBytes = slashHashed.bytes;

        const graph: FactRecord[] = [
            ...dehydrateFact(new Member(groupFact, memberUser)),
            ...dehydrateFact(new Document(groupFact, contentHash(plainBytes), "text/plain")),
            ...dehydrateFact(new Attachment(groupFact, contentHash(attachmentBytes))),
            ...slashHashed.records,
            // Stored, content-bearing, and never uploaded, so a read of it
            // reaches RR-7 rather than RR-5.
            ...dehydrateFact(new Document(groupFact, contentHash(Buffer.from("absent", "utf8")), "text/plain"))
        ];
        await storage.save(graph.map(fact => ({ fact, signatures: [] } as FactEnvelope)));

        group = referenceOf(graph, Group.Type);
        plainDocument = contentFactNaming(Document.Type, contentHash(plainBytes));
        attachment = contentFactNaming(Attachment.Type, contentHash(attachmentBytes));
        neverUploaded = contentFactNaming(Document.Type, contentHash(Buffer.from("absent", "utf8")));
        slashHashDocument = referenceOf(slashHashed.records, Document.Type);

        function contentFactNaming(type: string, hash: string): FactReference {
            const record = graph.find(
                fact => fact.type === type && fact.fields.contentHash === hash)!;
            return { type: record.type, hash: record.hash };
        }

        const factManager = new FactManager(
            new PassThroughFork(storage),
            new ObservableSource(storage),
            storage,
            new NetworkNoOp(),
            []
        );
        const authorizationKeystore = new AuthorizationKeystore(
            factManager,
            storage,
            keystore,
            authorization(new AuthorizationRules(model)),
            distribution(new DistributionRules([])));
        const declared = new DeclaredContentPolicy(contentDeclarations);
        const configured = new ConfiguredContentPolicy(
            authorizationKeystore, storage, keystore,
            distribution(new DistributionRules([])));
        // The production policy, not a double: the declarations answer what a
        // fact says about its object, and the configured rules answer who may
        // read one, compared with a proof by canonical form (#323).
        const policy: ContentPolicy = {
            contentHash: fact => declared.contentHash(fact),
            maxBytes: fact => declared.maxBytes(fact),
            mediaType: fact => declared.mediaType(fact),
            mayCreate: (user, fact) => configured.mayCreate(user, fact),
            matches: proof => configured.matches(proof),
            matchesNamed: proof => configured.matchesNamed(proof),
            admits: (user, key, proof) => configured.admits(user, key, proof)
        };
        const contentService = new ContentService(
            storage, new FileSystemObjectStore(directory), new MemoryContentIndex(), policy);

        // The objects these tests read. Uploaded through the service rather
        // than over `PUT`, so a read's answer here never turns on the write
        // route (#282).
        await upload(contentService, memberIdentity, plainDocument, plainBytes);
        await upload(contentService, memberIdentity, attachment, attachmentBytes);
        await upload(contentService, memberIdentity, slashHashDocument, slashHashBytes);

        const router = new HttpRouter(
            factManager, authorizationKeystore, new FeedCache(), "*", {}, undefined, undefined, contentService);

        currentUser = requestUserOf(memberIdentity);
        const app = express();
        app.use((req, _res, next) => {
            if (currentUser) {
                (req as any).user = currentUser;
            }
            next();
        });
        // The host setup `README.md` documents, and the one `src/debug.ts` and
        // `replicator/index.ts` use: the parsers the other routes need,
        // mounted everywhere except where a content route reads the request
        // stream itself. `exceptContentRoutes` is the library's own, imported
        // rather than restated, so every case below runs against the
        // derivation a host actually gets. A suite that mounted
        // `express.text()` over the content routes would pass while a
        // replicator answered 400 to every read.
        app.use(exceptContentRoutes(jinagaPath), express.json());
        app.use(exceptContentRoutes(jinagaPath), express.text());
        app.use(jinagaPath, router.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server.once("listening", () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
        await rm(directory, { recursive: true, force: true });
    });

    async function upload(
        service: ContentService,
        identity: UserIdentity,
        key: FactReference,
        bytes: Buffer
    ): Promise<void> {
        const response = await service.write(identity, key, Readable.from([bytes]));
        if (response.code !== "stored") {
            throw new Error(
                `Setting up ${key.type} ${key.hash} answered '${response.code}' rather than 'stored'.`);
        }
    }

    function read(
        key: FactReference,
        body: string,
        headers: { [name: string]: string } = {}
    ): Promise<Response> {
        return fetch(
            `${baseUrl}${jinagaPath}/content/${encodeURIComponent(key.type)}/${encodeURIComponent(key.hash)}/read`,
            {
                method: "POST",
                headers: { "Content-Type": "text/plain", ...headers },
                body
            });
    }

    /** The proof of the group's documents, declaring the group as its given. */
    function documentsOfGroup(): string {
        return proof([{ name: "g", reference: group }], DOCUMENTS_OF_GROUP);
    }

    it("serves a member the object their proof yields", async () => {
        const response = await read(plainDocument, documentsOfGroup());

        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(plainBytes);
        // The object is immutable under its content hash, so the hash is the
        // entity tag. Derived from the fact, so a literal here would be a
        // second copy of what the digest decides.
        expect(response.headers.get("etag")).toBe(`"${contentHash(plainBytes)}"`);
        // RR-8. What a reader may have is decided per request, so no shared
        // cache may answer for this server and no store may keep the bytes.
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        // The media type the fact declares (MD-6), not a charset this server
        // invented for it.
        expect(response.headers.get("content-type")).toBe("text/plain");
        // RR-9.
        expect(response.headers.get("accept-ranges")).toBe("bytes");
        expect(response.headers.get("content-length")).toBe(`${plainBytes.length}`);
    });

    it("serves an object whose type declares no media type as an opaque stream", async () => {
        const response = await read(
            attachment, proof([{ name: "g", reference: group }], ATTACHMENTS_OF_GROUP));

        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(attachmentBytes);
        // The declaration of `Content.Attachment` names no media type field,
        // so the fact says nothing about what its bytes are and neither does
        // this answer.
        expect(response.headers.get("content-type")).toBe("application/octet-stream");
    });

    it("tells a member that a fact of theirs holds no object", async () => {
        const response = await read(neverUploaded, documentsOfGroup());

        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ code: "not_uploaded" });
    });

    it("refuses a non-member, and says the same whether the object is there or not", async () => {
        currentUser = requestUserOf(strangerIdentity);

        const uploaded = await read(plainDocument, documentsOfGroup());
        const missing = await read(neverUploaded, documentsOfGroup());
        const uploadedBody = await uploaded.text();
        const missingBody = await missing.text();

        expect(uploaded.status).toBe(403);
        expect(JSON.parse(uploadedBody)).toEqual({ code: "forbidden" });
        expect(missing.status).toBe(403);

        // SEC-5: the two answers are the same bytes, so a reader the rules do
        // not admit learns nothing about which keys hold an object. `Date` is
        // the clock rather than the answer, so it is left out of the
        // comparison.
        expect(headersApartFromDate(missing)).toEqual(headersApartFromDate(uploaded));
        expect(missingBody).toBe(uploadedBody);
        // None of the headers that describe an object appears on either. The
        // entity tag Express derives from a JSON body is not the object's: it
        // is a function of these bytes, which are the same bytes both times,
        // so it says nothing either.
        expect(uploaded.headers.get("etag")).not.toBe(`"${contentHash(plainBytes)}"`);
        expect(uploaded.headers.get("accept-ranges")).toBeNull();
        expect(uploaded.headers.get("cache-control")).toBeNull();
        expect(uploaded.headers.get("content-range")).toBeNull();
    });

    it("refuses a disconnected proof", async () => {
        const response = await read(
            plainDocument,
            proof(
                [{ name: "g", reference: group }, { name: "h", reference: group }],
                DISCONNECTED_PROOF));

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ code: "bad_request" });
    });

    it("parses those same two chains once they are joined", async () => {
        // The control for the refusal above: the givens, the types, the
        // projection and the declaration are the same, and one path condition
        // joins the two chains. So a 400 there and no 400 here is the
        // connectedness of the matches and nothing else.
        //
        // The answer is `forbidden`, not the object: no rule here shares the
        // shape of a two-given proof, and that is a decision of the rules,
        // taken after the proof was parsed and found bound. Which is the
        // point — the read got as far as asking them.
        const response = await read(
            plainDocument,
            proof(
                [{ name: "g", reference: group }, { name: "h", reference: group }],
                CONNECTED_TWO_GIVEN_PROOF));

        expect(response.status).not.toBe(400);
        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ code: "forbidden" });
    });

    it("challenges a read with no identity that a rule could name", async () => {
        // A rule with a user query shares this shape, so a token is the one
        // thing this reader lacks and the answer says so (jinaga-spec#118).
        // The route does not decide it: an absent identity reaches the service
        // as `null` and is answered there, at the same step as every other
        // reader's.
        currentUser = null;

        const response = await read(plainDocument, documentsOfGroup());

        expect(response.status).toBe(401);
        // Every 401 carries the challenge (#324, RFC 9110 §15.5.2).
        expect(response.headers.get("www-authenticate")).toBe('Bearer realm="jinaga"');
        expect(await response.json()).toEqual({ code: "unauthenticated" });
    });

    it("forbids a proof whose given is bound to a fact of another type", async () => {
        // jinaga-spec's `given-not-held`: the proof is a question with an
        // answer, and no fact of the given's type is held under it, so the
        // answer is the rules' refusal. `/read` and `/feeds` answer 400 to the
        // same declaration (#347), which this route must not pick up from the
        // parsing they share.
        const response = await read(
            plainDocument,
            proof([{ name: "g", reference: plainDocument }], DOCUMENTS_OF_GROUP));

        expect(response.status).toBe(403);
        expect(response.headers.get("www-authenticate")).toBeNull();
        expect(await response.json()).toEqual({ code: "forbidden" });
    });

    it("refuses a body that is not a proof", async () => {
        const response = await read(plainDocument, "this is not a specification");

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ code: "bad_request" });
    });

    it("refuses a body that is not a proof from a caller with no identity", async () => {
        // RR-1 comes before the rules, so a body that is not a question with
        // an answer is a bad request whoever sent it. A token would not make
        // it bound, which is why the reader is not challenged for one
        // (jinaga-spec#118, and #323 for the order this layer derives).
        //
        // The control above sends the same body with an identity, so a 400
        // here is the body and not the absence of a token.
        currentUser = null;

        const response = await read(plainDocument, "this is not a specification");

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ code: "bad_request" });
    });

    it("refuses a proof with anything after it", async () => {
        // The whole body is the proof. A reader who appends a second
        // specification, meaning to narrow what they asked for, would
        // otherwise be served on the strength of the first one while
        // believing the second had applied. `/read` and `/write` end their
        // input the same way.
        const response = await read(
            plainDocument,
            `${documentsOfGroup()}\n${ATTACHMENTS_OF_GROUP}`);

        expect(response.status).toBe(400);
        expect(await response.json()).toEqual({ code: "bad_request" });

        // The control: the same proof, with nothing after it.
        const alone = await read(plainDocument, documentsOfGroup());

        expect(alone.status).toBe(200);
    });

    it("describes the read to a browser preflight", async () => {
        // The route is CORS-enabled, and `setOptions` is the only thing that
        // emits these. Without them a reader carrying an `Authorization`
        // header is refused at the preflight and the read is never made, so
        // the preflight appears and disappears with the route it describes
        // (#282 answers the upload's for the same reason).
        const response = await fetch(
            `${baseUrl}${jinagaPath}/content/${encodeURIComponent(plainDocument.type)}/${encodeURIComponent(plainDocument.hash)}/read`,
            { method: "OPTIONS" });

        expect(response.status).toBe(204);
        expect(response.headers.get("access-control-allow-methods")).toContain("POST");
        expect(response.headers.get("allow")).toContain("POST");
        const allowedHeaders = response.headers.get("access-control-allow-headers");
        expect(allowedHeaders).toContain("Authorization");
        expect(allowedHeaders).toContain("Content-Type");
        // The proof is text, and the preflight says so rather than leaving a
        // client to guess what the body may be.
        expect(response.headers.get("accept-post")).toBe("text/plain");
    });

    it("resolves a fact hash that holds a slash", async () => {
        // A fact hash is base64, so it may hold `/` or `+`. Encoded, it must
        // still reach the route as one path segment and decode to the hash the
        // fact is stored under.
        expect(slashHashDocument.hash).toContain("/");

        const response = await read(slashHashDocument, documentsOfGroup());

        expect(response.status).toBe(200);
        expect(Buffer.from(await response.arrayBuffer())).toEqual(slashHashBytes);
    });

    describe("a Range header", () => {
        it("serves the bytes it asks for, as a partial answer", async () => {
            const response = await read(
                plainDocument, documentsOfGroup(), { Range: "bytes=2-4" });

            expect(response.status).toBe(206);
            expect(Buffer.from(await response.arrayBuffer()))
                .toEqual(plainBytes.subarray(2, 5));
            expect(response.headers.get("content-range"))
                .toBe(`bytes 2-4/${plainBytes.length}`);
            expect(response.headers.get("content-length")).toBe("3");
            // A partial answer describes the same object as a whole one.
            expect(response.headers.get("etag")).toBe(`"${contentHash(plainBytes)}"`);
            expect(response.headers.get("content-type")).toBe("text/plain");
            expect(response.headers.get("cache-control")).toBe("private, no-store");
        });

        it("runs an open-ended range to the end of the object", async () => {
            const response = await read(
                plainDocument, documentsOfGroup(), { Range: "bytes=4-" });

            expect(response.status).toBe(206);
            expect(Buffer.from(await response.arrayBuffer()))
                .toEqual(plainBytes.subarray(4));
            expect(response.headers.get("content-range"))
                .toBe(`bytes 4-${plainBytes.length - 1}/${plainBytes.length}`);
        });

        it("bounds a range that runs past the end by the object", async () => {
            const response = await read(
                plainDocument, documentsOfGroup(), { Range: `bytes=3-${plainBytes.length + 500}` });

            expect(response.status).toBe(206);
            expect(Buffer.from(await response.arrayBuffer()))
                .toEqual(plainBytes.subarray(3));
            // The range served, which is the range that exists, rather than
            // the one asked for.
            expect(response.headers.get("content-range"))
                .toBe(`bytes 3-${plainBytes.length - 1}/${plainBytes.length}`);
        });

        it("serves the whole object for a range that covers it", async () => {
            const response = await read(
                plainDocument, documentsOfGroup(), { Range: "bytes=0-" });

            // An answer that carries every byte is not a partial answer, and
            // "the whole object" has one spelling rather than two.
            expect(response.status).toBe(200);
            expect(Buffer.from(await response.arrayBuffer())).toEqual(plainBytes);
            expect(response.headers.get("content-range")).toBeNull();
        });

        it("serves the whole object for a range that starts past the end", async () => {
            const response = await read(
                plainDocument, documentsOfGroup(), { Range: `bytes=${plainBytes.length}-` });

            // RFC 9110 14.2 leaves a server free to ignore a Range it does not
            // honour, and ignoring one needs no answer of its own.
            expect(response.status).toBe(200);
            expect(Buffer.from(await response.arrayBuffer())).toEqual(plainBytes);
        });

        it("serves the whole object for a range it does not resolve", async () => {
            // A suffix range, several ranges, and a unit that is not bytes.
            for (const value of ["bytes=-4", "bytes=0-1,4-5", "items=0-1", "bytes=x-y"]) {
                const response = await read(
                    plainDocument, documentsOfGroup(), { Range: value });

                expect(response.status).toBe(200);
                expect(Buffer.from(await response.arrayBuffer())).toEqual(plainBytes);
            }
        });
    });
});

// A keystore that cannot answer is this server failing, not the reader asking
// badly. The proof's givens are resolved against the caller's own user fact,
// so that lookup sits on the path to a read, and reporting its failure as a
// 400 would tell every reader their proof was malformed during an outage —
// and would hide the outage from whoever reads the status.
describe("a content read whose user fact cannot be resolved", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;

    class UnavailableKeystore extends AuthorizationKeystore {
        getOrCreateUserFact(): Promise<FactRecord> {
            return Promise.reject(new Error("the keystore is unavailable"));
        }
    }

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-read-fault-"));
        const storage = new MemoryStore();
        const keystore = new MemoryKeystore();
        const factManager = new FactManager(
            new PassThroughFork(storage),
            new ObservableSource(storage),
            storage,
            new NetworkNoOp(),
            []
        );
        const authorizationKeystore = new UnavailableKeystore(
            factManager,
            storage,
            keystore,
            authorization(new AuthorizationRules(model)),
            distribution(new DistributionRules([])));
        const declared = new DeclaredContentPolicy(contentDeclarations);
        const configured = new ConfiguredContentPolicy(
            authorizationKeystore, storage, keystore,
            distribution(new DistributionRules([])));
        const policy: ContentPolicy = {
            contentHash: fact => declared.contentHash(fact),
            maxBytes: fact => declared.maxBytes(fact),
            mediaType: fact => declared.mediaType(fact),
            mayCreate: (user, fact) => configured.mayCreate(user, fact),
            matches: proof => configured.matches(proof),
            matchesNamed: proof => configured.matchesNamed(proof),
            admits: (user, key, proof) => configured.admits(user, key, proof)
        };
        const contentService = new ContentService(
            storage, new FileSystemObjectStore(directory), new MemoryContentIndex(), policy);
        const router = new HttpRouter(
            factManager, authorizationKeystore, new FeedCache(), "*", {}, undefined, undefined, contentService);

        const app = express();
        app.use(express.text());
        app.use((req, _res, next) => {
            (req as any).user = requestUserOf(memberIdentity);
            next();
        });
        app.use(router.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server.once("listening", () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
        await rm(directory, { recursive: true, force: true });
    });

    it("reports a server fault rather than a bad request", async () => {
        const response = await fetch(
            `${baseUrl}/content/${encodeURIComponent(Document.Type)}/anything/read`,
            {
                method: "POST",
                headers: { "Content-Type": "text/plain" },
                // A proof that parses, so nothing about the text is at fault.
                body: `    let g: Content.Group = #sHiRM8nvODGMTnTy1lKqbhcE5bI/KQa0wFlOfwfEzCYj0JUzgemgVYBz8FtAnVz1CWuMz9e3Yf6Ds0Kxx+S/oA==\n\n${DOCUMENTS_OF_GROUP}`
            });

        expect(response.status).toBe(500);
        expect(await response.text()).toBe("Internal server error");
    });
});

/** Every header but `Date`, which is the clock rather than the answer. */
function headersApartFromDate(response: Response): { [name: string]: string } {
    const headers: { [name: string]: string } = {};
    response.headers.forEach((value, name) => {
        if (name.toLowerCase() !== "date") {
            headers[name] = value;
        }
    });
    return headers;
}

// `exceptContentRoutes` has only the path to tell a route that reads the
// request stream itself from one whose body a parser must read. The cases
// below pin that distinction on the pattern directly, rather than only through
// a server: an exclusion that covered the read would leave `express.text()`
// off the one route that needs it, and every content read would answer 400
// under the host setup `README.md` documents.
describe("the body-parser exclusion", () => {
    // Express matches a `use` pattern against the pathname, so these are the
    // pathnames a host's parsers are offered.
    const upload = `${jinagaPath}/content/${Document.Type}/abc`;
    const readPath = `${upload}/read`;

    it("keeps a parser off the upload, which reads its own stream", () => {
        expect(exceptContentRoutes(jinagaPath).test(upload)).toBe(false);
    });

    it("lets a parser reach the read, whose body is a text proof", () => {
        expect(exceptContentRoutes(jinagaPath).test(readPath)).toBe(true);
    });

    it("decides both without regard to case, as Express routes them", () => {
        expect(exceptContentRoutes(jinagaPath).test(upload.toUpperCase())).toBe(false);
        expect(exceptContentRoutes(jinagaPath).test(readPath.toUpperCase())).toBe(true);
    });

    it("decides both through a doubled slash, as Express routes them", () => {
        const doubled = `${jinagaPath}//content/${Document.Type}/abc`;
        expect(exceptContentRoutes(jinagaPath).test(doubled)).toBe(false);
        expect(exceptContentRoutes(jinagaPath).test(`${doubled}/read`)).toBe(true);
    });

    it("keeps a parser off an upload whose own hash ends in the suffix", () => {
        // A content hash is percent-encoded in the path, so it cannot hold a
        // literal `/` and cannot end in `/read` however it is spelled. An
        // upload is excluded whatever its hash, which is the safe way round:
        // the suffix readmits only a path that really ends in the read's own
        // segment.
        const hash = encodeURIComponent("abc/read");
        expect(exceptContentRoutes(jinagaPath).test(
            `${jinagaPath}/content/${Document.Type}/${hash}`)).toBe(false);
    });

    it("leaves every route outside the content prefix to the parsers", () => {
        expect(exceptContentRoutes(jinagaPath).test(`${jinagaPath}/read`)).toBe(true);
        expect(exceptContentRoutes(jinagaPath).test(`${jinagaPath}/feeds`)).toBe(true);
    });
});

// The route is mounted by `JinagaServer.create`, and only where both halves of
// the content configuration are given, exactly as `PUT` is (#282). A server
// configured without them answers as it did before the route existed.
describe("the content read route's place in JinagaServer.create", () => {
    let server: Server | undefined;
    let close: (() => Promise<void>) | undefined;
    let directory: string;
    // A content server must be able to say which fact a reader is, so `create`
    // refuses one configured to hold objects without a keystore. These tests
    // are about where the route is mounted, so they give it one rather than
    // being answered by that refusal. A `pg` pool opens no connection until a
    // query is issued, and an anonymous read issues none: `getKnownFacts`
    // declares nothing for a caller with no identity, and a rule names such a
    // reader without looking one up.
    let keystorePool: Pool;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-read-wiring-"));
        keystorePool = new Pool();
    });

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server!.close(() => resolve()));
        }
        if (close) {
            await close();
        }
        server = undefined;
        close = undefined;
        await keystorePool.end();
        await rm(directory, { recursive: true, force: true });
    });

    async function start(contentDirectory: string | undefined): Promise<string> {
        const instance = JinagaServer.create({
            model,
            authorization,
            distribution,
            contentDeclarations,
            contentDirectory,
            pgKeystore: keystorePool
        });
        close = instance.close;
        const app = express();
        app.use(express.text());
        app.use(instance.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server!.once("listening", () => resolve()));
        return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    }

    /** A proof a reader could send, over a fact this server does not hold. */
    const body = `
    let g: Content.Group = #sHiRM8nvODGMTnTy1lKqbhcE5bI/KQa0wFlOfwfEzCYj0JUzgemgVYBz8FtAnVz1CWuMz9e3Yf6Ds0Kxx+S/oA==

${DOCUMENTS_OF_GROUP}`;

    it("answers a content code where a content directory is configured", async () => {
        const url = await start(directory);

        const response = await fetch(`${url}/content/${Document.Type}/anything/read`, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body
        });

        // No identity reaches the route, and a rule with a user query shares
        // this shape, so the service challenges the reader. What this
        // establishes is that the route is mounted and answering, rather than
        // which answer it gave.
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ code: "unauthenticated" });
    });

    it("mounts no content read route without a content directory", async () => {
        const url = await start(undefined);

        const unmounted = await fetch(`${url}/content/${Document.Type}/anything/read`, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body
        });

        // Express's own answer for a route that is not there, which is what
        // this server answered before #283 and must keep answering where it
        // holds no objects.
        expect(unmounted.status).toBe(404);
        expect(await unmounted.text()).not.toContain("code");
    });
});
