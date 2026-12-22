const http = require('http');
const express = require('express');
const { buildFeeds, buildModel, SpecificationParser, Trace, User } = require('jinaga');
const { JinagaServer } = require('./jinaga-server');

// Two JinagaServer instances on one database stand for two replicas behind a
// load balancer. A feed stream held open on A must deliver a fact that B
// saves: the graph A answers for is the shared database, and B's save is in
// it the moment it commits. A process learns of its own saves through its
// observers; nothing in-process tells it of another's.
//
// The connection string can be overridden to run this file against a local
// cluster outside docker compose.

const connectionString = process.env.JINAGA_TEST_CONNECTION ||
    "postgresql://dev:devpw@db:5432/integrationtest";

Trace.off();

// A liveness bound across processes. No in-process event can say that another
// process's save has reached this stream, so each wait below is bounded by a
// deliberate deadline rather than ended by a notification. The bound is
// generous against the mechanism under test (one LISTEN round trip and one
// feed read) and far below the five minutes after which the server closes a
// stream and the client reconnects, which is the only other thing that would
// deliver the fact.
const deliveryDeadlineMs = 10000;

const suffix = Math.random().toString(36).slice(2, 10);
const rootType = `XP${suffix}.Root`;
const itemType = `XP${suffix}.Item`;
const taskType = `XP${suffix}.Task`;
const doneType = `XP${suffix}.Task.Done`;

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

class Task {
    constructor(root, name) {
        this.type = taskType;
        this.root = root;
        this.name = name;
    }
}
Task.Type = taskType;

class Done {
    constructor(task) {
        this.type = doneType;
        this.task = task;
    }
}
Done.Type = doneType;

buildModel(b => b
    .type(User)
    .type(Root)
    .type(Item, m => m.predecessor("root", Root))
    .type(Task, m => m.predecessor("root", Root))
    .type(Done, m => m.predecessor("task", Task))
);

function authorization(a) {
    return a.any(Root).any(Item).any(Task).any(Done);
}

// A positive feed, and a queue: tasks with no completion. The queue's feed
// that delivers a new task is the excluding feed, with one negative level.
const specifications = {
    positive: (rootHash) =>
        `let r: ${rootType} = #${rootHash}\n` +
        `(r: ${rootType}) {\n` +
        `    i: ${itemType} [ i->root: ${rootType} = r ]\n` +
        `} => i`,
    queue: (rootHash) =>
        `let r: ${rootType} = #${rootHash}\n` +
        `(r: ${rootType}) {\n` +
        `    t: ${taskType} [\n` +
        `        t->root: ${rootType} = r\n` +
        `        !E { d: ${doneType} [ d->task: ${taskType} = t ] }\n` +
        `    ]\n` +
        `} => t`
};

const work = {
    positive: (root, name) => new Item(root, name),
    queue: (root, name) => new Task(root, name)
};

// The specification a feed registration names, without its `let` line.
function parse(text) {
    const parser = new SpecificationParser(text.replace(/^let .*\n/, ""));
    parser.skipWhitespace();
    return parser.parseSpecification();
}

async function startServer(config, applicationName) {
    const store = applicationName
        ? `${connectionString}${connectionString.includes("?") ? "&" : "?"}application_name=${applicationName}`
        : connectionString;
    const instance = JinagaServer.create({
        pgStore: store,
        authorization,
        ...config
    });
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

async function registerFeeds(port, specText) {
    const response = await request(port, "POST", "/feeds", { "Content-Type": "text/plain" }, specText);
    expect(response.status).toBe(200);
    return JSON.parse(response.text).feeds;
}

/**
 * Hold a feed stream open, collecting its frames and telling each subscriber
 * of every frame as it arrives.
 */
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
    return {
        opened,
        frames,
        subscribers,
        close() {
            req.destroy();
        }
    };
}

/**
 * Resolve when every stream in `all` (or any one in `any`) has a frame,
 * received or still to come, that satisfies the predicate; reject at the
 * deadline, which is the deliberate bound of a cross-process liveness test
 * (see deliveryDeadlineMs).
 */
function waitForFrames(streams, mode, predicate, deadlineMs, what) {
    return new Promise((resolve, reject) => {
        const satisfied = new Set(streams.filter(s => s.frames.some(predicate)));
        const done = () => mode === "any" ? satisfied.size > 0 : satisfied.size === streams.length;
        const subscriptions = [];
        const finish = (error) => {
            clearTimeout(timer);
            subscriptions.forEach(([s, f]) => s.subscribers.delete(f));
            if (error) {
                reject(error);
            }
            else {
                resolve();
            }
        };
        const timer = setTimeout(() => finish(new Error(
            `no frame ${what} within ${deadlineMs} ms; frames: ` +
            JSON.stringify(streams.map(s => s.frames)))), deadlineMs);
        if (done()) {
            finish();
            return;
        }
        for (const stream of streams) {
            const f = frame => {
                if (predicate(frame)) {
                    satisfied.add(stream);
                    if (done()) {
                        finish();
                    }
                }
            };
            stream.subscribers.add(f);
            subscriptions.push([stream, f]);
        }
    });
}

const delivers = hash => frame => frame.references.some(r => r.hash === hash);
const isSync = frame => frame.references.length === 0;

const configurations = [
    { name: "feed log off", feedLog: false },
    { name: "feed log ready, watermark cache off", feedLog: true, cache: false },
    { name: "feed log ready, watermark cache on", feedLog: true, cache: true }
];

describe("A feed stream on one process", () => {
    for (const configuration of configurations) {
        for (const kind of ["positive", "queue"]) {
            it(`delivers a save committed by another process (${configuration.name}, ${kind} feed)`, async () => {
                const serverConfig = configuration.feedLog
                    ? { feedLog: { enabled: true, initCostMs: 1e12 } }
                    : {};
                const a = await startServer(serverConfig);
                const b = await startServer(serverConfig);
                const streams = [];
                try {
                    const root = await a.j.fact(new Root(`root-${kind}-${Math.random()}`));
                    const rootHash = a.j.hash(root);
                    const specText = specifications[kind](rootHash);
                    const feedHashes = await registerFeeds(a.port, specText);

                    for (const feedHash of feedHashes) {
                        const stream = openStream(a.port, feedHash);
                        await stream.opened;
                        streams.push(stream);
                    }
                    // Each stream caught up from the empty bookmark.
                    await waitForFrames(streams, "all", isSync, deliveryDeadlineMs, "SYNC");

                    if (configuration.feedLog) {
                        a.feedLog.setWatermarkCache(configuration.cache);
                        const start = [{ type: rootType, hash: rootHash }];
                        for (const feed of buildFeeds(parse(specText))) {
                            await a.feedLog.force(feed, start, "log");
                        }
                        expect(a.feedLog.stats().readyInstances).toBeGreaterThan(0);
                    }

                    // A save on A itself, which A's observers carry to its
                    // streams. With a log, this moves the streams onto log
                    // bookmarks, which the watermark cache can answer for.
                    const local = await a.j.fact(work[kind](root, "on A"));
                    const localHash = a.j.hash(local);
                    await waitForFrames(streams, "any", delivers(localHash), deliveryDeadlineMs, "with A's own save");
                    const logReadsBefore = configuration.feedLog ? a.feedLog.stats().logReads : 0;

                    // The save under test, on B.
                    const remote = await b.j.fact(work[kind](root, "on B"));
                    const remoteHash = b.j.hash(remote);
                    await waitForFrames(streams, "any", delivers(remoteHash), deliveryDeadlineMs, "with B's save");

                    if (configuration.feedLog) {
                        // The read that delivered it was served by the log.
                        expect(a.feedLog.stats().logReads).toBeGreaterThan(logReadsBefore);
                    }
                }
                finally {
                    streams.forEach(s => s.close());
                    await a.stop();
                    await b.stop();
                }
            });
        }
    }

    it("delivers a save another process committed while this one's listener was down", async () => {
        const name = `xp-a-${suffix}`;
        const a = await startServer({}, name);
        const b = await startServer({});
        const { Client } = require('pg');
        const admin = new Client({ connectionString });
        await admin.connect();
        const streams = [];
        try {
            const root = await a.j.fact(new Root(`root-down-${Math.random()}`));
            const rootHash = a.j.hash(root);
            const feedHashes = await registerFeeds(a.port, specifications.positive(rootHash));
            for (const feedHash of feedHashes) {
                const stream = openStream(a.port, feedHash);
                await stream.opened;
                streams.push(stream);
            }
            await waitForFrames(streams, "all", isSync, deliveryDeadlineMs, "SYNC");
            // A's own save proves its listener is up (the stream session's
            // listeners are registered, which starts it) before it is cut.
            const local = await a.j.fact(new Item(root, "on A"));
            await waitForFrames(streams, "any", delivers(a.j.hash(local)), deliveryDeadlineMs, "with A's own save");

            // Cut A's listening connection, and save on B before A can have
            // listened again: the notification B's commit sends reaches no
            // session of A's.
            // The listener's last statement is its LISTEN or a heartbeat.
            const { rows } = await admin.query(
                `SELECT pg_terminate_backend(pid) FROM pg_stat_activity ` +
                `WHERE application_name = $1 AND (query LIKE 'LISTEN%' OR query = 'SELECT 1')`, [name]);
            expect(rows.length).toBeGreaterThan(0);
            const remote = await b.j.fact(new Item(root, "on B while A is deaf"));
            await waitForFrames(streams, "any", delivers(b.j.hash(remote)), deliveryDeadlineMs, "with B's save");
        }
        finally {
            streams.forEach(s => s.close());
            await admin.end();
            await a.stop();
            await b.stop();
        }
    });
});
