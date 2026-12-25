import { generateKeyPairSync } from "crypto";
import express from "express";
import { AddressInfo } from "net";
import { Server } from "http";

import {
    Authorization,
    AuthorizationRules,
    buildModel,
    dehydrateFact,
    DistributionRules,
    FactEnvelope,
    FactManager,
    FactReference,
    FactRecord,
    FeedCache,
    generateKeyPair,
    GraphSerializer,
    Invalid,
    KeyPair,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    PredecessorNotResolvedError,
    signFacts,
    User
} from "jinaga";

import { AuthorizationKeystore, CreationAuthorizer, SubscriptionAuthorizer } from "../../src/authorization/authorization-keystore";
import { HttpRouter, RequestUser } from "../../src/http/router";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

class Workspace {
    static Type = "ErrorStatus.Workspace" as const;
    public type = Workspace.Type;
    constructor(public owner: User, public identifier: string) { }
}

class Application {
    static Type = "ErrorStatus.Application" as const;
    public type = Application.Type;
    constructor(public workspace: Workspace, public name: string) { }
}

const model = buildModel(b => b
    .type(User)
    .type(Workspace, w => w.predecessor("owner", User))
    .type(Application, a => a.predecessor("workspace", Workspace))
);

const ownerIdentity = { provider: "mock", id: "owner" };

const requestUser: RequestUser = {
    provider: ownerIdentity.provider,
    id: ownerIdentity.id,
    profile: {} as any
};

async function createHarness() {
    const store = new MemoryStore();
    const keystore = new MemoryKeystore();
    const ownerFact = await keystore.getOrCreateUserFact(ownerIdentity);
    const owner = new User(ownerFact.fields.publicKey);

    const factManager = new FactManager(
        new PassThroughFork(store),
        new ObservableSource(store),
        store,
        new NetworkNoOp(),
        []
    );

    const authorizationRules = new AuthorizationRules(model)
        .any(User.Type)
        .any(Workspace.Type)
        .type(Application, app => app.workspace.owner);
    const authorization = new AuthorizationKeystore(
        factManager, store, keystore, authorizationRules, new DistributionRules([]));
    const router = new HttpRouter(factManager, authorization, new FeedCache(), "*");

    return { store, authorization, router, owner };
}

// A batch holding a successor whose predecessors are in neither the batch nor
// storage. jinaga's AuthorizationEngine detects this in its topological sort
// and reports it as a plain Error.
function unclosedBatch(owner: User): FactEnvelope[] {
    const records = dehydrateFact(new Application(new Workspace(owner, "workspace-1"), "application-1"));
    return records
        .filter(fact => fact.type === Application.Type)
        .map(fact => ({ fact, signatures: [] }));
}

function graphSourceOf(envelopes: FactEnvelope[]) {
    return {
        read: async (onEnvelopes: (envelopes: FactEnvelope[]) => Promise<void>) => {
            await onEnvelopes(envelopes);
        }
    };
}

// A router whose only job is to reject the authorization call with a chosen
// error, so the translation can be exercised for a route whose input grammar
// cannot provoke the error on its own.
function createRouterWithFailingSave(error: Error): HttpRouter {
    const store = new MemoryStore();
    const factManager = new FactManager(
        new PassThroughFork(store), new ObservableSource(store), store, new NetworkNoOp(), []);
    const keystore = new MemoryKeystore();
    const authorization = {
        getOrCreateUserFact: (identity: any) => keystore.getOrCreateUserFact(identity),
        save: () => Promise.reject(error)
    } as unknown as Authorization & SubscriptionAuthorizer & CreationAuthorizer;
    return new HttpRouter(factManager, authorization, new FeedCache(), "*");
}

async function captureError(action: () => Promise<unknown>): Promise<any> {
    try {
        await action();
    } catch (error) {
        return error;
    }
    throw new Error("Expected the operation to fail, but it succeeded.");
}

// Issue #182 findings 1 and 2. These drive the real AuthorizationEngine rather
// than a hand-written message, so the classification is pinned to what jinaga
// actually throws. That mattered concretely: the original version of this
// translation matched the engine's prose, and 6.11.3 reworded it one release
// later — these tests failed rather than letting the 400 regress to a 500 in
// production. The unresolved-predecessor path is now an instanceof check on
// the typed error jinaga.js#234 introduced.
describe("save authorization error translation", () => {
    it("reports an unresolved predecessor from the real engine as a typed error", async () => {
        const { authorization, owner } = await createHarness();

        const error = await captureError(() =>
            authorization.save(ownerIdentity, unclosedBatch(owner)));

        // The untranslated baseline: still not an Invalid, so handleError alone
        // would map it to 500 — but now it carries the structured detail the
        // translation reads instead of parsing prose.
        expect(error).toBeInstanceOf(PredecessorNotResolvedError);
        expect(error).not.toBeInstanceOf(Invalid);
        expect(error.missingPredecessors.map((r: FactReference) => r.type)).toContain(Workspace.Type);
        expect(error.unresolvedFacts.map((r: FactReference) => r.type)).toContain(Application.Type);
    });

    it("translates the unresolved predecessor to Invalid on /save", async () => {
        const { router, owner } = await createHarness();

        const error = await captureError(() =>
            (router as any).save(requestUser, graphSourceOf(unclosedBatch(owner))));

        expect(error).toBeInstanceOf(Invalid);
        // Names the predecessor that is actually missing — the structured
        // fields make this possible, where the prose match could only report
        // the successors that failed to sort.
        expect(error.message).toContain(Workspace.Type);
        expect(error.message).toContain("was not found in storage and was not included in the request");
    });

    it("translates the unresolved predecessor to Invalid on /write", async () => {
        // The declaration grammar /write accepts cannot express a dangling
        // predecessor, so the engine error is captured from the reachable
        // /save path and replayed here. The route still needs the translation:
        // it makes the same authorization call, and this keeps both routes
        // reading one upstream error type.
        const { authorization, owner } = await createHarness();
        const engineError = await captureError(() =>
            authorization.save(ownerIdentity, unclosedBatch(owner)));

        const router = createRouterWithFailingSave(engineError);
        const declaration =
            `let workspace: ${Workspace.Type} = { owner: me, identifier: "workspace-1" }\n` +
            `let application: ${Application.Type} = { workspace: workspace, name: "application-1" }\n`;

        const error = await captureError(() => (router as any).write(requestUser, declaration));

        expect(error).toBeInstanceOf(Invalid);
        expect(error.message).toContain("was not found in storage and was not included in the request");
    });

    it("still translates the authorization-rule shape fixed by issue #175", async () => {
        const router = createRouterWithFailingSave(
            new Error("The fact ErrorStatus.Workspace:abc123 is not defined."));

        const error = await captureError(() =>
            (router as any).save(requestUser, graphSourceOf([])));

        expect(error).toBeInstanceOf(Invalid);
        expect(error.message).toContain("ErrorStatus.Workspace:abc123 is required to authorize this save");
    });
});

// Issue #182 findings 3 and 4, exercised over real HTTP so the assertions are
// on the status line a client actually receives.
describe("HTTP status mapping", () => {
    let server: Server;
    let baseUrl: string;

    async function listen(app: express.Express) {
        server = app.listen(0);
        await new Promise<void>(resolve => server.once("listening", () => resolve()));
        const port = (server.address() as AddressInfo).port;
        baseUrl = `http://127.0.0.1:${port}`;
    }

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    describe("with no body parser registered", () => {
        beforeEach(async () => {
            const { router } = await createHarness();
            const app = express();
            app.use(router.handler);
            await listen(app);
        });

        // Each of these parses the body synchronously in the handler. Express
        // used to hand the throw to its default error handler, reporting the
        // client's malformed request as a 500.
        it.each([
            ["/write", "text/plain"],
            ["/read", "text/plain"],
            ["/feeds", "text/plain"],
            ["/load", "application/json"]
        ])("answers 400 for %s when the body cannot be read", async (path, contentType) => {
            const response = await fetch(`${baseUrl}${path}`, {
                method: "POST",
                headers: { "Content-Type": contentType },
                body: contentType === "application/json" ? "{}" : "anything"
            });

            expect(response.status).toBe(400);
        });

        // The text/plain-only routes name the parser the caller is missing,
        // rather than falling back to parseString's generic content-type
        // message.
        it.each(["/write", "/read"])("names express.text() in the 400 body for %s", async (path) => {
            const response = await fetch(`${baseUrl}${path}`, {
                method: "POST",
                headers: { "Content-Type": "text/plain" },
                body: "anything"
            });

            expect(await response.text()).toContain("express.text()");
        });

        // Saying what arrived tells the caller which end is misconfigured.
        it("names the Content-Type that was received", async () => {
            const response = await fetch(`${baseUrl}/write`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: "{}"
            });

            expect(await response.text()).toContain("Received Content-Type: application/json");
        });

        it("says so when no Content-Type was received", async () => {
            const response = await fetch(`${baseUrl}/write`, {
                method: "POST",
                body: new Blob(["anything"])
            });

            expect(await response.text()).toContain("No Content-Type header was received");
        });

        // The echoed Content-Type is client-supplied, so it must not be able to
        // carry markup into the body.
        it("neutralizes markup in the echoed Content-Type", async () => {
            const response = await fetch(`${baseUrl}/write`, {
                method: "POST",
                headers: { "Content-Type": "text/plain<script>alert(1)</script>" },
                body: "anything"
            });
            const body = await response.text();

            expect(response.status).toBe(400);
            expect(body).not.toContain("<script>");
            expect(body).toContain("&lt;script&gt;");
        });

        it("caps the length of the echoed Content-Type", async () => {
            const response = await fetch(`${baseUrl}/write`, {
                method: "POST",
                headers: { "Content-Type": `text/plain;padding=${"x".repeat(500)}` },
                body: "anything"
            });
            const body = await response.text();

            expect(response.status).toBe(400);
            expect(body).toContain("…");
            expect(body.length).toBeLessThan(300);
        });

        it("marks error responses nosniff", async () => {
            const response = await fetch(`${baseUrl}/write`, {
                method: "POST",
                headers: { "Content-Type": "text/plain" },
                body: "anything"
            });

            expect(response.status).toBe(400);
            expect(response.headers.get("x-content-type-options")).toBe("nosniff");
        });
    });

    it("answers 500 without echoing the internal error message", async () => {
        const store = new MemoryStore();
        const factManager = new FactManager(
            new PassThroughFork(store), new ObservableSource(store), store, new NetworkNoOp(), []);
        const secret = "connection to postgres://internal-host:5432 refused";
        const failingAuthorization = {
            load: () => Promise.reject(new Error(secret))
        } as unknown as Authorization & SubscriptionAuthorizer & CreationAuthorizer;
        const router = new HttpRouter(factManager, failingAuthorization, new FeedCache(), "*");

        const app = express();
        app.use(express.json());
        app.use(router.handler);
        await listen(app);

        const response = await fetch(`${baseUrl}/load`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ references: [] })
        });
        const body = await response.text();

        expect(response.status).toBe(500);
        expect(body).toBe("Internal server error");
        expect(body).not.toContain("internal-host");
        // A plain-text body labelled text/html invites a browser to render it.
        expect(response.headers.get("content-type")).toContain("text/plain");
        expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    });

    it("answers 404 with a distinguishable body for a feed route miss", async () => {
        const { router } = await createHarness();
        const app = express();
        app.use(router.handler);
        await listen(app);

        // A hash the feed cache has never seen resolves to FeedNotFound, which
        // is a different 404 from the route miss below.
        const cacheMiss = await fetch(`${baseUrl}/feeds/unknownhash`);
        expect(cacheMiss.status).toBe(404);
        expect(await cacheMiss.text()).toBe("feed_not_found");
    });
});

// Issue #355. A fact's signature is part of the content being saved, not a
// credential for the request: whether it verifies depends only on the bytes
// sent, so no token and no change of state could make the request succeed.
// `save` used to throw `Forbidden` for it, which `handleError` maps to 403 —
// the same status this server sends when the authorization rules refuse a
// fact. One status stood for two different refusals (Constitution, Article 4).
//
// The adversary here holds everything a real client would: it is authenticated
// as the owner, it sends a fact type the authorization rules let anyone write,
// its predecessor chain is closed, and it signs with a key pair it generated
// itself. The only thing withheld is a signature that verifies over these
// bytes — the signature it attaches is a genuine RSA signature by its own key,
// made over a different fact. The second case proves that is the only
// difference: the same batch, signed over itself by the same key pair, saves.
describe("POST /save with a fact whose signature does not verify", () => {
    let server: Server;
    let baseUrl: string;

    afterEach(async () => {
        if (server) {
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    async function listenAs(router: HttpRouter, user: RequestUser) {
        const app = express();
        app.use((req, _res, next) => {
            (req as any).user = user;
            next();
        });
        app.use(router.handler);
        server = app.listen(0);
        await new Promise<void>(resolve => server.once("listening", () => resolve()));
        baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    function serializeEnvelopes(envelopes: FactEnvelope[]): string {
        const chunks: string[] = [];
        new GraphSerializer(chunk => chunks.push(chunk)).serialize(envelopes);
        return chunks.join("");
    }

    function postGraph(body: string) {
        return fetch(`${baseUrl}/save`, {
            method: "POST",
            headers: { "Content-Type": "application/x-jinaga-graph-v1" },
            body
        });
    }

    // The batch the client sends: the owner's User fact and a Workspace whose
    // type the rules let anyone write, with `sign` deciding what the Workspace
    // envelope's signature is made over.
    function batch(owner: User, keyPair: KeyPair, signedFact: FactRecord | null) {
        const records = dehydrateFact(new Workspace(owner, "workspace-1"));
        const workspace = records.find(fact => fact.type === Workspace.Type)!;
        const signatures = signedFact === null
            ? []
            : signFacts(keyPair, [signedFact])[0].signatures;
        return {
            workspace,
            envelopes: records.map(fact => ({
                fact,
                signatures: fact === workspace ? signatures : []
            }))
        };
    }

    it("answers 400 and stores nothing", async () => {
        const { store, router, owner } = await createHarness();
        await listenAs(router, requestUser);

        // A real signature by a real key, over a fact other than the one it
        // travels with. It parses, it decodes, and it does not verify.
        const otherFact = dehydrateFact(new Workspace(owner, "workspace-2"))
            .find(fact => fact.type === Workspace.Type)!;
        const keyPair = generateKeyPair();
        const { workspace, envelopes } = batch(owner, keyPair, otherFact);

        const response = await postGraph(serializeEnvelopes(envelopes));

        expect(response.status).toBe(400);
        expect(await response.text()).toBe("The signatures on the facts are invalid.");
        // Nothing in the batch is stored, the predecessor included.
        const stored = await store.whichExist(envelopes.map(envelope => ({
            type: envelope.fact.type,
            hash: envelope.fact.hash
        })));
        expect(stored).toEqual([]);
        expect(await store.whichExist([{ type: Workspace.Type, hash: workspace.hash }])).toEqual([]);
    });

    // The signature is genuine and made over this very fact, so the batch
    // differs from the one that saves below only in the public key it names.
    // A key that cannot be read has signed nothing, and no retry changes that,
    // so the answer has to be a refusal: a client retries a 5xx.
    it.each([
        ["is not PEM", () => "not a pem"],
        ["is a P-256 key", () => generateKeyPairSync("ec", { namedCurve: "P-256" })
            .publicKey.export({ type: "spki", format: "pem" }).toString()]
    ])("answers 400 and stores nothing when the public key %s", async (_description, createPublicKey) => {
        const { store, router, owner } = await createHarness();
        await listenAs(router, requestUser);

        const keyPair = generateKeyPair();
        const unsigned = batch(owner, keyPair, null);
        const signed = batch(owner, keyPair, unsigned.workspace);
        const publicKey = createPublicKey();
        const envelopes = signed.envelopes.map(envelope => ({
            ...envelope,
            signatures: envelope.signatures.map(signature => ({ ...signature, publicKey }))
        }));

        const response = await postGraph(serializeEnvelopes(envelopes));

        expect(response.status).toBe(400);
        expect(await response.text()).toBe("The signatures on the facts are invalid.");
        expect(await store.whichExist(envelopes.map(envelope => ({
            type: envelope.fact.type,
            hash: envelope.fact.hash
        })))).toEqual([]);
    });

    // Criterion 2. The issue reports this as already covered, and at the
    // router method level it is: `batchSuccessorAuthSpec.ts` asserts the
    // `Forbidden` the rules produce. Nothing asserted the status line, so
    // nothing held the two refusals apart where a client sees them — which is
    // the whole of what this change is for. Same route, same harness, the
    // other cause.
    it("still answers 403 for a fact the authorization rules refuse", async () => {
        const { store, router } = await createHarness();
        await listenAs(router, requestUser);

        // An Application under a Workspace owned by someone else. The rule for
        // Application names `workspace.owner`, so the authenticated owner of
        // this request is not the writer it admits.
        const stranger = new User("stranger-public-key");
        const records = dehydrateFact(new Application(new Workspace(stranger, "workspace-3"), "application-1"));
        const application = records.find(fact => fact.type === Application.Type)!;

        const response = await postGraph(serializeEnvelopes(
            records.map(fact => ({ fact, signatures: [] }))));

        expect(response.status).toBe(403);
        // The rules' own refusal, not some other 403 on the way in.
        expect(await response.text()).toBe(`Rejected 1 fact of type ${Application.Type}.`);
        expect(await store.whichExist([{ type: Application.Type, hash: application.hash }]))
            .toEqual([]);
    });

    it("saves the same batch when the signature verifies", async () => {
        const { store, router, owner } = await createHarness();
        await listenAs(router, requestUser);

        const keyPair = generateKeyPair();
        const unsigned = batch(owner, keyPair, null);
        const { workspace, envelopes } = batch(owner, keyPair, unsigned.workspace);

        const response = await postGraph(serializeEnvelopes(envelopes));

        expect(response.status).toBe(201);
        expect(await store.whichExist([{ type: Workspace.Type, hash: workspace.hash }]))
            .toEqual([{ type: Workspace.Type, hash: workspace.hash }]);
    });
});
