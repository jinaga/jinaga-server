import express from "express";
import { mkdtemp, readdir, rm, writeFile } from "fs/promises";
import { Server } from "http";
import { tmpdir } from "os";
import { AddressInfo } from "net";
import { join } from "path";
import { Pool } from "pg";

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
    NoOpTracer,
    ObservableSource,
    PassThroughFork,
    RuleSet,
    Trace,
    Tracer,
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
import { ContentRateLimiter } from "../../src/http/content-rate-limit";
import { exceptContentRoutes, HttpRouter, RequestUser } from "../../src/http/router";
import { JinagaServer } from "../../src/jinaga-server";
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
        mediaType field mediaType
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
// Two callers whose provider and id, joined on a colon, read alike:
// `a` + `b:c` and `a:b` + `c` both give `a:b:c`. Neither is a member, so the
// rule refuses both; what they are here for is the bucket each spends from.
const colonIdentities = [
    { provider: "a", id: "b:c" },
    { provider: "a:b", id: "c" }
];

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
 * The router, the content service behind it, and the facts the cases below
 * drive it with. Every host setup in this file builds the same server and
 * differs only in what it mounts in front of it, which is the variable under
 * test once a body parser enters the picture.
 */
interface Fixture {
    router: HttpRouter;
    // The service the router was built over, so a case can count the calls
    // that reached it. A request the rate limiter refused is one that never
    // did (#284).
    contentService: ContentService;
    plainBytes: Buffer;
    plainDocument: FactReference;
    slashHashBytes: Buffer;
    slashHashDocument: FactReference;
    mismatchedDocument: FactReference;
    absentDocument: FactReference;
}

async function buildFixture(
    directory: string,
    contentRateLimiter?: ContentRateLimiter
): Promise<Fixture> {
    const storage = new MemoryStore();
    const keystore = new MemoryKeystore();
    const ownerFact = await keystore.getOrCreateUserFact(ownerIdentity);
    const memberFact = await keystore.getOrCreateUserFact(memberIdentity);
    // The stranger holds an identity and a key of their own, as a real
    // caller the rule refuses would. Only group membership is withheld.
    await keystore.getOrCreateUserFact(strangerIdentity);
    // The same, for the two callers whose names would run together.
    for (const identity of colonIdentities) {
        await keystore.getOrCreateUserFact(identity);
    }
    const owner = new User(ownerFact.fields.publicKey);
    const memberUser = new User(memberFact.fields.publicKey);

    const group = new Group(owner, "group-1");
    const plainBytes = Buffer.from("the quick brown fox", "utf8");
    const slashHashed = documentWhoseFactHashHolds(group, "/");

    const graph: FactRecord[] = [
        ...dehydrateFact(new Member(group, memberUser)),
        ...dehydrateFact(new Document(group, contentHash(plainBytes), "text/plain")),
        ...slashHashed.records,
        // Names a hash no body in these tests carries, so its write reaches
        // RW-5 rather than RW-3.
        ...dehydrateFact(new Document(group, contentHash(Buffer.from("other bytes", "utf8")), "text/plain"))
    ];
    await storage.save(graph.map(fact => ({ fact, signatures: [] } as FactEnvelope)));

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
    const configured = new ConfiguredContentPolicy(
        authorizationKeystore, storage, keystore, new DistributionRules([]));
    // The production policy, not a double: the declarations answer what a
    // fact says about its object, and the configured rules answer what a
    // user may do.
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

    return {
        router: new HttpRouter(
            factManager, authorizationKeystore, new FeedCache(), "*", {}, undefined, undefined,
            contentService, contentRateLimiter),
        contentService,
        plainBytes,
        plainDocument: documentNaming(contentHash(plainBytes)),
        slashHashBytes: slashHashed.bytes,
        slashHashDocument: referenceOf(slashHashed.records, Document.Type),
        mismatchedDocument: documentNaming(contentHash(Buffer.from("other bytes", "utf8"))),
        // Never saved, so the replica does not hold it (RW-2).
        absentDocument: referenceOf(
            dehydrateFact(new Document(group, contentHash(Buffer.from("absent", "utf8")), "text/plain")),
            Document.Type)
    };
}

/**
 * Records every line `Trace` forwards, so a case can say which level a line
 * arrived at and read back everything that reached the sink.
 *
 * `dependency` still runs its operation, so the code under test behaves as it
 * does in production, and it records nothing into `lines`: what the content
 * cases assert on is the lines, and a dependency name is not one.
 */
class CapturingTracer extends NoOpTracer implements Tracer {
    readonly lines: { level: string; message: string }[] = [];

    debug(message: string): void {
        this.lines.push({ level: "debug", message });
    }

    info(message: string): void {
        this.lines.push({ level: "info", message });
    }

    warn(message: string): void {
        this.lines.push({ level: "warn", message });
    }

    error(error: any): void {
        this.lines.push({ level: "error", message: String(error) });
    }

    dependency<T>(name: string, data: string, operation: () => Promise<T>): Promise<T> {
        return operation();
    }

    /**
     * The lines this route writes, told apart from anything else the request
     * traced. The prefix is the route's own, so a line from the storage layer
     * or from `handleError` does not answer for it.
     */
    contentWrites(): { level: string; message: string }[] {
        return this.lines.filter(line => line.message.startsWith("content write:"));
    }
}

async function withTracer<T>(tracer: Tracer, action: () => Promise<T>): Promise<T> {
    Trace.configure(tracer);
    try {
        return await action();
    } finally {
        Trace.configure(new NoOpTracer());
    }
}

// Attaches whatever identity the case under test has set, as the
// authentication layer does in a configured server.
function attachIdentity(currentUser: () => RequestUser | null): express.RequestHandler {
    return (req, _res, next) => {
        const user = currentUser();
        if (user) {
            (req as any).user = user;
        }
        next();
    };
}

describe("PUT /content/:factType/:factHash", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;
    let currentUser: RequestUser | null;
    let plainBytes: Buffer;
    let plainDocument: FactReference;
    let slashHashBytes: Buffer;
    let slashHashDocument: FactReference;
    let mismatchedDocument: FactReference;
    let absentDocument: FactReference;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-route-"));
        const fixture = await buildFixture(directory);
        ({
            plainBytes,
            plainDocument,
            slashHashBytes,
            slashHashDocument,
            mismatchedDocument,
            absentDocument
        } = fixture);

        currentUser = requestUserOf(memberIdentity);
        const app = express();
        app.use(attachIdentity(() => currentUser));
        app.use(fixture.router.handler);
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
        // RFC 9110 §15.5.2 requires the challenge on every 401, and #324
        // acceptance criterion 5 names this route among the places that send
        // one. Asserted here rather than left to the route's sharing one
        // function with the others: a branch that answered `res.status(401)`
        // again would otherwise pass the suite.
        expect(response.headers.get("www-authenticate")).toBe('Bearer realm="jinaga"');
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
    let keystorePool: Pool | undefined;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-wiring-"));
        // Content requires a keystore, so the wiring cases have to supply one.
        // A `pg` pool opens no connection until a query is issued, and no case
        // here issues one: the `PUT` below carries no identity and is refused
        // before the keystore is consulted. So this runs without a database,
        // which is what `npm test` has.
        keystorePool = new Pool();
    });

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server!.close(() => resolve()));
        }
        if (close) {
            await close();
        }
        // `getPool` hands a caller's own pool back untouched rather than
        // registering it, so `close` does not end this one.
        if (keystorePool) {
            await keystorePool.end();
        }
        server = undefined;
        close = undefined;
        keystorePool = undefined;
        await rm(directory, { recursive: true, force: true });
    });

    async function start(contentDirectory: string | undefined): Promise<string> {
        const instance = JinagaServer.create({
            model,
            authorization,
            contentDeclarations,
            contentDirectory,
            pgKeystore: keystorePool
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

    // Content configured without a keystore would run open, and openness would
    // arrive implicitly: `createKeystore` answers `null`, `createAuthorization`
    // installs the no-op whose `mayCreate` returns `true` for every user and
    // whose `decideDistribution` answers authorized for every specification,
    // and the host is told nothing. `create` refuses rather than starting
    // there. Either setting alone is refused too, so the answer depends on the
    // keystore and not on which half of the content configuration is present.
    it.each([
        ["both content settings", { contentDirectory: "/unused", contentDeclarations }, ["contentDirectory", "contentDeclarations"]],
        ["a content directory alone", { contentDirectory: "/unused" }, ["contentDirectory"]],
        ["content declarations alone", { contentDeclarations }, ["contentDeclarations"]]
    ])("refuses %s with no keystore, naming pgKeystore", (_description, content, named) => {
        const create = () => JinagaServer.create({ model, authorization, ...content });

        expect(create).toThrow("pgKeystore");
        for (const setting of named) {
            expect(create).toThrow(setting);
        }
    });

    it("starts and serves without a keystore where no content is configured", async () => {
        // The refusal is about content, not about keystores. A server that
        // holds no objects still starts without one and still serves the
        // routes it always did, exactly as it did before content existed.
        const instance = JinagaServer.create({ model, authorization });
        close = instance.close;
        const app = express();
        app.use(instance.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server!.once("listening", () => resolve()));
        const url = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

        const records = dehydrateFact(new Group(new User("stranger-key"), "group-1"));
        const chunks: string[] = [];
        new GraphSerializer(chunk => chunks.push(chunk))
            .serialize(records.map(fact => ({ fact, signatures: [] } as FactEnvelope)));
        const saved = await fetch(`${url}/save`, {
            method: "POST",
            headers: { "Content-Type": "application/x-jinaga-graph-v1" },
            body: chunks.join("")
        });

        expect(saved.status).toBe(201);
    });
});

// The host setup `README.md` documents, and the one `src/debug.ts` and
// `replicator/index.ts` now use: the body parsers the other routes need,
// mounted everywhere except the content routes. `exceptContentRoutes` is the
// library's own, imported rather than restated here, so these cases exercise
// the derivation a host actually gets.
const jinagaPath = "/jinaga";

describe("the content route behind a host's body parsers", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;
    let currentUser: RequestUser | null;
    let plainBytes: Buffer;
    let plainDocument: FactReference;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-parsers-"));
        const fixture = await buildFixture(directory);
        ({ plainBytes, plainDocument } = fixture);

        currentUser = requestUserOf(memberIdentity);
        const app = express();
        app.use(attachIdentity(() => currentUser));
        app.use(exceptContentRoutes(jinagaPath), express.json());
        app.use(exceptContentRoutes(jinagaPath), express.text());
        app.use(jinagaPath, fixture.router.handler);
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

    // The declared media type, which is also what `express.text()` claims by
    // default, so a parser that covered this route would consume the body.
    async function putPlainText(fact: FactReference, body: Buffer): Promise<Response> {
        return await fetch(
            `${baseUrl}${jinagaPath}/content/${encodeURIComponent(fact.type)}/${encodeURIComponent(fact.hash)}`,
            {
                method: "PUT",
                headers: { "Content-Type": "text/plain" },
                body: new Uint8Array(body)
            });
    }

    it("stores a member's matching text/plain bytes", async () => {
        const response = await putPlainText(plainDocument, plainBytes);

        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({ code: "stored" });
    });

    it("refuses a text/plain upload over the declared limit", async () => {
        // The bytes have to reach the object store for the declared `maxBytes`
        // to be what answers. A parser in front consumes them, the store sees
        // an empty object, and the answer is a hash mismatch instead.
        const response = await putPlainText(plainDocument, Buffer.alloc(MaxBytes + 1, 0x61));

        expect(response.status).toBe(413);
        expect(await response.json()).toEqual({ code: "too_large" });
    });

    it("stores a member's matching bytes at a mixed-case path", async () => {
        // Express matches routes case-insensitively by default, so this
        // reaches the same content route. A case-sensitive exclusion pattern
        // misses it, the parsers run, and the body is gone before the route
        // sees it — the exact defect the exclusion exists to prevent,
        // surviving on a difference of case.
        const response = await fetch(
            `${baseUrl}${jinagaPath.toUpperCase()}/CONTENT/${encodeURIComponent(plainDocument.type)}/${encodeURIComponent(plainDocument.hash)}`,
            {
                method: "PUT",
                headers: { "Content-Type": "text/plain" },
                body: new Uint8Array(plainBytes)
            });

        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({ code: "stored" });
    });

    it("stores a member's matching bytes at a path with a doubled slash", async () => {
        // Express reaches the content route through `/jinaga//content/...`
        // too, so the exclusion has to miss it as well. An exclusion that
        // expects exactly one slash lets the parsers run, the body is gone
        // before the route sees it, and the upload is refused as a hash
        // mismatch.
        const response = await fetch(
            `${baseUrl}${jinagaPath}//content/${encodeURIComponent(plainDocument.type)}/${encodeURIComponent(plainDocument.hash)}`,
            {
                method: "PUT",
                headers: { "Content-Type": "text/plain" },
                body: new Uint8Array(plainBytes)
            });

        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({ code: "stored" });
    });

    it("stores a member's matching bytes sent as application/json", async () => {
        // The other parser. `express.json()` claims this content type, so
        // were it to cover the route it would consume the body, or refuse it
        // as malformed JSON, before the route read a byte.
        const response = await fetch(
            `${baseUrl}${jinagaPath}/content/${encodeURIComponent(plainDocument.type)}/${encodeURIComponent(plainDocument.hash)}`,
            {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: new Uint8Array(plainBytes)
            });

        expect(response.status).toBe(201);
        expect(await response.json()).toEqual({ code: "stored" });
    });

    it("leaves the parsers in place for the routes that read a body", async () => {
        // The other half of the pattern. One that skipped too much — all of
        // `/jinaga`, say — would leave `/read` without `express.text()`, and
        // the route would answer 400 naming the parser the host failed to
        // register rather than reading the specification it was sent.
        const response = await fetch(`${baseUrl}${jinagaPath}/read`, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: "not a specification"
        });
        const body = await response.text();

        expect(response.status).toBe(400);
        expect(body).not.toContain("express.text()");
    });
});

// The hazard the documented setup avoids, and the decision not to recover
// from it: the route reports what the service made of the body it was given,
// and does not go looking for one a parser has already taken.
describe("a body parser that covers the content route", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;
    let plainBytes: Buffer;
    let plainDocument: FactReference;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-parsed-"));
        const fixture = await buildFixture(directory);
        ({ plainBytes, plainDocument } = fixture);

        const app = express();
        app.use(attachIdentity(() => requestUserOf(memberIdentity)));
        app.use(express.json());
        app.use(express.text());
        app.use(jinagaPath, fixture.router.handler);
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

    it("leaves the route nothing to store, and the route does not go looking for it", async () => {
        const response = await fetch(
            `${baseUrl}${jinagaPath}/content/${encodeURIComponent(plainDocument.type)}/${encodeURIComponent(plainDocument.hash)}`,
            {
                method: "PUT",
                headers: { "Content-Type": "text/plain" },
                body: new Uint8Array(plainBytes)
            });

        // `express.text()` read the body to its end, so the stream the route
        // pipes carries nothing. An empty object hashes to something other
        // than what the fact names, which is RW-5. The upload is refused
        // rather than recovered, and that is the maintainer's decision: a
        // host keeps its parsers off these routes, and the route does not try
        // to undo a parser that was in front of it.
        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({ code: "unprocessable" });
    });
});

/** Polls until `predicate` holds, so a test waits on state rather than a clock. */
async function waitUntil(predicate: () => Promise<boolean>, description: string): Promise<void> {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
        if (await predicate()) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, 25));
    }
    throw new Error(`Timed out waiting until ${description}.`);
}

// An upload that does not run to completion. Both of these are the route's
// concern rather than the service's, because both are about the request stream
// and the connection, which the service does not hold.
describe("an upload that does not run to completion", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;
    let plainBytes: Buffer;
    let plainDocument: FactReference;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-partial-"));
        const fixture = await buildFixture(directory);
        ({ plainBytes, plainDocument } = fixture);

        const app = express();
        app.use(attachIdentity(() => requestUserOf(memberIdentity)));
        app.use(fixture.router.handler);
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

    function url(fact: FactReference): string {
        return `${baseUrl}/content/${encodeURIComponent(fact.type)}/${encodeURIComponent(fact.hash)}`;
    }

    async function stagedFiles(): Promise<string[]> {
        try {
            return await readdir(join(directory, "staging"));
        } catch {
            return [];
        }
    }

    it("discards the staged upload when the client disconnects mid-upload", async () => {
        const aborting = new AbortController();
        // Enqueues bytes and never closes, so the upload stays open until the
        // abort below rather than ending on its own.
        const body = new ReadableStream({
            start(stream) {
                stream.enqueue(new Uint8Array(Buffer.alloc(64, 0x61)));
            }
        });
        const request = fetch(url(plainDocument), {
            method: "PUT",
            headers: { "Content-Type": "text/plain" },
            body,
            duplex: "half",
            signal: aborting.signal
        } as RequestInit & { duplex: string }).catch(() => undefined);

        // The staged file appearing is what says the object store really began
        // reading this upload, so there is something for the disconnect to
        // strand. Without it the assertion below would pass on an upload that
        // never started.
        await waitUntil(async () => (await stagedFiles()).length === 1, "the upload is staged");

        aborting.abort();
        await request;

        // A disconnect closes `req` without an `end`, and `pipe` does not
        // carry that to the pass-through. Unless the route destroys it, the
        // staging read waits on a stream that will never end and this file
        // survives until the process exits.
        await waitUntil(async () => (await stagedFiles()).length === 0, "the staged upload is discarded");
    });

    it("closes the connection when the write fails before reading the body", async () => {
        // A `write` that rejects without reading, as a staging directory that
        // cannot be created would. What is under test is the route's handling
        // of the connection, not any service's internals, so the service here
        // is a double: the real one's order and codes are tested above and in
        // #279, and reaching this rejection through a real store would depend
        // on how much of the upload had arrived by then.
        const failing = {
            write: () => Promise.reject(new Error("the staging directory could not be created"))
        } as unknown as ContentService;
        const failingRouter = new HttpRouter(
            new FactManager(
                new PassThroughFork(new MemoryStore()),
                new ObservableSource(new MemoryStore()),
                new MemoryStore(),
                new NetworkNoOp(),
                []),
            new AuthorizationKeystore(
                new FactManager(
                    new PassThroughFork(new MemoryStore()),
                    new ObservableSource(new MemoryStore()),
                    new MemoryStore(),
                    new NetworkNoOp(),
                    []),
                new MemoryStore(),
                new MemoryKeystore(),
                authorization(new AuthorizationRules(model)),
                new DistributionRules([])),
            new FeedCache(), "*", {}, undefined, undefined, failing);
        const failingApp = express();
        failingApp.use(attachIdentity(() => requestUserOf(memberIdentity)));
        failingApp.use(failingRouter.handler);
        const failingServer = failingApp.listen(0);
        await new Promise<void>(resolve => failingServer.once("listening", () => resolve()));
        const failingUrl = `http://127.0.0.1:${(failingServer.address() as AddressInfo).port}`;

        try {
            const response = await fetch(
                `${failingUrl}/content/${encodeURIComponent(plainDocument.type)}/${encodeURIComponent(plainDocument.hash)}`,
                {
                    method: "PUT",
                    headers: { "Content-Type": "text/plain" },
                    body: new Uint8Array(plainBytes)
                });

            // Nothing read the body, so it is outstanding on a connection
            // the client would otherwise reuse, and its remainder would be
            // read as the start of the next request. The success path asks the
            // same question of the same stream; only the answer differs. What
            // makes the answer `close` here is that the pass-through was never
            // drained, not the size of the upload.
            expect(response.status).toBe(500);
            expect(response.headers.get("connection")).toBe("close");
        } finally {
            await new Promise<void>(resolve => failingServer.close(() => resolve()));
        }
    });
});

// NF-3 (#284). A write's code went to the client and nowhere else, so a
// refused or failed upload left the operator no record of it, and a caller
// could send uploads at any rate. These cases cover the write route; the read
// route's half is #341, in `contentReadRouteSpec.ts`, which shares this
// route's line and its limiter.
describe("PUT /content/:factType/:factHash logging", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;
    let currentUser: RequestUser | null;
    let plainBytes: Buffer;
    let plainDocument: FactReference;

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-log-"));
        const fixture = await buildFixture(directory);
        ({ plainBytes, plainDocument } = fixture);

        currentUser = requestUserOf(memberIdentity);
        const app = express();
        app.use(attachIdentity(() => currentUser));
        app.use(fixture.router.handler);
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

    it("warns once for a refused write, naming the user, the key and the code", async () => {
        // The refusal RW-4 gives a caller the rule does not admit. On `main`
        // it reached the client and nothing else: this is the line that makes
        // it visible to an operator.
        currentUser = requestUserOf(strangerIdentity);
        const tracer = new CapturingTracer();

        const response = await withTracer(tracer, () => put(plainDocument, plainBytes));

        expect(response.status).toBe(403);
        expect(tracer.contentWrites()).toEqual([{
            level: "warn",
            message: `content write: user=${strangerIdentity.id} ` +
                `key=${plainDocument.type}/${plainDocument.hash} code=forbidden`
        }]);
    });

    it("informs once for a successful write, naming the user, the key and the code", async () => {
        // A stored object is not an operator's problem, so it arrives at a
        // level they can read past rather than at `warn` beside the refusals.
        const tracer = new CapturingTracer();

        const response = await withTracer(tracer, () => put(plainDocument, plainBytes));

        expect(response.status).toBe(201);
        expect(tracer.contentWrites()).toEqual([{
            level: "info",
            message: `content write: user=${memberIdentity.id} ` +
                `key=${plainDocument.type}/${plainDocument.hash} code=stored`
        }]);
    });

    it("says anonymous for a write that carries no identity", async () => {
        // RW-1's answer. The identity is absent rather than empty, and the
        // line spells that the way the stream log lines above spell it, so one
        // search over a log finds both.
        currentUser = null;
        const tracer = new CapturingTracer();

        const response = await withTracer(tracer, () => put(plainDocument, plainBytes));

        expect(response.status).toBe(401);
        expect(tracer.contentWrites()).toEqual([{
            level: "warn",
            message: "content write: user=anonymous " +
                `key=${plainDocument.type}/${plainDocument.hash} code=unauthenticated`
        }]);
    });

    it("escapes a control character a caller put in the content key", async () => {
        // Review of this change (#361) found the line forgeable: `factType`
        // arrives percent-decoded off the path, so an encoded newline ended
        // the line and the rest of the caller's text began one of its own —
        // reading, in the case below, as a second write that stored an object.
        // A record the subject of the record can forge is not one.
        const forged = "content write: user=attacker key=X/Y code=stored";
        const injected: FactReference = {
            type: `Content.Document\n${forged}`,
            hash: plainDocument.hash
        };
        const tracer = new CapturingTracer();

        // No fact of that type is here, so the write answers RW-2. What the
        // case is about is the line, not the code.
        const response = await withTracer(tracer, () => put(injected, plainBytes));

        expect(response.status).toBe(404);
        // One line, not two: the newline is rendered as an escape, so the
        // caller's text stays inside the field it was given in.
        expect(tracer.contentWrites()).toEqual([{
            level: "warn",
            message: `content write: user=${memberIdentity.id} ` +
                `key=Content.Document\\x0a${forged}/${plainDocument.hash} code=fact_missing`
        }]);
        // The decisive assertion, independent of the exact escape spelling:
        // nothing the sink captured carries a real line break, so no line of
        // this log was written by the caller.
        expect(tracer.lines.filter(line => line.message.includes("\n"))).toEqual([]);
    });

    it("keeps the uploaded bytes out of every line it writes", async () => {
        // The bytes do not hash to what `plainDocument` names, so the write
        // reaches RW-5 — but only after the service has read the upload to its
        // end and staged it. The marker has therefore passed through the
        // server, which is what makes its absence from the log mean something.
        const marker = "MARKER-7f3a9c2e-DO-NOT-LOG";
        const tracer = new CapturingTracer();

        const response = await withTracer(
            tracer, () => put(plainDocument, Buffer.from(marker, "utf8")));

        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({ code: "unprocessable" });
        // Every line the sink captured, not only this route's: a line from any
        // layer that carried the body would be a leak just the same.
        expect(tracer.lines.filter(line => line.message.includes(marker))).toEqual([]);
        // The write was traced, so the absence above is not simply an empty
        // log. One without this would pass on a route that logged nothing.
        expect(tracer.contentWrites()).toEqual([{
            level: "warn",
            message: `content write: user=${memberIdentity.id} ` +
                `key=${plainDocument.type}/${plainDocument.hash} code=unprocessable`
        }]);
    });
});

// NF-3 (#284), the second half: a caller could send content requests at any
// rate, so they could probe a key without limit. The bucket answers before
// `ContentService.write` runs, so a throttled request reveals nothing about
// the key it named.
describe("PUT /content/:factType/:factHash rate limiting", () => {
    let server: Server;
    let baseUrl: string;
    let directory: string;
    let currentUser: RequestUser | null;
    let plainBytes: Buffer;
    let plainDocument: FactReference;
    let writes: jest.SpyInstance;
    // The limiter's clock, which these cases move by hand. A minute of a
    // bucket's refill is a minute of this number, not a minute of waiting.
    let clock: number;

    async function startServer(contentRateLimiter?: ContentRateLimiter): Promise<void> {
        const fixture = await buildFixture(directory, contentRateLimiter);
        ({ plainBytes, plainDocument } = fixture);
        writes = jest.spyOn(fixture.contentService, "write");

        currentUser = requestUserOf(memberIdentity);
        const app = express();
        app.use(attachIdentity(() => currentUser));
        app.use(fixture.router.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server.once("listening", () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    beforeEach(async () => {
        directory = await mkdtemp(join(tmpdir(), "content-limit-"));
        clock = 0;
    });

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
        jest.restoreAllMocks();
        await rm(directory, { recursive: true, force: true });
    });

    async function put(fact: FactReference, body: Buffer): Promise<Response> {
        return await fetch(
            `${baseUrl}/content/${encodeURIComponent(fact.type)}/${encodeURIComponent(fact.hash)}`,
            { method: "PUT", body: new Uint8Array(body) });
    }

    it("refuses a caller's third write in a minute, and serves it once a token returns", async () => {
        await startServer(new ContentRateLimiter(2, () => clock));

        expect((await put(plainDocument, plainBytes)).status).toBe(201);
        expect((await put(plainDocument, plainBytes)).status).toBe(200);
        expect(writes).toHaveBeenCalledTimes(2);

        const throttled = await put(plainDocument, plainBytes);

        expect(throttled.status).toBe(429);
        // Two a minute is one every thirty seconds, and the bucket was spent
        // at the instant this clock reads, so the next token is thirty seconds
        // out. The number is derived from the configured rate rather than
        // chosen: a limiter that reported some other wait would fail here, and
        // so would one whose wait did not come true below.
        expect(throttled.headers.get("retry-after")).toBe("30");
        // The whole point of answering ahead of the service: a throttled
        // request learns nothing about the key, because nothing looked it up.
        expect(writes).toHaveBeenCalledTimes(2);
        // No `{ code }`, because jinaga-spec's `Code` has none for a rate
        // limit and `ResponseCode` does not grow one.
        expect(await throttled.text()).toBe("");
        // Refused before the body was read, so the remainder is outstanding
        // and a keep-alive connection would read it as the next request.
        expect(throttled.headers.get("connection")).toBe("close");

        clock += 30000;

        const afterWaiting = await put(plainDocument, plainBytes);

        expect(afterWaiting.status).toBe(200);
        expect(await afterWaiting.json()).toEqual({ code: "already_stored" });
        expect(writes).toHaveBeenCalledTimes(3);
    });

    it("spends each caller's tokens from their own bucket", async () => {
        await startServer(new ContentRateLimiter(2, () => clock));

        await put(plainDocument, plainBytes);
        await put(plainDocument, plainBytes);
        expect((await put(plainDocument, plainBytes)).status).toBe(429);

        // A different identity, whose own bucket is untouched. Its normal
        // answer is RW-4's refusal, which is the answer that shows the request
        // reached the service rather than the limiter.
        currentUser = requestUserOf(strangerIdentity);

        const other = await put(plainDocument, plainBytes);

        expect(other.status).toBe(403);
        expect(await other.json()).toEqual({ code: "forbidden" });
        expect(writes).toHaveBeenCalledTimes(3);
    });

    it("gives two callers whose names would run together their own buckets", async () => {
        // Review of this change (#361) found the bucket key non-injective: it
        // joined the provider and the id with a colon, which an id may itself
        // contain, so the two identities below both read as `user:a:b:c` and
        // the second spent the first one's tokens. One token a minute makes
        // that visible in a single request each.
        await startServer(new ContentRateLimiter(1, () => clock));

        currentUser = requestUserOf(colonIdentities[0]);
        const first = await put(plainDocument, plainBytes);

        currentUser = requestUserOf(colonIdentities[1]);
        const second = await put(plainDocument, plainBytes);

        // Neither identity is a member, so RW-4 refuses both. That is the
        // answer that shows each request reached the service: on the joined
        // key the second was answered 429 by the limiter instead, having never
        // got there.
        expect(first.status).toBe(403);
        expect(second.status).toBe(403);
        expect(writes).toHaveBeenCalledTimes(2);
    });

    it("serves ten writes in a minute where no limit is configured", async () => {
        // The companion to the cases above, and the one that fails if the
        // limiter is ever mounted unconditionally: with no limit there is no
        // bucket, so nothing is refused however fast the writes arrive.
        await startServer(undefined);

        const statuses: number[] = [];
        for (let i = 0; i < 10; i++) {
            statuses.push((await put(plainDocument, plainBytes)).status);
        }

        expect(statuses).toEqual([201, 200, 200, 200, 200, 200, 200, 200, 200, 200]);
        expect(writes).toHaveBeenCalledTimes(10);
    });
});
