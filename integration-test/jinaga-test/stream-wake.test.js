const http = require('http');
const express = require('express');
const { buildModel, describeSpecification, Trace, User } = require('jinaga');
const { JinagaServer, PostgresStore } = require('./jinaga-server');

// A feed stream wakes when a fact it can deliver is saved in its process,
// whichever fact manager saved it: the server's own, or one `withSession`
// builds for a request. The server assumes one process per database, so
// these saves are every save its streams answer for.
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

buildModel(b => b
    .type(User)
    .type(Root)
    .type(Item, m => m.predecessor("root", Root))
);

function authorization(a) {
    return a.any(Root).any(Item);
}

function specification(rootHash) {
    return `let r: ${rootType} = #${rootHash}\n` +
        `(r: ${rootType}) {\n` +
        `    i: ${itemType} [ i->root: ${rootType} = r ]\n` +
        `} => i`;
}

const sessionRequest = { user: { provider: "test", id: `stream-wake-${suffix}`, profile: { displayName: "stream wake" } } };

async function startServer() {
    const instance = JinagaServer.create({ pgStore: connectionString, authorization });
    const app = express();
    app.use(express.text());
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
async function openStreams(server, rootHash) {
    const response = await request(server.port, "POST", "/feeds", { "Content-Type": "text/plain" }, specification(rootHash));
    expect(response.status).toBe(200);
    const streams = [];
    for (const feedHash of JSON.parse(response.text).feeds) {
        const stream = openStream(server.port, feedHash);
        await stream.opened;
        streams.push(stream);
    }
    // Each stream caught up from the empty bookmark.
    await waitForFrame(streams, frame => frame.references.length === 0, "SYNC");
    return streams;
}

function openStream(port, feedHash) {
    const frames = [];
    const subscribers = new Set();
    let buffer = "";
    let req;
    const opened = new Promise((resolve, reject) => {
        req = http.request({
            host: "127.0.0.1", port, method: "GET", path: `/feeds/${feedHash}`,
            headers: { Accept: "application/x-jinaga-feed-stream" }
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
        // Every specification read from the saved fact, which is what an
        // observable source runs for each listener a stream registered.
        let reads;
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

        // A deliberate wait for something that should not happen. The second
        // run of a check this guards against came from a notification the
        // database delivered on its own connection, which no event of the
        // process announces, so the test waits a bound past the delivery
        // before counting.
        const settleMs = 1000;

        async function checksFor(hash) {
            await new Promise(resolve => setTimeout(resolve, settleMs));
            const counts = new Map();
            for (const r of reads.filter(r => r.hashes.includes(hash))) {
                counts.set(r.specification, (counts.get(r.specification) || 0) + 1);
            }
            return [...counts.values()];
        }

        it("saved through the server's fact manager", async () => {
            const root = await server.j.fact(new Root(`root-once-${Math.random()}`));
            streams = await openStreams(server, server.j.hash(root));

            const item = await server.j.fact(new Item(root, "once"));
            const hash = server.j.hash(item);
            await waitForFrame(streams, delivers(hash), "with the save");
            const counts = await checksFor(hash);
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
            const counts = await checksFor(hash);
            expect(counts.length).toBeGreaterThan(0);
            expect(counts.every(n => n === 1)).toBe(true);
        });
    });
});
