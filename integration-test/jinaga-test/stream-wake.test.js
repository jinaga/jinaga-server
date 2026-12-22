const http = require('http');
const express = require('express');
const { buildModel, describeSpecification, Trace, User } = require('jinaga');
const { Pool } = require('pg');
const { JinagaServer, PostgresKeystore, PostgresStore } = require('./jinaga-server');

// A feed stream wakes when a fact it can deliver is saved in its process,
// whatever saved it: the server's own fact manager, one `withSession` builds
// for a request, or a write straight to the store, such as the user fact
// authentication stores on a user's first request. The server assumes one
// process per database, so these saves are every save its streams answer
// for.
//
// The connection string can be overridden to run this file against a local
// cluster outside docker compose.

const connectionString = process.env.JINAGA_TEST_CONNECTION ||
    "postgresql://dev:devpw@db:5432/integrationtest";

Trace.off();

// A bound on a wait that ends early on the frame it waits for. It only turns
// a stream that never wakes into a failure rather than a hung test; the
// server would otherwise deliver the fact only when it closes the stream, at
// five minutes, and the client reconnects.
const deliveryDeadlineMs = 10000;

const suffix = Math.random().toString(36).slice(2, 10);
const rootType = `SW${suffix}.Root`;
const itemType = `SW${suffix}.Item`;
const noteType = `SW${suffix}.Note`;

class Root {
    constructor(identifier) {
        this.type = rootType;
        this.identifier = identifier;
    }
}
Root.Type = rootType;

class Item {
    constructor(root, name) {
        this.type = itemType;
        this.root = root;
        this.name = name;
    }
}
Item.Type = itemType;

class Note {
    constructor(author, text) {
        this.type = noteType;
        this.author = author;
        this.text = text;
    }
}
Note.Type = noteType;

buildModel(b => b
    .type(User)
    .type(Root)
    .type(Item, m => m.predecessor("root", Root))
    .type(Note, m => m.predecessor("author", User))
);

function authorization(a) {
    return a.any(Root).any(Item).any(Note);
}

function specification(rootHash) {
    return `let r: ${rootType} = #${rootHash}\n` +
        `(r: ${rootType}) {\n` +
        `    i: ${itemType} [ i->root: ${rootType} = r ]\n` +
        `} => i`;
}

function notesSpecification(userHash) {
    return `let u: Jinaga.User = #${userHash}\n` +
        `(u: Jinaga.User) {\n` +
        `    n: ${noteType} [\n` +
        `        n->author: Jinaga.User = u\n` +
        `    ]\n` +
        `} => n`;
}

const sessionRequest = { user: { provider: "test", id: `stream-wake-${suffix}`, profile: { displayName: "stream wake" } } };

// The user a request is made as, named by a header, as an authentication
// middleware would set it.
function testUser(req, res, next) {
    const id = req.header("x-test-user-id");
    if (id) {
        req.user = { provider: "test", id, profile: { displayName: id } };
    }
    next();
}

async function startServer(config = {}) {
    const instance = JinagaServer.create({ pgStore: connectionString, authorization, ...config });
    const app = express();
    app.use(express.json());
    app.use(express.text());
    app.use(testUser);
    app.use(instance.handler);
    const server = http.createServer(app);
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    return {
        ...instance,
        port: server.address().port,
        async stop() {
            server.closeAllConnections();
            await new Promise(resolve => server.close(resolve));
            await instance.close();
        }
    };
}

function request(port, method, path, headers, body) {
    return new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, method, path, headers }, res => {
            let text = "";
            res.setEncoding("utf8");
            res.on("data", chunk => text += chunk);
            res.on("end", () => resolve({ status: res.statusCode, text }));
        });
        req.on("error", reject);
        if (body) {
            req.write(body);
        }
        req.end();
    });
}

/** Register the specification's feeds and hold a stream open on each. */
async function openStreams(server, rootHash, text = specification(rootHash), headers = {}) {
    const response = await request(server.port, "POST", "/feeds", { "Content-Type": "text/plain", ...headers }, text);
    expect(response.status).toBe(200);
    const streams = [];
    for (const feedHash of JSON.parse(response.text).feeds) {
        const stream = openStream(server.port, feedHash, headers);
        await stream.opened;
        streams.push(stream);
    }
    // Each stream caught up from the empty bookmark.
    await waitForFrame(streams, frame => frame.references.length === 0, "SYNC");
    return streams;
}

function openStream(port, feedHash, headers = {}) {
    const frames = [];
    const subscribers = new Set();
    let buffer = "";
    let req;
    const opened = new Promise((resolve, reject) => {
        req = http.request({
            host: "127.0.0.1", port, method: "GET", path: `/feeds/${feedHash}`,
            headers: { Accept: "application/x-jinaga-feed-stream", ...headers }
        }, res => {
            if (res.statusCode !== 200) {
                reject(new Error(`stream answered ${res.statusCode}`));
                return;
            }
            res.setEncoding("utf8");
            res.on("data", chunk => {
                buffer += chunk;
                let at;
                while ((at = buffer.indexOf("\n\n")) >= 0) {
                    const line = buffer.slice(0, at);
                    buffer = buffer.slice(at + 2);
                    if (line.trim() === "") {
                        continue;
                    }
                    const frame = JSON.parse(line);
                    frames.push(frame);
                    subscribers.forEach(subscriber => subscriber(frame));
                }
            });
            resolve();
        });
        req.on("error", reject);
        req.end();
    });
    return { opened, frames, subscribers, close: () => req.destroy() };
}

/**
 * Resolve as soon as any of the streams has a frame, received or still to
 * come, that satisfies the predicate; reject at the deadline.
 */
function waitForFrame(streams, predicate, what) {
    return new Promise((resolve, reject) => {
        if (streams.some(s => s.frames.some(predicate))) {
            resolve();
            return;
        }
        const subscriptions = [];
        const finish = error => {
            clearTimeout(timer);
            subscriptions.forEach(([s, f]) => s.subscribers.delete(f));
            error ? reject(error) : resolve();
        };
        const timer = setTimeout(() => finish(new Error(
            `no frame ${what} within ${deliveryDeadlineMs} ms; frames: ` +
            JSON.stringify(streams.map(s => s.frames)))), deliveryDeadlineMs);
        for (const stream of streams) {
            const f = frame => { if (predicate(frame)) finish(); };
            stream.subscribers.add(f);
            subscriptions.push([stream, f]);
        }
    });
}

const delivers = hash => frame => frame.references.some(r => r.hash === hash);

/**
 * Record every specification the store reads from a fact, which is what an
 * observable source runs for each listener a stream registered, so that a
 * test can count the checks one save ran.
 */
function recordReads() {
    let reads = [];
    const read = PostgresStore.prototype.read;

    beforeEach(() => {
        reads = [];
        PostgresStore.prototype.read = function (start, specification) {
            reads.push({ hashes: start.map(s => s.hash), specification: describeSpecification(specification, 0) });
            return read.apply(this, arguments);
        };
    });

    afterEach(() => {
        PostgresStore.prototype.read = read;
    });

    // A deliberate wait for something that should not happen: a second run
    // of a check. No event of the process announces that one will not come,
    // so the test waits a bound past the save before counting.
    const settleMs = 1000;

    return {
        /** How many times each specification was read from the fact. */
        async checksFor(hash) {
            await new Promise(resolve => setTimeout(resolve, settleMs));
            const counts = new Map();
            for (const r of reads.filter(r => r.hashes.includes(hash))) {
                counts.set(r.specification, (counts.get(r.specification) || 0) + 1);
            }
            return [...counts.values()];
        }
    };
}

describe("A feed stream", () => {
    let server;
    let streams = [];

    beforeEach(async () => {
        server = await startServer();
    });

    afterEach(async () => {
        streams.forEach(s => s.close());
        streams = [];
        await server.stop();
    });

    it("wakes for a fact saved through withSession", async () => {
        const root = await server.j.fact(new Root(`root-session-${Math.random()}`));
        streams = await openStreams(server, server.j.hash(root));

        let hash;
        await server.withSession(sessionRequest, async j => {
            const item = await j.fact(new Item(root, "in a session"));
            hash = j.hash(item);
        });
        await waitForFrame(streams, delivers(hash), "with the session's save");
    });

    describe("runs each of its checks once for a save", () => {
        const reads = recordReads();

        it("saved through the server's fact manager", async () => {
            const root = await server.j.fact(new Root(`root-once-${Math.random()}`));
            streams = await openStreams(server, server.j.hash(root));

            const item = await server.j.fact(new Item(root, "once"));
            const hash = server.j.hash(item);
            await waitForFrame(streams, delivers(hash), "with the save");
            const counts = await reads.checksFor(hash);
            expect(counts.length).toBeGreaterThan(0);
            expect(counts.every(n => n === 1)).toBe(true);
        });

        it("saved through withSession", async () => {
            const root = await server.j.fact(new Root(`root-once-session-${Math.random()}`));
            streams = await openStreams(server, server.j.hash(root));

            let hash;
            await server.withSession(sessionRequest, async j => {
                hash = j.hash(await j.fact(new Item(root, "once in a session")));
            });
            await waitForFrame(streams, delivers(hash), "with the session's save");
            const counts = await reads.checksFor(hash);
            expect(counts.length).toBeGreaterThan(0);
            expect(counts.every(n => n === 1)).toBe(true);
        });
    });
});

// Authentication stores a user's user fact on the user's first request,
// writing to the store directly rather than through a fact manager. A stream
// given that user registered its checks before the fact was stored (its
// anchor listener among them), and runs each of them once when it is.
//
// Nothing reaches the wire from those checks: every tuple of a feed given a
// user holds a successor of the user, which cannot be stored before it, and
// a feed that names the user only under a negative existential cannot be
// inverted, so it cannot be streamed. The checks are what the test observes.
describe("A feed stream given a user", () => {
    let server;
    let streams = [];
    const keystorePool = new Pool({ connectionString, max: 2 });
    const reads = recordReads();

    beforeEach(async () => {
        server = await startServer({ pgKeystore: connectionString });
    });

    afterEach(async () => {
        streams.forEach(s => s.close());
        streams = [];
        await server.stop();
    });

    afterAll(async () => {
        await keystorePool.end();
    });

    /**
     * A user with a key pair in the keystore and no user fact in the store
     * yet, as a user is before their first request: the keystore gives the
     * fact without storing it.
     */
    async function newUser(name) {
        const identity = { provider: "test", id: `${name}-${suffix}-${Math.random()}` };
        const fact = await new PostgresKeystore(keystorePool, "public").getOrCreateUserFact(identity);
        return { id: identity.id, hash: fact.hash };
    }

    /** Streams of the user's notes, read by another user. */
    async function streamNotes(user) {
        streams = await openStreams(server, user.hash, notesSpecification(user.hash),
            { "x-test-user-id": `reader-${suffix}` });
    }

    it("runs each check once when the user's first request stores the user fact", async () => {
        const user = await newUser("first-login");
        await streamNotes(user);

        const login = await request(server.port, "GET", "/login", { "x-test-user-id": user.id });
        expect(login.status).toBe(200);
        expect(JSON.parse(login.text).userFact.hash).toBe(user.hash);

        const counts = await reads.checksFor(user.hash);
        expect(counts.length).toBeGreaterThan(0);
        expect(counts.every(n => n === 1)).toBe(true);
    });

    it("runs each check once when a session's login stores the user fact", async () => {
        const user = await newUser("session-login");
        await streamNotes(user);

        await server.withSession({ user: { provider: "test", id: user.id, profile: { displayName: user.id } } },
            async j => {
                const { userFact } = await j.login();
                expect(j.hash(userFact)).toBe(user.hash);
            });

        const counts = await reads.checksFor(user.hash);
        expect(counts.length).toBeGreaterThan(0);
        expect(counts.every(n => n === 1)).toBe(true);
    });

    it("delivers the user's first note", async () => {
        const user = await newUser("first-note");
        await streamNotes(user);

        let hash;
        await server.withSession({ user: { provider: "test", id: user.id, profile: { displayName: user.id } } },
            async j => {
                const { userFact } = await j.login();
                hash = j.hash(await j.fact(new Note(userFact, "first")));
            });
        await waitForFrame(streams, delivers(hash), "with the user's first note");
    });
});

// A replicator with an upstream stores what a load fetched from upstream
// straight to its store, through its fork rather than a fact manager. A
// stream on that replicator delivers those facts as it does any other save.
// The two replicators keep their facts in two schemas, as two databases
// would.
describe("A feed stream on a replicator with an upstream", () => {
    let upstream;
    let downstream;
    let streams = [];

    beforeEach(async () => {
        upstream = await startServer();
        downstream = await startServer({
            pgStoreSchema: "alt",
            upstreamReplicators: [`http://127.0.0.1:${upstream.port}`]
        });
    });

    afterEach(async () => {
        streams.forEach(s => s.close());
        streams = [];
        await downstream.stop();
        await upstream.stop();
    });

    const reads = recordReads();

    it("wakes for facts a load fetches from upstream, and runs each check once", async () => {
        const identifier = `root-upstream-${Math.random()}`;
        const root = await upstream.j.fact(new Root(identifier));
        const item = await upstream.j.fact(new Item(root, "upstream"));
        const itemHash = upstream.j.hash(item);
        // The downstream replicator holds the root, not the item.
        await downstream.j.fact(new Root(identifier));
        streams = await openStreams(downstream, downstream.j.hash(root));

        const load = await request(downstream.port, "POST", "/load", { "Content-Type": "application/json" },
            JSON.stringify({ references: [{ type: itemType, hash: itemHash }] }));
        expect(load.status).toBe(200);
        // The graph it returns holds the item, fetched from upstream.
        expect(load.text).toContain(`"${itemType}"\n{"root":0}\n{"name":"upstream"}`);

        await waitForFrame(streams, delivers(itemHash), "after the load");
        const counts = await reads.checksFor(itemHash);
        expect(counts.length).toBeGreaterThan(0);
        expect(counts.every(n => n === 1)).toBe(true);
    });
});
