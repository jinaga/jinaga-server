import express from "express";
import { Server } from "http";
import { AddressInfo } from "net";

import {
    AuthorizationRules,
    buildModel,
    dehydrateFact,
    DistributionRules,
    FactManager,
    FeedCache,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    User
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { authenticationChallenge } from "../../src/http/authentication-challenge";
import { HttpRouter, RequestUser } from "../../src/http/router";
import { JinagaServer } from "../../src/jinaga-server";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// Issue #324. An anonymous reader that a rule's shape admits but whose user
// query never names lacks a token, which is a different refusal from one no
// token could lift: jinaga-spec#118 answers it 401 with a challenge, where this
// server used to answer 403. And no 401 it sent carried `WWW-Authenticate` at
// all, which RFC 9110 §15.5.2 requires and RFC 6750 §3 requires a parameter on.
//
// The store and rule are the shape of jinaga-spec's `anonymous-not-shared`
// vector, which `test/content/factReadVectorsSpec.ts` replays against the
// authorization layer. What is asserted here is the answer a client receives
// over HTTP: the status, the challenge, and which refusals carry neither.

class Group {
    public static Type = "ac.Group" as const;
    public type = Group.Type;
    constructor(public identifier: string) { }
}

class Member {
    public static Type = "ac.Member" as const;
    public type = Member.Type;
    constructor(public group: Group, public user: User) { }
}

class Document {
    public static Type = "ac.Document" as const;
    public type = Document.Type;
    constructor(public group: Group, public identifier: string) { }
}

const model = buildModel(b => b
    .type(User)
    .type(Group)
    .type(Member, m => m
        .predecessor("group", Group)
        .predecessor("user", User))
    .type(Document, d => d.predecessor("group", Group))
);

/** A group's documents, shared with the group's members through a user query. */
const sharedWithMembers = DistributionRules.loadFromDescription(`distribution {
    share (g: ${Group.Type}) {
        d: ${Document.Type} [
            d->group: ${Group.Type} = g
        ]
    } => d
    with (g: ${Group.Type}) {
        m: ${Member.Type} [
            m->group: ${Group.Type} = g
        ]
        u: Jinaga.User [
            u = m->user: Jinaga.User
        ]
    } => u
}
`);

/** The same documents, shared with everyone, which admits an anonymous reader. */
const sharedWithEveryone = DistributionRules.loadFromDescription(`distribution {
    share (g: ${Group.Type}) {
        d: ${Document.Type} [
            d->group: ${Group.Type} = g
        ]
    } => d
    with everyone
}
`);

const aliceIdentity = { provider: "mock", id: "alice" };
const eveIdentity = { provider: "mock", id: "eve" };

function requestUserFor(identity: { provider: string; id: string }): RequestUser {
    return { provider: identity.provider, id: identity.id, profile: {} as any };
}

/**
 * A router over a store holding one group, one document in it, and Alice's
 * membership. Eve is a user the rule's user query never names.
 */
async function harnessOf(
    distributionRules: DistributionRules,
    authenticationRealm?: string,
    resourceMetadataUrl?: string
) {
    const storage = new MemoryStore();
    const keystore = new MemoryKeystore();
    const alice = new User((await keystore.getOrCreateUserFact(aliceIdentity)).fields.publicKey);
    await keystore.getOrCreateUserFact(eveIdentity);

    const factManager = new FactManager(
        new PassThroughFork(storage),
        new ObservableSource(storage),
        storage,
        new NetworkNoOp(),
        []);

    const authorizationRules = new AuthorizationRules(model)
        .any(User)
        .any(Group)
        .any(Member)
        .any(Document);
    const authorization = new AuthorizationKeystore(
        factManager, storage, keystore, authorizationRules, distributionRules);
    const router = new HttpRouter(
        factManager, authorization, new FeedCache(), "*", {}, undefined, undefined,
        undefined, undefined, authenticationRealm, resourceMetadataUrl);

    const group = new Group("A");
    const document = new Document(group, "10");
    for (const fact of [document, new Member(group, alice)]) {
        await factManager.save(dehydrateFact(fact).map(f => ({ fact: f, signatures: [] })));
    }
    const groupHash = dehydrateFact(group).find(f => f.type === Group.Type)!.hash;

    return { router, groupHash };
}

/** The read of the group's documents, which the rule's share specification is. */
function documentsOf(groupHash: string): string {
    return `let g: ${Group.Type} = #${groupHash}\n` +
        `(g: ${Group.Type}) {\n` +
        `    d: ${Document.Type} [\n` +
        `        d->group: ${Group.Type} = g\n` +
        `    ]\n` +
        `} => d`;
}

/**
 * The group's members, which no rule shares at all. The engine refuses it as
 * `no-matching-rule`: a refusal of the request's shape, which is the same for
 * every reader.
 */
function membersOf(groupHash: string): string {
    return `let g: ${Group.Type} = #${groupHash}\n` +
        `(g: ${Group.Type}) {\n` +
        `    m: ${Member.Type} [\n` +
        `        m->group: ${Group.Type} = g\n` +
        `    ]\n` +
        `} => m`;
}

describe("the challenge on a 401 (#324)", () => {
    let server: Server | undefined;
    let baseUrl: string;
    let currentUser: RequestUser | null;

    async function listen(router: HttpRouter) {
        currentUser = null;
        const app = express();
        app.use((req, _res, next) => {
            if (currentUser) {
                (req as any).user = currentUser;
            }
            next();
        });
        // `/read` takes text and `/load` JSON, so both parsers are mounted:
        // without one the route answers 400 for the parser rather than for
        // anything this file is about.
        app.use(express.json());
        app.use(express.text());
        app.use(router.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server!.once("listening", () => resolve()));
        baseUrl = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
    }

    afterEach(async () => {
        if (server) {
            const listening = server;
            server = undefined;
            await new Promise<void>(resolve => listening.close(() => resolve()));
        }
    });

    function read(specification: string) {
        return fetch(`${baseUrl}/read`, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: specification
        });
    }

    // Criterion 1. Red on `main`, which answers 403: the engine's
    // `not-authenticated` code was discarded before the router saw it.
    it("answers an anonymous read no rule names with 401 and the challenge", async () => {
        const { router, groupHash } = await harnessOf(sharedWithMembers);
        await listen(router);

        const response = await read(documentsOf(groupHash));

        expect(response.status).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe('Bearer realm="jinaga"');
    });

    // Criterion 2. A named reader the rule's user query does not name is
    // refused for who they are, and no other token would help, so the answer
    // asks for none.
    it("answers a named reader no rule names with 403 and no challenge", async () => {
        const { router, groupHash } = await harnessOf(sharedWithMembers);
        await listen(router);
        currentUser = requestUserFor(eveIdentity);

        const response = await read(documentsOf(groupHash));

        expect(response.status).toBe(403);
        expect(response.headers.get("www-authenticate")).toBeNull();
    });

    // Criterion 3. The refusal is of the reader, not of the endpoint: a rule
    // that admits everyone still serves an anonymous read.
    it("serves an anonymous read a rule shares with everyone", async () => {
        const { router, groupHash } = await harnessOf(sharedWithEveryone);
        await listen(router);

        const response = await read(documentsOf(groupHash));

        expect(response.status).toBe(200);
        expect(response.headers.get("www-authenticate")).toBeNull();
    });

    // Criterion 4. A refusal of the request's shape is the same for every
    // reader and no token lifts it, so an anonymous caller gets 403 too.
    it("answers an anonymous read no rule's shape matches with 403", async () => {
        const { router, groupHash } = await harnessOf(sharedWithMembers);
        await listen(router);

        const response = await read(membersOf(groupHash));

        expect(response.status).toBe(403);
        expect(response.headers.get("www-authenticate")).toBeNull();
    });

    // Criterion 5. Red on `main`, where `GET /login` answered
    // `res.sendStatus(401)` and carried no header.
    it("carries the challenge on the 401 from a request with no token to /login", async () => {
        const { router } = await harnessOf(sharedWithMembers);
        await listen(router);

        const response = await fetch(`${baseUrl}/login`);

        expect(response.status).toBe(401);
        expect(response.headers.get("www-authenticate")).toBe('Bearer realm="jinaga"');
    });

    // Criterion 6. Both settings reach the same challenge, and the header is
    // built from them rather than spelled per route.
    it("names the configured realm and metadata document in every challenge", async () => {
        const { router, groupHash } = await harnessOf(
            sharedWithMembers,
            "example",
            "https://replicator.example/.well-known/oauth-protected-resource");
        await listen(router);
        const challenge = 'Bearer realm="example", '
            + 'resource_metadata="https://replicator.example/.well-known/oauth-protected-resource"';

        const refusedRead = await read(documentsOf(groupHash));
        const refusedLogin = await fetch(`${baseUrl}/login`);

        expect(refusedRead.status).toBe(401);
        expect(refusedRead.headers.get("www-authenticate")).toBe(challenge);
        expect(refusedLogin.status).toBe(401);
        expect(refusedLogin.headers.get("www-authenticate")).toBe(challenge);
    });

    // Criterion 7, over the refusals this suite can reach: a 400, a 403 and a
    // 404 all answer without a challenge, because none of them is waiting on a
    // token.
    it("carries no challenge on any refusal that is not a 401", async () => {
        const { router, groupHash } = await harnessOf(sharedWithMembers);
        await listen(router);

        const responses = [
            await read("this is not a specification"),
            await read(membersOf(groupHash)),
            await fetch(`${baseUrl}/feeds/unknownhash`)
        ];

        expect(responses.map(response => response.status)).toEqual([400, 403, 404]);
        for (const response of responses) {
            expect(response.headers.get("www-authenticate")).toBeNull();
        }
    });
});

describe("the challenge a deployment configures", () => {
    // The default is read back out of the builder rather than written here a
    // second time, so the two cannot disagree.
    it("names the default realm where the deployment names none", () => {
        expect(authenticationChallenge()).toBe('Bearer realm="jinaga"');
    });

    it("adds the metadata document only where the deployment publishes one", () => {
        expect(authenticationChallenge("example")).toBe('Bearer realm="example"');
        expect(authenticationChallenge("example", "https://replicator.example/md")).toBe(
            'Bearer realm="example", resource_metadata="https://replicator.example/md"');
    });

    // RFC 9110 §5.6.4 escapes these two with a quoted-pair, so a realm holding
    // one still produces a header a client can parse.
    it("escapes a quote and a backslash in a value", () => {
        expect(authenticationChallenge('a"b\\c')).toBe('Bearer realm="a\\"b\\\\c"');
    });

    // A character outside `qdtext` has no spelling in a quoted-string, so there
    // is no challenge to send and the server says so where every other startup
    // check does. Node screens a header value against the same grammar, so an
    // unscreened one would make the first 401 fail instead.
    it.each([
        ["a control character in the realm", "bad\nrealm", undefined],
        ["a NUL in the metadata URL", "jinaga", "https://replicator.example/\u0000"],
        ["a character above U+00FF in the realm", "re\u0101lm", undefined],
        ["an emoji in the metadata URL", "jinaga", "https://replicator.example/\u{1F600}"]
    ])("refuses %s, at startup", (_name, realm, url) => {
        expect(() => authenticationChallenge(realm, url)).toThrow(RangeError);
        expect(() => JinagaServer.create({
            authenticationRealm: realm,
            resourceMetadataUrl: url
        })).toThrow(RangeError);
    });

    // obs-text is inside the grammar, and Node accepts it in a header value, so
    // a realm holding one is configuration rather than an error.
    it("accepts obs-text, which the grammar admits", () => {
        expect(authenticationChallenge("caf\u00e9")).toBe('Bearer realm="caf\u00e9"');
    });

    // The refusal names the character, so an operator can find it in a value
    // whose offending byte is invisible in their console.
    it("names the character it could not quote", () => {
        expect(() => authenticationChallenge("re\u0101lm"))
            .toThrow(/U\+0101/);
    });
});
