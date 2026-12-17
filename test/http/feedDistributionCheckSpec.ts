import {
    AuthorizationRules,
    buildModel,
    dehydrateFact,
    DistributionRules,
    FactManager,
    FeedCache,
    FeedResponse,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    User
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { feedKeys } from "../../src/feeds/feed-identity";
import { HttpRouter, RequestUser } from "../../src/http/router";
import { Stream } from "../../src/http/stream";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// The wake listener and the decision mapping of `POST /feeds`, over a store
// and a rule of the shape jinaga-spec's `vectors/fact-read/` vectors use: a
// group's documents, shared with the group's members that no unrestored
// `Removal` revokes.
//
// What each of those vectors answers is not asserted here. Two of them,
// `comments-beside-a-shared-feed` and `removals-beside-a-shared-feed`, were
// transcribed into this file while the vectors were not vendored; #334
// vendored them, and `test/content/factReadVectorsSpec.ts` now replays every
// fact read vector's reads and feeds from the vendored files. A second copy
// here could only drift from the first, so it is gone.
//
// The tests that remain are not vectors. A vector states what a feed page
// answers; these state when a denied stream wakes, which fact types wake it,
// and what `POST /feeds` reports as its decision — none of which the vectors
// model.
//
// A fact with no fields and no predecessors hashes to one value, so each type
// here carries an `identifier` field to keep the two groups (and the
// documents) distinct.

class Group {
    public static Type = "fr.Group" as const;
    public type = Group.Type;
    constructor(public identifier: string) { }
}

class Member {
    public static Type = "fr.Member" as const;
    public type = Member.Type;
    constructor(public group: Group, public user: User) { }
}

class Removal {
    public static Type = "fr.Removal" as const;
    public type = Removal.Type;
    constructor(public member: Member) { }
}

class Restore {
    public static Type = "fr.Restore" as const;
    public type = Restore.Type;
    constructor(public removal: Removal) { }
}

class Document {
    public static Type = "fr.Document" as const;
    public type = Document.Type;
    constructor(public group: Group, public identifier: string) { }
}

class Comment {
    public static Type = "fr.Comment" as const;
    public type = Comment.Type;
    constructor(public doc: Document, public identifier: string) { }
}

const model = buildModel(b => b
    .type(User)
    .type(Group)
    .type(Member, m => m
        .predecessor("group", Group)
        .predecessor("user", User))
    .type(Removal, m => m.predecessor("member", Member))
    .type(Restore, m => m.predecessor("removal", Removal))
    .type(Document, m => m.predecessor("group", Group))
    .type(Comment, m => m.predecessor("doc", Document))
);

// The vectors' only rule, written as the two vectors spell it (their
// `shareText` and `userText`), so the rule carries the vectors' own label
// names: a group's documents are shared with the group's members that no
// unrestored `Removal` revokes.
const distributionRules = DistributionRules.loadFromDescription(`distribution {
    share (g: ${Group.Type}) {
        d: ${Document.Type} [
            d->group: ${Group.Type} = g
        ]
    } => d
    with (g: ${Group.Type}) {
        m: ${Member.Type} [
            m->group: ${Group.Type} = g
            !E {
                r: ${Removal.Type} [
                    r->member: ${Member.Type} = m
                    !E {
                        s: ${Restore.Type} [
                            s->removal: ${Removal.Type} = r
                        ]
                    }
                ]
            }
        ]
        u: Jinaga.User [
            u = m->user: Jinaga.User
        ]
    } => u
}
`);

const aliceIdentity = { provider: "mock", id: "alice" };
const eveIdentity = { provider: "mock", id: "eve" };

function requestUserFor(identity: { provider: string; id: string }): RequestUser {
    return { provider: identity.provider, id: identity.id, profile: {} as any };
}

interface Harness {
    router: HttpRouter;
    factManager: FactManager;
    alice: User;
    eve: User;
    save(fact: {}): Promise<void>;
    reference(fact: {}, type: string): { type: string; hash: string };
}

async function makeHarness(): Promise<Harness> {
    const storage = new MemoryStore();
    const keystore = new MemoryKeystore();
    const alice = new User((await keystore.getOrCreateUserFact(aliceIdentity)).fields.publicKey);
    const eve = new User((await keystore.getOrCreateUserFact(eveIdentity)).fields.publicKey);

    const fork = new PassThroughFork(storage);
    const observable = new ObservableSource(storage);
    const network = new NetworkNoOp();
    const factManager = new FactManager(fork, observable, storage, network, []);

    const authorizationRules = new AuthorizationRules(model)
        .any(User)
        .any(Group)
        .any(Member)
        .any(Removal)
        .any(Restore)
        .any(Document)
        .any(Comment);
    const authorization = new AuthorizationKeystore(
        factManager, storage, keystore, authorizationRules, distributionRules);
    const feedCache = new FeedCache();
    const router = new HttpRouter(factManager, authorization, feedCache, "*");

    return {
        router,
        factManager,
        alice,
        eve,
        async save(fact: {}) {
            await factManager.save(dehydrateFact(fact).map(f => ({ fact: f, signatures: [] })));
        },
        reference(fact: {}, type: string) {
            return dehydrateFact(fact).find(f => f.type === type)!;
        }
    };
}

async function drainMicrotasks(): Promise<void> {
    for (let i = 0; i < 8; i++) {
        await new Promise<void>(resolve => setImmediate(resolve));
    }
}

function documentsSpec(groupHash: string): string {
    return `let g: ${Group.Type} = #${groupHash}\n` +
        `(g: ${Group.Type}) {\n` +
        `    d: ${Document.Type} [\n` +
        `        d->group: ${Group.Type} = g\n` +
        `    ]\n` +
        `} => d`;
}

describe("distribution of every feed page", () => {
    it("serves a denied stream its documents within one cycle of the membership arriving", async () => {
        const h = await makeHarness();
        const groupA = new Group("A");
        const document = new Document(groupA, "10");
        await h.save(document);

        const groupARef = h.reference(groupA, Group.Type);
        const documentRef = h.reference(document, Document.Type);

        // Eve has no membership of group A yet, so her first page is refused.
        // Every hash POST /feeds returned is subscribed to, so the test states
        // the property without depending on how many hashes a registration
        // produces.
        const eve = requestUserFor(eveIdentity);
        const response = await (h.router as any).feeds(eve, documentsSpec(groupARef.hash));
        expect(response.feeds.length).toBeGreaterThan(0);

        const received: FeedResponse[] = [];
        const streams: Stream<FeedResponse>[] = [];
        for (const hash of response.feeds) {
            const stream: Stream<FeedResponse> = await (h.router as any).streamFeed(
                eve, { hash }, {});
            stream.next(r => { received.push(r); });
            streams.push(stream);
        }
        await drainMicrotasks();
        expect(received.flatMap(r => r.references)).toEqual([]);

        // The membership arrives. No second POST /feeds is made.
        await h.save(new Member(groupA, h.eve));
        await drainMicrotasks();
        for (const stream of streams) {
            stream.close();
        }

        expect(received.flatMap(r => r.references).map(r => r.hash))
            .toContain(documentRef.hash);
    });

    it("does not wake a denied stream when a fact no rule's user query reads is saved", async () => {
        const h = await makeHarness();
        const groupA = new Group("A");
        const document = new Document(groupA, "10");
        await h.save(document);

        const groupARef = h.reference(groupA, Group.Type);

        const eve = requestUserFor(eveIdentity);
        const response = await (h.router as any).feeds(eve, documentsSpec(groupARef.hash));
        // The subscription registers the specification's own feeds, and this
        // specification has one.
        expect(response.feeds).toHaveLength(1);
        const feedHash: string = response.feeds[0];
        const feedDefinition = await (h.router as any).feedCache.getFeed(feedHash);
        const { instanceKey } = feedKeys(feedDefinition);

        const stream: Stream<FeedResponse> = await (h.router as any).streamFeed(
            eve, { hash: feedHash }, {});
        stream.next(() => { });
        await drainMicrotasks();

        const readsWhileDenied = h.router.feedUsage.usage(instanceKey)!.reads;

        // A Comment is in no rule's user query, so it leaves the denied
        // session asleep.
        await h.save(new Comment(document, "21"));
        await drainMicrotasks();
        expect(h.router.feedUsage.usage(instanceKey)!.reads).toBe(readsWhileDenied);

        // A Member is in the rule's user query, so it wakes the session for a
        // new cycle.
        await h.save(new Member(groupA, h.eve));
        await drainMicrotasks();
        expect(h.router.feedUsage.usage(instanceKey)!.reads)
            .toBeGreaterThan(readsWhileDenied);

        stream.close();
    });

    it("reports authorized, reactive and denied for the same specification", async () => {
        const h = await makeHarness();
        const groupA = new Group("A");
        await h.save(new Member(groupA, h.alice));
        await h.save(new Document(groupA, "10"));
        const input = documentsSpec(h.reference(groupA, Group.Type).hash);

        // A member: the rule names her.
        const member = await (h.router as any).feeds(requestUserFor(aliceIdentity), input);
        expect(member.decisions.length).toBeGreaterThan(0);
        for (const d of member.decisions) {
            expect(d.decision).toBe("authorized");
            expect(d.code).toBeUndefined();
        }

        // A named reader the rule's shape matches, who is not yet a member:
        // a save can still bring her in.
        const reactive = await (h.router as any).feeds(requestUserFor(eveIdentity), input);
        expect(reactive.decisions.length).toBeGreaterThan(0);
        for (const d of reactive.decisions) {
            expect(d.decision).toBe("reactive");
            expect(d.code).toBe("principal-excluded");
        }

        // An anonymous reader: no save changes which rules name it.
        const anonymous = await (h.router as any).feeds(null, input);
        expect(anonymous.decisions.length).toBeGreaterThan(0);
        for (const d of anonymous.decisions) {
            expect(d.decision).toBe("denied");
            expect(d.code).toBe("not-authenticated");
        }
    });
});
