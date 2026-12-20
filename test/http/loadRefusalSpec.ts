import express from "express";
import { Server } from "http";
import { AddressInfo } from "net";

import {
    AuthorizationRules,
    buildModel,
    dehydrateFact,
    DistributionRules,
    FactManager,
    FactReference,
    FeedCache,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    User
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { HttpRouter, RequestUser } from "../../src/http/router";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// `POST /load` serves only what a feed already served to the same reader,
// which `DistributedFactCache` records. When a requested reference is not in
// that record, `AuthorizationKeystore.load` refuses the whole request.
//
// Issue #356: the refusal is a 403, and the 403 is right — no token and no
// change of state makes the request succeed, because the record is kept per
// reader and a different identity was not served these facts either. But the body
// read "Unauthorized", the reason phrase of 401, which asks the client to
// authenticate. jinaga.js surfaces that body as `ForbiddenError.forbiddenReason`,
// so the word reached applications as the reason a read was refused.
//
// These drive the real router over real HTTP, because the body is the
// contract: it is what a client reads, not an internal message.

class Group {
    public static Type = "load.Group" as const;
    public type = Group.Type;
    constructor(public identifier: string) { }
}

class Member {
    public static Type = "load.Member" as const;
    public type = Member.Type;
    constructor(public group: Group, public user: User) { }
}

class Document {
    public static Type = "load.Document" as const;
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

// A group's documents are shared with the group's members.
const distributionRules = DistributionRules.loadFromDescription(`distribution {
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

const aliceIdentity = { provider: "mock", id: "alice" };

function requestUserFor(identity: { provider: string; id: string }): RequestUser {
    return { provider: identity.provider, id: identity.id, profile: {} as any };
}

function referenceOf(fact: {}, type: string): FactReference {
    return dehydrateFact(fact).find(f => f.type === type)!;
}

describe("POST /load when a feed has not served the fact", () => {
    let server: Server;
    let baseUrl: string;
    let currentUser: RequestUser | null;
    let group: Group;
    let document: Document;
    let documentRef: FactReference;

    beforeEach(async () => {
        const storage = new MemoryStore();
        const keystore = new MemoryKeystore();
        const alice = new User((await keystore.getOrCreateUserFact(aliceIdentity)).fields.publicKey);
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
        const router = new HttpRouter(factManager, authorization, new FeedCache(), "*");

        group = new Group("A");
        document = new Document(group, "10");
        // The facts are in the store, and Alice is a member, so the rules
        // would share the document with her. Only the feed-served record is
        // missing, which is what each refusal below is about.
        for (const fact of [new Member(group, alice), document]) {
            await factManager.save(dehydrateFact(fact).map(f => ({ fact: f, signatures: [] })));
        }
        documentRef = referenceOf(document, Document.Type);

        currentUser = null;
        const app = express();
        app.use(express.json());
        app.use(express.text());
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
    });

    function load(references: FactReference[]) {
        return fetch(`${baseUrl}/load`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Accept": "application/json"
            },
            body: JSON.stringify({ references })
        });
    }

    async function feedPage(specification: string): Promise<string[]> {
        const feeds = await fetch(`${baseUrl}/feeds`, {
            method: "POST",
            headers: {
                "Content-Type": "text/plain",
                "Accept": "application/json"
            },
            body: specification
        });
        expect(feeds.status).toBe(200);
        const hashes: string[] = (await feeds.json() as any).feeds;
        expect(hashes.length).toBeGreaterThan(0);
        const served: string[] = [];
        for (const hash of hashes) {
            const page = await fetch(`${baseUrl}/feeds/${hash}`, {
                headers: { "Accept": "application/json" }
            });
            expect(page.status).toBe(200);
            const body = await page.json() as any;
            served.push(...body.references.map((r: FactReference) => r.hash));
        }
        return served;
    }

    function documentsOfGroup(): string {
        return `let g: ${Group.Type} = #${referenceOf(group, Group.Type).hash}\n` +
            `(g: ${Group.Type}) {\n` +
            `    d: ${Document.Type} [\n` +
            `        d->group: ${Group.Type} = g\n` +
            `    ]\n` +
            `} => d`;
    }

    // Criterion 1. The reader is a user the distribution rules would admit:
    // she is a member of the group whose documents the rule shares, and the
    // document is in the store. The one thing she does not hold is a feed
    // page that named it, which is the whole of what `/load` checks.
    it("refuses a user, naming the refusal the 403 makes", async () => {
        currentUser = requestUserFor(aliceIdentity);

        const response = await load([documentRef]);

        expect(response.status).toBe(403);
        expect(await response.text())
            .toBe("Not every requested fact was served to this reader by a feed.");
    });

    // Criterion 1, the other reader. No token would change the answer: the
    // record is kept per reader, and nobody was served this fact.
    it("refuses an anonymous reader the same way", async () => {
        const response = await load([documentRef]);

        expect(response.status).toBe(403);
        expect(await response.text())
            .toBe("Not every requested fact was served to this reader by a feed.");
    });

    // The refusal says what was refused and nothing about what this replica
    // holds. "Unauthorized" is the 401 reason phrase, so a client that
    // branches on the body cannot read this 403 as a request to authenticate.
    it("names no fact and does not ask the reader to authenticate", async () => {
        currentUser = requestUserFor(aliceIdentity);

        const body = await (await load([documentRef])).text();

        expect(body).not.toContain(documentRef.hash);
        expect(body).not.toContain(documentRef.type);
        expect(body).not.toContain("Unauthorized");
    });

    // Criterion 2, which no test covered: a feed-then-load round trip over
    // the same two routes a client uses. Alice subscribes, reads the page that
    // names the document, and loads it. Without this, the only evidence that
    // the success path still works would be that the refusal path changed.
    it("serves a reader the facts a feed page named for her", async () => {
        currentUser = requestUserFor(aliceIdentity);

        const served = await feedPage(documentsOfGroup());
        expect(served).toContain(documentRef.hash);

        const response = await load([documentRef]);

        expect(response.status).toBe(200);
        const facts = (await response.json() as any).facts;
        expect(facts.map((f: FactReference) => f.hash)).toContain(documentRef.hash);
    });

    // The record is kept per reader, so a page served to one reader does not
    // let another load what it named. This is what makes the refusal's
    // "to this reader" accurate rather than decorative.
    it("still refuses a reader the page was not served to", async () => {
        currentUser = requestUserFor(aliceIdentity);
        const served = await feedPage(documentsOfGroup());
        expect(served).toContain(documentRef.hash);

        currentUser = null;
        const response = await load([documentRef]);

        expect(response.status).toBe(403);
        expect(await response.text())
            .toBe("Not every requested fact was served to this reader by a feed.");
    });
});
