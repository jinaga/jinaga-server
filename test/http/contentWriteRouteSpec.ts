import express from "express";
import { mkdtemp, rm } from "fs/promises";
import { Server } from "http";
import { tmpdir } from "os";
import { AddressInfo } from "net";
import { join } from "path";

import {
    AuthorizationRules,
    DistributionRules,
    FactEnvelope,
    FactManager,
    FactRecord,
    FactReference,
    FeedCache,
    GraphSerializer,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    RuleSet,
    User,
    buildModel,
    dehydrateFact
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { ConfiguredContentPolicy } from "../../src/content/content-policy";
import { ContentPolicy, ContentService } from "../../src/content/content-service";
import { DeclaredContentPolicy } from "../../src/content/declared-content-policy";
import { MemoryContentIndex } from "../../src/content/memory-content-index";
import { FileSystemObjectStore, contentHash } from "../../src/content/object-store";
import { HttpRouter, RequestUser } from "../../src/http/router";
import { JinagaServer } from "../../src/jinaga-server";
import { FeedAccounting } from "../../src/feeds/feed-usage";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// `PUT /content/:factType/:factHash` (#282) translates a request into
// `ContentService.write` and that call's code into a status. The order in which
// a write reaches its answer belongs to the service (#279) and is pinned by
// jinaga-spec's vectors; what is tested here is that each code reaches its
// status over real HTTP, that the body is streamed rather than parsed, and that
// the route exists only where the server is configured to hold objects.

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

const model = buildModel(b => b
    .type(User)
    .type(Group, g => g.predecessor("owner", User))
    .type(Member, m => m
        .predecessor("group", Group)
        .predecessor("user", User))
    .type(Document, d => d.predecessor("group", Group))
);

const MaxBytes = 1024;

// The declarations arrive as the `content` section of a policy file, which is
// how a replicator is configured, so the grammar jinaga parses is what these
// tests run against rather than a hand-built declaration object.
const contentDeclarations = RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes ${MaxBytes}
        mediaTypes "text/plain"
        mediaType mediaType
    }
}
`).contentDeclarations;

// A document may be created by a member of its group. That is the rule RW-4
// asks about, and membership is a successor of the group rather than a
// predecessor of the document, so a non-member holds nothing that would make
// the rule admit them.
const authorization = (a: AuthorizationRules) => a
    .any(User.Type)
    .any(Group.Type)
    .type(Member, member => member.group.owner)
    .type(Document, (document, facts) => facts.ofType(Member)
        .join(member => member.group, document.group)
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

describe("PUT /content/:factType/:factHash", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;
    let storage: MemoryStore;
    let currentUser: RequestUser | null;
    let plainBytes: Buffer;
    let plainDocument: FactReference;
    let slashHashBytes: Buffer;
    let slashHashDocument: FactReference;
    let mismatchedDocument: FactReference;
    let absentDocument: FactReference;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-route-"));
        storage = new MemoryStore();
        const keystore = new MemoryKeystore();
        const ownerFact = await keystore.getOrCreateUserFact(ownerIdentity);
        const memberFact = await keystore.getOrCreateUserFact(memberIdentity);
        // The stranger holds an identity and a key of their own, as a real
        // caller the rule refuses would. Only group membership is withheld.
        await keystore.getOrCreateUserFact(strangerIdentity);
        const owner = new User(ownerFact.fields.publicKey);
        const memberUser = new User(memberFact.fields.publicKey);

        const group = new Group(owner, "group-1");
        plainBytes = Buffer.from("the quick brown fox", "utf8");
        const slashHashed = documentWhoseFactHashHolds(group, "/");
        slashHashBytes = slashHashed.bytes;

        const graph: FactRecord[] = [
            ...dehydrateFact(new Member(group, memberUser)),
            ...dehydrateFact(new Document(group, contentHash(plainBytes), "text/plain")),
            ...slashHashed.records,
            // Names a hash no body in these tests carries, so its write reaches
            // RW-5 rather than RW-3.
            ...dehydrateFact(new Document(group, contentHash(Buffer.from("other bytes", "utf8")), "text/plain"))
        ];
        await storage.save(graph.map(fact => ({ fact, signatures: [] } as FactEnvelope)));

        plainDocument = documentNaming(contentHash(plainBytes));
        slashHashDocument = referenceOf(slashHashed.records, Document.Type);
        mismatchedDocument = documentNaming(contentHash(Buffer.from("other bytes", "utf8")));
        // Never saved, so the replica does not hold it (RW-2).
        absentDocument = referenceOf(
            dehydrateFact(new Document(group, contentHash(Buffer.from("absent", "utf8")), "text/plain")),
            Document.Type);

        function documentNaming(hash: string): FactReference {
            const record = graph.find(
                fact => fact.type === Document.Type && fact.fields.contentHash === hash)!;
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
            factManager, storage, keystore, authorization(new AuthorizationRules(model)), new DistributionRules([]));
        const declared = new DeclaredContentPolicy(contentDeclarations);
        const configured = new ConfiguredContentPolicy(authorizationKeystore);
        // The production policy, not a double: the declarations answer what a
        // fact says about its object, and the configured rules answer what a
        // user may do.
        const policy: ContentPolicy = {
            contentHash: fact => declared.contentHash(fact),
            maxBytes: fact => declared.maxBytes(fact),
            mediaType: fact => declared.mediaType(fact),
            mayCreate: (user, fact) => configured.mayCreate(user, fact),
            distributes: (user, specification, givens) => configured.distributes(user, specification, givens)
        };
        const contentService = new ContentService(
            storage, new FileSystemObjectStore(directory), new MemoryContentIndex(), policy);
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

    async function put(fact: FactReference, body: Buffer): Promise<Response> {
        return await fetch(
            `${baseUrl}/content/${encodeURIComponent(fact.type)}/${encodeURIComponent(fact.hash)}`,
            { method: "PUT", body: new Uint8Array(body) });
    }

    it("stores a member's matching bytes, and answers a repeat without storing them twice", async () => {
        const stored = await put(plainDocument, plainBytes);

        expect(stored.status).toBe(201);
        expect(await stored.json()).toEqual({ code: "stored" });
        // A write that stored the object read the body to its end, so nothing
        // is left unread and the connection stays the client's to reuse. The
        // refusals above say nothing about the connection either way: whether
        // an upload the service stopped reading had already arrived off the
        // socket depends on its size and on timing, which is exactly why the
        // route reads the stream's state rather than deciding from the code.
        expect(stored.headers.get("connection")).toBe("keep-alive");

        const repeated = await put(plainDocument, plainBytes);

        expect(repeated.status).toBe(200);
        expect(await repeated.json()).toEqual({ code: "already_stored" });
    });

    it("refuses a stranger's matching bytes", async () => {
        // The bytes hash to exactly what the fact names, and the fact is
        // already stored, so `save`'s path would answer "Existing" and admit
        // this upload. RW-4 asks whether this user may create the fact, which
        // the rule refuses.
        currentUser = requestUserOf(strangerIdentity);

        const response = await put(plainDocument, plainBytes);

        expect(response.status).toBe(403);
        expect(await response.json()).toEqual({ code: "forbidden" });
    });

    it("refuses an upload over the declared limit", async () => {
        // No body parser and no Express limit sits in front of this route, so
        // the declared `maxBytes` is what answers. One byte over it.
        const response = await put(plainDocument, Buffer.alloc(MaxBytes + 1, 0x61));

        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({ code: "too_large" });
    });

    it("refuses bytes whose hash is not the one the fact names", async () => {
        const response = await put(mismatchedDocument, plainBytes);

        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({ code: "unprocessable" });
    });

    it("refuses an upload for a fact this replica does not hold", async () => {
        const response = await put(absentDocument, plainBytes);

        expect(response.status).toBe(404);
        expect(await response.json()).toEqual({ code: "fact_missing" });
    });

    it("refuses an unauthenticated upload", async () => {
        currentUser = null;

        const response = await put(plainDocument, plainBytes);

        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ code: "unauthenticated" });
    });

    it("describes the upload to a browser preflight", async () => {
        // The route is CORS-enabled, and `setOptions` is the only thing that
        // emits these. Without them a browser upload carrying an
        // `Authorization` header is refused at the preflight and never
        // reaches the service.
        const response = await fetch(
            `${baseUrl}/content/${encodeURIComponent(plainDocument.type)}/${encodeURIComponent(plainDocument.hash)}`,
            { method: "OPTIONS" });

        expect(response.status).toBe(204);
        expect(response.headers.get("access-control-allow-methods")).toContain("PUT");
        expect(response.headers.get("allow")).toContain("PUT");
        const allowedHeaders = response.headers.get("access-control-allow-headers");
        expect(allowedHeaders).toContain("Authorization");
        expect(allowedHeaders).toContain("Content-Type");
    });

    it("resolves a fact hash that holds a slash", async () => {
        // A fact hash is base64, so it may hold `/` or `+`. Encoded, it must
        // still reach the route as one path segment and decode to the hash the
        // fact is stored under.
        expect(slashHashDocument.hash).toContain("/");

        const response = await put(slashHashDocument, slashHashBytes);

        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({ code: "stored" });
    });
});

// The route is mounted by `JinagaServer.create`, and only where both halves of
// the content configuration are given. A server configured without them answers
// exactly as it did before the route existed.
describe("the content route's place in JinagaServer.create", () => {
    let server: Server | undefined;
    let close: (() => Promise<void>) | undefined;
    let directory: string;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-wiring-"));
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
        await rm(directory, { recursive: true, force: true });
    });

    async function start(contentDirectory: string | undefined): Promise<string> {
        const instance = JinagaServer.create({
            model,
            authorization,
            contentDeclarations,
            contentDirectory
        });
        close = instance.close;
        const app = express();
        app.use(instance.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server!.once("listening", () => resolve()));
        return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    }

    it("answers a content code where a content directory is configured", async () => {
        const url = await start(directory);

        const response = await fetch(`${url}/content/${Document.Type}/anything`, {
            method: "PUT",
            body: new Uint8Array(Buffer.from("bytes", "utf8"))
        });

        // No identity reaches the route, so the service answers RW-1. What it
        // establishes is that the route is mounted and answering, rather than
        // which answer it gave.
        expect(response.status).toBe(401);
        expect(await response.json()).toEqual({ code: "unauthenticated" });
    });

    it("mounts no content route without a content directory, and leaves the other routes alone", async () => {
        const url = await start(undefined);

        const unmounted = await fetch(`${url}/content/${Document.Type}/anything`, {
            method: "PUT",
            body: new Uint8Array(Buffer.from("bytes", "utf8"))
        });

        // Express's own answer for a route that is not there, which is what
        // this server answered before #282 and must keep answering where it
        // holds no objects. A content answer here would mean the route is
        // mounted on a server with nowhere to put an object.
        expect(unmounted.status).toBe(404);
        expect(await unmounted.text()).not.toContain("code");

        // The answer that describes the route goes with the route, rather
        // than advertising a `PUT` this server does not serve.
        const preflight = await fetch(`${url}/content/${Document.Type}/anything`, { method: "OPTIONS" });
        expect(preflight.status).toBe(404);

        // The routes that were already there are untouched.
        const user = new User("stranger-key");
        const records = dehydrateFact(new Group(user, "group-1"));
        const chunks: string[] = [];
        new GraphSerializer(chunk => chunks.push(chunk))
            .serialize(records.map(fact => ({ fact, signatures: [] } as FactEnvelope)));
        const saved = await fetch(`${url}/save`, {
            method: "POST",
            headers: { "Content-Type": "application/x-jinaga-graph-v1" },
            body: chunks.join("")
        });
        expect(saved.status).toBe(201);

        const feeds = await fetch(`${url}/feeds`, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: ""
        });
        expect(feeds.status).not.toBe(404);
    });
});

// `HttpRouter` is exported from `src/index.ts`, so the order of its optional
// constructor arguments is part of this package's surface. #282 adds one, and
// adding it ahead of `feedUsage` would bind a consumer's accounting to the new
// parameter and leave `feedUsage` on a fresh default — silently, since both are
// optional. This pins the argument that was already there.
describe("HttpRouter's existing optional constructor arguments", () => {
    it("still reads the seventh argument as the feed accounting", () => {
        const storage = new MemoryStore();
        const factManager = new FactManager(
            new PassThroughFork(storage),
            new ObservableSource(storage),
            storage,
            new NetworkNoOp(),
            []
        );
        const authorizationKeystore = new AuthorizationKeystore(
            factManager, storage, new MemoryKeystore(), null, new DistributionRules([]));
        const accounting = new FeedAccounting();

        const router = new HttpRouter(
            factManager, authorizationKeystore, new FeedCache(), "*", {}, undefined, accounting);

        expect(router.feedUsage).toBe(accounting);
    });
});
