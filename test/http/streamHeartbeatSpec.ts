import { EventEmitter } from "events";
import express from "express";
import { Server } from "http";
import { AddressInfo } from "net";

import {
    AuthorizationRules,
    buildModel,
    dehydrateFact,
    FactManager,
    FeedCache,
    FeedResponse,
    FetchConnection,
    MemoryStore,
    NetworkNoOp,
    NoOpTracer,
    ObservableSource,
    PassThroughFork,
    Trace,
    Tracer,
    User
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { FeedStreamSessionConfig } from "../../src/feeds/feed-stream-session";
import { HttpRouter, RequestUser } from "../../src/http/router";
import { Stream } from "../../src/http/stream";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// Issue #85. A streaming `GET /feeds/:hash` used to notice a departed reader
// through exactly two things: `req` emitting `close`, and a five-minute timer
// written as a literal in the handler. Behind a TLS-terminating ingress that
// does not pass the client's disconnect upstream, `req` never closes, so every
// abandoned stream lived the full five minutes, holding its session, its
// inverse listeners, and its share of the feed queries every save wakes.
//
// These tests drive the real route — `router.handler`, so the Express layer,
// the CORS middleware and `getOrStream` all run — with a fake request and a
// fake response, which is what lets them control the socket's behavior and run
// the clock forward. The reason a stream ended is only observable in the line
// the handler writes when it ends, so they read it from a captured tracer, the
// way `streamLogVolumeSpec` reads it from the console.

class TraceCapture implements Tracer {
    readonly lines: string[] = [];

    info(message: string): void {
        this.lines.push(message);
    }

    warn(message: string): void {
        this.lines.push(message);
    }

    error(error: any): void {
        this.lines.push(String(error));
    }

    dependency<T>(_name: string, _data: string, operation: () => Promise<T>): Promise<T> {
        return operation();
    }

    metric(): void { }

    counter(): void { }

    /** The line the handler writes when the stream ends, or null until it has. */
    get endLine(): string | null {
        return this.lines.find(line => line.indexOf("Stream ended") >= 0) ?? null;
    }
}

/**
 * The parts of an Express request this route reads, as an event emitter, so a
 * test can withhold the `close` event an ingress fails to deliver.
 */
class FakeRequest extends EventEmitter {
    readonly method = "GET";
    readonly headers: { [key: string]: string } = {
        accept: "application/x-jinaga-feed-stream"
    };
    readonly query: any = {};
    params: any = {};

    constructor(public url: string, user: RequestUser | null) {
        super();
        (this as any).user = user;
    }

    get(name: string): string | undefined {
        return this.headers[name.toLowerCase()];
    }
}

/**
 * The parts of an Express response this route writes to. `write` is where the
 * heartbeat lands, so it records every chunk and can be made to fail the two
 * ways a dead socket fails: by throwing, and by reporting the error to the
 * write callback.
 */
class FakeResponse extends EventEmitter {
    readonly locals: { [key: string]: any } = {};
    readonly headers: { [key: string]: string } = {};
    readonly chunks: string[] = [];
    readonly socket = { end: () => { } };
    failWrites: "no" | "throw" | "callback" = "no";

    type(_value: string): this {
        return this;
    }

    set(name: string, value: string): this {
        this.headers[name] = value;
        return this;
    }

    flushHeaders(): void { }

    write(chunk: string, callback?: (error?: Error | null) => void): boolean {
        if (this.failWrites === "throw") {
            throw new Error("write after end");
        }
        this.chunks.push(chunk);
        if (this.failWrites === "callback") {
            callback?.(new Error("EPIPE"));
            return false;
        }
        callback?.(null);
        return true;
    }

    status(_code: number): this {
        return this;
    }

    send(_body: any): this {
        return this;
    }

    /** Only the heartbeats, which are the chunks that carry no message. */
    get heartbeats(): string[] {
        return this.chunks.filter(chunk => chunk === "\n");
    }
}

interface Driven {
    req: FakeRequest;
    res: FakeResponse;
    /** Set when the stream closed, whatever closed it. */
    ended: () => boolean;
    capture: TraceCapture;
}

function makeRouter(
    feedStream: Partial<FeedStreamSessionConfig>,
    stream: Stream<FeedResponse> | null
): HttpRouter {
    const store = new MemoryStore();
    const factManager = new FactManager(
        new PassThroughFork(store), new ObservableSource(store), store, new NetworkNoOp(), []);
    const model = buildModel(b => b.type(User));
    const authorization = new AuthorizationKeystore(
        factManager, store, new MemoryKeystore(), new AuthorizationRules(model), null);
    const router = new HttpRouter(factManager, authorization, new FeedCache(), "*", feedStream);
    // Only the feed lookup is stubbed, so the handler under test is the real
    // one and the test controls what the stream delivers.
    (router as any).streamFeed = () => Promise.resolve(stream);
    (router as any).feed = () => Promise.resolve(null);
    return router;
}

/** Issue the streaming request and let the handler attach its handlers. */
async function drive(router: HttpRouter, stream: Stream<FeedResponse> | null): Promise<Driven> {
    const capture = new TraceCapture();
    Trace.configure(capture);

    let ended = false;
    stream?.done(() => { ended = true; });

    const req = new FakeRequest("/feeds/feed-hash", null);
    const res = new FakeResponse();
    router.handler(req as any, res as any, ((error?: any) => {
        if (error) {
            throw error;
        }
    }) as any);

    // The handler attaches its listeners inside the stream method's `then`.
    await flushMicrotasks();

    return { req, res, ended: () => ended, capture };
}

/**
 * Fake timers, minus `performance`, which this runtime holds read-only and
 * which neither the handler nor these tests read.
 */
function useFakeTimers(): void {
    // The `doNotFake` option is Jest 28's; the `@types/jest` this repository
    // pins is 27's, which types the argument as the old mode string, hence the
    // cast. Without the option, installing fake timers fails on this runtime,
    // where `performance` is not writable.
    (jest.useFakeTimers as (config: unknown) => void)({ doNotFake: ["performance"] });
}

async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 20; i++) {
        await Promise.resolve();
    }
}

describe("feed stream lifetime", () => {
    afterEach(() => {
        Trace.configure(new NoOpTracer());
        jest.useRealTimers();
    });

    // Issue #85 acceptance 5. The default is the literal the handler used to
    // hold, so a deployment that configures neither setting behaves as before.
    it("times out at five minutes when the deployment configures nothing", async () => {
        useFakeTimers();
        const stream = new Stream<FeedResponse>();
        const driven = await drive(makeRouter({}, stream), stream);

        jest.advanceTimersByTime(5 * 60 * 1000 - 1);
        expect(driven.ended()).toBe(false);

        jest.advanceTimersByTime(1);
        expect(driven.ended()).toBe(true);
        expect(driven.capture.endLine).toContain("timeout");
    });

    // Issue #85 acceptance 1, the bound itself. The listener half is below,
    // against a real session.
    it("times out at the configured time instead", async () => {
        useFakeTimers();
        const stream = new Stream<FeedResponse>();
        const driven = await drive(makeRouter({ streamTimeoutMs: 1000 }, stream), stream);

        jest.advanceTimersByTime(999);
        expect(driven.ended()).toBe(false);

        jest.advanceTimersByTime(1);
        expect(driven.ended()).toBe(true);
        expect(driven.capture.endLine).toContain("timeout");
    });
});

describe("feed stream heartbeat", () => {
    afterEach(() => {
        Trace.configure(new NoOpTracer());
        jest.useRealTimers();
    });

    // Issue #85 acceptance 2, the cadence. What a client makes of the blank
    // lines is the test below, against jinaga.js itself.
    it("writes a blank line every interval to an idle stream", async () => {
        useFakeTimers();
        const stream = new Stream<FeedResponse>();
        const driven = await drive(
            makeRouter({ heartbeatIntervalMs: 100, streamTimeoutMs: 60000 }, stream), stream);

        expect(driven.res.heartbeats).toHaveLength(0);

        jest.advanceTimersByTime(350);

        expect(driven.res.heartbeats).toEqual(["\n", "\n", "\n"]);
        // Nothing but heartbeats: an idle feed delivered no message.
        expect(driven.res.chunks).toEqual(driven.res.heartbeats);
        expect(driven.ended()).toBe(false);
    });

    // Issue #85 acceptance 3. `req` never emits `close` in either of these,
    // which is the whole point: that is the event the ingress swallows.
    it("ends as a client disconnect when a heartbeat write throws", async () => {
        useFakeTimers();
        const stream = new Stream<FeedResponse>();
        const driven = await drive(
            makeRouter({ heartbeatIntervalMs: 100, streamTimeoutMs: 60000 }, stream), stream);
        driven.res.failWrites = "throw";

        jest.advanceTimersByTime(100);

        expect(driven.ended()).toBe(true);
        expect(driven.capture.endLine).toContain("client disconnect");
    });

    it("ends as a client disconnect when a heartbeat write reports an error", async () => {
        useFakeTimers();
        const stream = new Stream<FeedResponse>();
        const driven = await drive(
            makeRouter({ heartbeatIntervalMs: 100, streamTimeoutMs: 60000 }, stream), stream);
        driven.res.failWrites = "callback";

        jest.advanceTimersByTime(100);

        expect(driven.ended()).toBe(true);
        expect(driven.capture.endLine).toContain("client disconnect");
    });

    it("ends as a client disconnect when the response emits error", async () => {
        useFakeTimers();
        const stream = new Stream<FeedResponse>();
        const driven = await drive(
            makeRouter({ heartbeatIntervalMs: 100, streamTimeoutMs: 60000 }, stream), stream);

        driven.res.emit("error", new Error("socket hang up"));

        expect(driven.ended()).toBe(true);
        expect(driven.capture.endLine).toContain("client disconnect");
    });

    it("ends as a client disconnect when the response emits close", async () => {
        useFakeTimers();
        const stream = new Stream<FeedResponse>();
        const driven = await drive(
            makeRouter({ heartbeatIntervalMs: 100, streamTimeoutMs: 60000 }, stream), stream);

        driven.res.emit("close");

        expect(driven.ended()).toBe(true);
        expect(driven.capture.endLine).toContain("client disconnect");
    });

    // Issue #85 acceptance 4, for every way a stream ends, because the clause
    // is "for any reason". The write-failure cases put the response back in
    // working order once the stream has ended, so that a heartbeat the handler
    // failed to clear would be recorded rather than swallowed by the very
    // failure that ended the stream.
    it.each([
        ["the feed itself", (stream: Stream<FeedResponse>, _driven: Driven) => stream.close()],
        ["the client", (_stream: Stream<FeedResponse>, driven: Driven) => driven.req.emit("close")],
        ["the timeout", (_stream: Stream<FeedResponse>, _driven: Driven) => jest.advanceTimersByTime(500)],
        ["the response closing", (_stream: Stream<FeedResponse>, driven: Driven) => driven.res.emit("close")],
        ["the response erroring", (_stream: Stream<FeedResponse>, driven: Driven) =>
            driven.res.emit("error", new Error("socket hang up"))],
        ["a heartbeat write that throws", (_stream: Stream<FeedResponse>, driven: Driven) => {
            driven.res.failWrites = "throw";
            jest.advanceTimersByTime(100);
            driven.res.failWrites = "no";
        }],
        ["a heartbeat write that reports an error", (_stream: Stream<FeedResponse>, driven: Driven) => {
            driven.res.failWrites = "callback";
            jest.advanceTimersByTime(100);
            driven.res.failWrites = "no";
        }]
    ])("writes no heartbeat after %s ends the stream", async (_name, end) => {
        useFakeTimers();
        const stream = new Stream<FeedResponse>();
        const driven = await drive(
            makeRouter({ heartbeatIntervalMs: 100, streamTimeoutMs: 500 }, stream), stream);

        end(stream, driven);
        expect(driven.ended()).toBe(true);
        const written = driven.res.heartbeats.length;

        jest.advanceTimersByTime(100 * 10);

        expect(driven.res.heartbeats).toHaveLength(written);
    });
});

// Issue #85 acceptance 1, the listener half. The bound above is measured
// against a stubbed feed; this one runs a real `FeedStreamSession` over a real
// in-memory `FactManager`, because what the timeout has to release is the
// session's registration with that manager. Real timers, since the
// configured bound is a second and the session's own startup is asynchronous.
class Post {
    public static Type = "heartbeat.Post" as const;
    public type = Post.Type;
    constructor(public author: User, public body: string) { }
}

const sessionModel = buildModel(b => b
    .type(User)
    .type(Post, m => m.predecessor("author", User))
);

function feedInput(authorHash: string): string {
    return (
        `let p: Jinaga.User = #${authorHash}\n` +
        `(p: Jinaga.User) {\n` +
        `    post: heartbeat.Post [\n` +
        `        post->author: Jinaga.User = p\n` +
        `    ]\n` +
        `} => post`
    );
}

async function waitFor(condition: () => boolean): Promise<void> {
    for (let attempt = 0; attempt < 500 && !condition(); attempt++) {
        await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
    expect(condition()).toBe(true);
}

async function makeSessionHarness(feedStream: Partial<FeedStreamSessionConfig>) {
    const storage = new MemoryStore();
    const keystore = new MemoryKeystore();
    const userIdentity = { provider: "mock", id: "heartbeat-subscriber" };
    const userFact = await keystore.getOrCreateUserFact(userIdentity);
    const author = new User(userFact.fields.publicKey);
    const authorRef = dehydrateFact(author)[0];

    const factManager = new FactManager(
        new PassThroughFork(storage), new ObservableSource(storage), storage, new NetworkNoOp(), []);
    const authorization = new AuthorizationKeystore(
        factManager, storage, keystore,
        new AuthorizationRules(sessionModel).any(User).any(Post), null);
    const router = new HttpRouter(factManager, authorization, new FeedCache(), "*", feedStream);
    const requestUser: RequestUser = {
        provider: userIdentity.provider, id: userIdentity.id, profile: {} as any
    };

    await factManager.save(dehydrateFact(author).map(f => ({ fact: f, signatures: [] })));
    const feedsResponse = await (router as any).feeds(requestUser, feedInput(authorRef.hash));
    const feedHash: string = feedsResponse.feeds[0];

    return { router, factManager, feedHash, requestUser };
}

describe("feed stream timeout against a real session", () => {
    afterEach(() => {
        Trace.configure(new NoOpTracer());
    });

    it("releases the session's inverse listeners when the stream times out", async () => {
        const h = await makeSessionHarness({ streamTimeoutMs: 1000, heartbeatIntervalMs: 0 });
        const addSpy = jest.spyOn(h.factManager, "addSpecificationListener");
        const removeSpy = jest.spyOn(h.factManager, "removeSpecificationListener");

        const capture = new TraceCapture();
        Trace.configure(capture);

        const req = new FakeRequest(`/feeds/${h.feedHash}`, h.requestUser);
        const res = new FakeResponse();
        h.router.handler(req as any, res as any, ((error?: any) => {
            if (error) {
                throw error;
            }
        }) as any);

        // The session registers its listeners while it backfills.
        await waitFor(() => addSpy.mock.calls.length > 0);
        expect(removeSpy).not.toHaveBeenCalled();

        await waitFor(() => capture.endLine !== null);
        expect(capture.endLine).toContain("timeout");

        const added = addSpy.mock.results.map(result => result.value);
        const removed = removeSpy.mock.calls.map(call => call[0]);
        expect(added.length).toBeGreaterThan(0);
        expect(removed).toEqual(expect.arrayContaining(added));
        expect(removed).toHaveLength(added.length);

        addSpy.mockRestore();
        removeSpy.mockRestore();
    });
});

// Issue #85 acceptance 2, the client half. The cadence is measured above; what
// this one establishes is that the blank lines cost a reader nothing, and it
// establishes it against jinaga.js's own `FetchConnection` reading a real
// socket rather than against a copy of its parsing rule. Real timers, because
// the client is a real HTTP client.
describe("heartbeats and a jinaga.js client", () => {
    const servers: Server[] = [];

    async function listen(
        feedStream: Partial<FeedStreamSessionConfig>,
        stream: Stream<FeedResponse>,
        written: string[]
    ): Promise<string> {
        const router = makeRouter(feedStream, stream);
        const app = express();
        // Record what the server put on the wire, so the run that is supposed
        // to interleave heartbeats can be shown to have interleaved them. A
        // client that reads the same messages either way says nothing unless
        // one of the two runs actually wrote blank lines.
        app.use((_req, res, next) => {
            const write = res.write.bind(res);
            (res as any).write = (chunk: any, ...rest: any[]) => {
                written.push(String(chunk));
                return (write as any)(chunk, ...rest);
            };
            next();
        });
        app.use(router.handler);
        const server = app.listen(0);
        servers.push(server);
        await new Promise<void>(resolve => server.once("listening", () => resolve()));
        return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }

    afterEach(async () => {
        const closing = servers.splice(0, servers.length);
        for (const server of closing) {
            server.closeAllConnections();
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    });

    /**
     * Deliver three messages spaced wider than the heartbeat interval, so a
     * server that writes heartbeats writes them between the messages, and
     * report what a jinaga.js client read.
     */
    async function messagesReadByClient(heartbeatIntervalMs: number): Promise<{
        received: FeedResponse[];
        heartbeatsWritten: number;
    }> {
        const stream = new Stream<FeedResponse>();
        const written: string[] = [];
        const baseUrl = await listen({ heartbeatIntervalMs, streamTimeoutMs: 60000 }, stream, written);

        const received: FeedResponse[] = [];
        const errors: Error[] = [];
        const connection = new FetchConnection(
            baseUrl, () => Promise.resolve({}), () => Promise.resolve(false));
        // A refresh interval longer than the test, so the client reads one
        // connection rather than reconnecting partway through.
        const disconnect = connection.getStream(
            `/feeds/feed-hash`,
            async response => { received.push(response as FeedResponse); },
            error => { errors.push(error); },
            60);

        try {
            for (let i = 0; i < 3; i++) {
                await new Promise<void>(resolve => setTimeout(resolve, 150));
                stream.feed({ references: [], bookmark: `bookmark-${i}` });
            }
            await waitFor(() => received.length === 3);
        } finally {
            disconnect();
            stream.close();
        }

        expect(errors).toEqual([]);
        return {
            received,
            heartbeatsWritten: written.filter(chunk => chunk === "\n").length
        };
    }

    it("delivers the same messages with heartbeats as without", async () => {
        const withHeartbeats = await messagesReadByClient(100);
        const withoutHeartbeats = await messagesReadByClient(0);

        // The messages crossed a wire that carried blank lines between them,
        // and a wire that carried none.
        expect(withHeartbeats.heartbeatsWritten).toBeGreaterThan(0);
        expect(withoutHeartbeats.heartbeatsWritten).toBe(0);

        expect(withHeartbeats.received).toEqual(withoutHeartbeats.received);
        expect(withHeartbeats.received).toEqual([
            { references: [], bookmark: "bookmark-0" },
            { references: [], bookmark: "bookmark-1" },
            { references: [], bookmark: "bookmark-2" }
        ]);
    });
});
