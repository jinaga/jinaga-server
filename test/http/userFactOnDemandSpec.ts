import express from "express";
import { mkdtemp, rm } from "fs/promises";
import { Server } from "http";
import { AddressInfo } from "net";
import { tmpdir } from "os";
import { join } from "path";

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
import { HttpRouter, RequestUser } from "../../src/http/router";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// A user's key pair, and so the `Jinaga.User` fact that stands for them, is
// made by `getOrCreateUserFact`. `GET /login` calls it, and so do `/read`,
// `/write` and `/feeds`. The routes below reached `Keystore.getUserFact`
// instead, which throws on a user the keystore has never seen, so a caller
// holding a valid token got 500 from `/save`, `/load`, a feed page and the
// content write unless some other route had created its row first (#357).
//
// Each case here asks the same request twice, in two fixtures that differ only
// in whether the caller called `GET /login` beforehand, and compares the two
// answers. That is criterion 1's own wording, and it is what keeps these tests
// from pinning a particular status: whatever the rules decide for a user no
// stored fact names, the two legs have to agree, and neither may be 500.

class Group {
    static Type = "UserFact.Group" as const;
    type = Group.Type;
    constructor(
        public readonly owner: User,
        public readonly identifier: string
    ) { }
}

class Note {
    static Type = "UserFact.Note" as const;
    type = Note.Type;
    constructor(
        public readonly group: Group,
        public readonly contentHash: string,
        public readonly mediaType: string
    ) { }
}

const model = buildModel(b => b
    .type(User)
    .type(Group, g => g.predecessor("owner", User))
    .type(Note, n => n.predecessor("group", Group))
);

const MaxBytes = 1024;

const contentDeclarations = RuleSet.loadFromDescription(`
content {
    ${Note.Type} {
        hash contentHash
        maxBytes ${MaxBytes}
        mediaType field mediaType
    }
}
`).contentDeclarations;

// A note may be created by the owner of its group. Nothing else the newcomer
// holds would make the rule admit them, so the content write is refused on the
// rule rather than on the lookup.
const authorizationRules = () => new AuthorizationRules(model)
    .any(User.Type)
    .any(Group.Type)
    .type(Note, note => note.group.owner);

// A group's notes, shared with the group's owner. The rule names its readers
// through a user query, so a reader no stored fact names is excluded by it
// rather than unknown to it.
const distributionRules = () => new DistributionRules([])
    .share(model.given(Group).match((g, facts) =>
        facts.ofType(Note).join(n => n.group, g)
    ))
    .with(model.given(Group).match((g, facts) =>
        facts.ofType(User).join(u => u, g.owner)
    ));

// The caller who logged in before any of this, so the store holds a group and
// a note to ask about.
const registrarIdentity: UserIdentity = { provider: "mock", id: "registrar" };
// The caller this issue is about: a valid identity, and no keystore row.
const newcomerIdentity: UserIdentity = { provider: "mock", id: "newcomer" };

const noteBytes = Buffer.from("the note's object", "utf8");

function requestUserOf(identity: UserIdentity): RequestUser {
    return { provider: identity.provider, id: identity.id, profile: {} as any };
}

/** Attaches whatever identity the case has set, as the authentication layer does. */
function attachIdentity(currentUser: () => RequestUser | null): express.RequestHandler {
    return (req, _res, next) => {
        const user = currentUser();
        if (user) {
            (req as any).user = user;
        }
        next();
    };
}

function referenceOf(records: FactRecord[], type: string): FactReference {
    const record = records.find(candidate => candidate.type === type);
    if (record === undefined) {
        throw new Error(`No ${type} among the records of the fact.`);
    }
    return { type: record.type, hash: record.hash };
}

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
        .map(fact => ({ fact, signatures: [] } as FactEnvelope)));
}

interface Fixture {
    baseUrl: string;
    keystore: MemoryKeystore;
    /** The identity the next request carries. */
    as(identity: UserIdentity | null): void;
    registrarUser: User;
    groupReference: FactReference;
    noteReference: FactReference;
    noteRecords: FactRecord[];
}

/**
 * A server whose store already holds the registrar's group and one note in it,
 * and whose keystore holds a row for the registrar alone.
 */
async function withServer<T>(action: (fixture: Fixture) => Promise<T>): Promise<T> {
    const store = new MemoryStore();
    const keystore = new MemoryKeystore();
    const directory = await mkdtemp(join(tmpdir(), "user-fact-on-demand-"));

    const registrarFact = await keystore.getOrCreateUserFact(registrarIdentity);
    const registrarUser = new User(registrarFact.fields.publicKey);

    const group = new Group(registrarUser, "notes");
    const note = new Note(group, contentHash(noteBytes), "text/plain");
    const noteRecords = dehydrateFact(note);
    await save(store, [
        ...dehydrateFact(registrarUser),
        ...dehydrateFact(group),
        ...noteRecords
    ]);

    const factManager = new FactManager(
        new PassThroughFork(store),
        new ObservableSource(store),
        store,
        new NetworkNoOp(),
        []
    );
    const rules = distributionRules();
    const authorization = new AuthorizationKeystore(
        factManager, store, keystore, authorizationRules(), rules);
    const declared = new DeclaredContentPolicy(contentDeclarations);
    const configured = new ConfiguredContentPolicy(authorization, store, keystore, rules);
    // The production policy, not a double.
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
        store, new FileSystemObjectStore(directory), new MemoryContentIndex(), policy);
    const router = new HttpRouter(
        factManager, authorization, new FeedCache(), "*", {}, undefined, undefined,
        contentService);

    let currentUser: RequestUser | null = null;
    const app = express();
    app.use(attachIdentity(() => currentUser));
    // The content routes read the request stream themselves, so the parsers go
    // behind everything but them.
    app.use((req, res, next) => req.path.startsWith("/content/")
        ? next()
        : express.json()(req, res, next));
    app.use((req, res, next) => req.path.startsWith("/content/")
        ? next()
        : express.text()(req, res, next));
    app.use(router.handler);

    const server: Server = app.listen(0);
    await new Promise<void>(resolve => server.once("listening", () => resolve()));
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    try {
        return await action({
            baseUrl,
            keystore,
            as: identity => { currentUser = identity === null ? null : requestUserOf(identity); },
            registrarUser,
            groupReference: referenceOf(dehydrateFact(group), Group.Type),
            noteReference: referenceOf(noteRecords, Note.Type),
            noteRecords
        });
    }
    finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
        await rm(directory, { recursive: true, force: true });
    }
}

/** The specification `POST /feeds` registers, naming the group the rule shares. */
function notesOfGroup(groupHash: string): string {
    return `let g: ${Group.Type} = #${groupHash}\n` +
        `(g: ${Group.Type}) {\n` +
        `    n: ${Note.Type} [\n` +
        `        n->group: ${Group.Type} = g\n` +
        `    ]\n` +
        `} => n`;
}

/** The request each route's case makes as the newcomer. */
type Attempt = (fixture: Fixture) => Promise<Response>;

const saveAGroup: Attempt = async fixture => {
    // A group owned by the registrar, whose public key is in every fact the
    // newcomer can already read. The newcomer cannot name itself as the owner,
    // because its own key is the thing it has never been issued.
    const facts = dehydrateFact(new Group(fixture.registrarUser, "from-the-newcomer"));
    return await fetch(`${fixture.baseUrl}/save`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ facts })
    });
};

const loadTheNote: Attempt = async fixture => await fetch(`${fixture.baseUrl}/load`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ references: [fixture.noteReference] })
});

// A feed hash names the feed, not the reader, so the newcomer pages a feed the
// registrar registered.
const readAFeedPage: Attempt = async fixture => {
    fixture.as(registrarIdentity);
    const registration = await fetch(`${fixture.baseUrl}/feeds`, {
        method: "POST",
        headers: { "Content-Type": "text/plain" },
        body: notesOfGroup(fixture.groupReference.hash)
    });
    if (registration.status !== 200) {
        throw new Error(`The registrar could not register the feed: ${registration.status}.`);
    }
    const { feeds } = await registration.json() as { feeds: string[] };
    if (feeds.length === 0) {
        throw new Error("The registration returned no feed.");
    }
    fixture.as(newcomerIdentity);
    return await fetch(`${fixture.baseUrl}/feeds/${feeds[0]}`);
};

const writeTheObject: Attempt = async fixture => await fetch(
    `${fixture.baseUrl}/content/${encodeURIComponent(fixture.noteReference.type)}` +
    `/${encodeURIComponent(fixture.noteReference.hash)}`,
    {
        method: "PUT",
        headers: { "Content-Type": "text/plain" },
        body: new Uint8Array(noteBytes)
    });

/**
 * The status the newcomer's request answers, with and without `GET /login`
 * ahead of it. Two fixtures, so the only difference between the legs is the
 * keystore row that `/login` creates.
 */
async function statusesWithAndWithoutLogin(attempt: Attempt): Promise<{
    afterLogin: number;
    withoutLogin: number;
}> {
    const afterLogin = await withServer(async fixture => {
        fixture.as(newcomerIdentity);
        const login = await fetch(`${fixture.baseUrl}/login`);
        if (login.status !== 200) {
            throw new Error(`The newcomer could not log in: ${login.status}.`);
        }
        fixture.as(newcomerIdentity);
        return (await attempt(fixture)).status;
    });
    const withoutLogin = await withServer(async fixture => {
        fixture.as(newcomerIdentity);
        return (await attempt(fixture)).status;
    });
    return { afterLogin, withoutLogin };
}

describe("a signed-in user who never called /login", () => {
    it.each([
        ["POST /save", saveAGroup],
        ["POST /load", loadTheNote],
        ["a feed page", readAFeedPage],
        ["the content write", writeTheObject]
    ])("is answered by %s as it would be after logging in", async (_route, attempt) => {
        const { afterLogin, withoutLogin } = await statusesWithAndWithoutLogin(attempt);

        expect(withoutLogin).toBe(afterLogin);
        expect(withoutLogin).not.toBe(500);
    });

    // A prior no-login request leaves the keystore row behind without putting
    // the bare `Jinaga.User` fact in the store, so a caller can hold its own
    // key while the store does not hold the fact. `/save` is the one decision
    // that depends on the difference: the authorization engine resolves a
    // batch's predecessors from storage, so a fact naming the caller's own
    // user fact, with that fact left out of the batch, used to fail to resolve
    // it where the same request after `GET /login` succeeded.
    it("may save a fact naming its own user fact, which the batch leaves out", async () => {
        async function status(loginFirst: boolean): Promise<number> {
            return await withServer(async fixture => {
                fixture.as(newcomerIdentity);
                if (loginFirst) {
                    await fetch(`${fixture.baseUrl}/login`);
                }
                else {
                    // The row alone, as an earlier request of this caller's
                    // would have left it.
                    await fixture.keystore.getOrCreateUserFact(newcomerIdentity);
                }
                const self = new User(
                    (await fixture.keystore.getUserFact(newcomerIdentity)).fields.publicKey);
                const facts = dehydrateFact(new Group(self, "my own"))
                    .filter(record => record.type === Group.Type);
                const response = await fetch(`${fixture.baseUrl}/save`, {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ facts })
                });
                return response.status;
            });
        }

        expect(await status(false)).toBe(await status(true));
    });

    it("holds a keystore row afterwards, and /login then returns the same user fact", async () => {
        await withServer(async fixture => {
            fixture.as(newcomerIdentity);
            // Nothing has issued this caller a key yet. `MemoryKeystore`
            // throws on the way in and `PostgresKeystore` rejects, so the
            // call is wrapped rather than asserted on directly.
            await expect((async () => fixture.keystore.getUserFact(newcomerIdentity))())
                .rejects.toThrow();

            expect((await loadTheNote(fixture)).status).not.toBe(500);

            // The request made the row, so the lookup that used to throw now
            // answers, and `/login` hands back that same fact rather than a
            // second key for the same identity.
            const created = await fixture.keystore.getUserFact(newcomerIdentity);
            const login = await fetch(`${fixture.baseUrl}/login`);
            const { userFact } = await login.json() as { userFact: FactRecord };

            expect(login.status).toBe(200);
            expect(userFact.type).toBe("Jinaga.User");
            expect(userFact.hash).toBe(created.hash);
        });
    });
});
