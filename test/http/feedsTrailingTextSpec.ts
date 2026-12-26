import express from "express";
import { Server } from "http";
import { AddressInfo } from "net";

import {
    FactManager,
    FeedCache,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    ReferencesByName,
    Specification
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { HttpRouter } from "../../src/http/router";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// Issue #322. `feeds` in src/http/router.ts parsed a declaration and a
// specification and then stopped reading, never calling `parser.expectEnd()`.
// `readWithStreaming` behind POST /read, `write` behind POST /write, and
// `proofOf` behind the content read route all call it, so those three refuse
// text after the request and POST /feeds silently ignored it. A body ending in
// a second specification registered feeds for the first one and reported no
// error, while the same body on /read answered 400.
//
// The asymmetry is what these tests pin. Each case is posted to both routes
// from one body, so a refusal here is a refusal of the trailing text rather
// than of the specification, and /read is the standard POST /feeds is held to.

const DECLARATION = `
    let o1: Trailing.Office = { identifier: "office-1" }
`;

const SPECIFICATION = `
    (o1: Trailing.Office) {
        e1: Trailing.Employee [
            e1->office: Trailing.Office = o1
        ]
    } => {
        employee = e1
    }
`;

// A second specification after the first. This is the shape the issue reports:
// every token of it is well formed, so nothing but the end-of-input check can
// notice that the route read only the first one and answered for it.
const SECOND_SPECIFICATION = `
    (o1: Trailing.Office) {
        m1: Trailing.Manager [
            m1->office: Trailing.Office = o1
        ]
    } => {
        manager = m1
    }
`;

function body(trailing: string): string {
    return `${DECLARATION}\n${SPECIFICATION}${trailing}`;
}

// POST /feeds answers with the hashes of the feeds it registered. A body it
// accepted leaves feeds here; one it refused leaves none. Asserting on this as
// well as on the status is what separates "refused" from "answered 400 after
// registering the feeds anyway".
class RecordingFeedCache extends FeedCache {
    public registered: Specification[] = [];

    addFeeds(feeds: Specification[], namedStart: ReferencesByName): string[] {
        this.registered.push(...feeds);
        return super.addFeeds(feeds, namedStart);
    }
}

describe("text after the specification on POST /feeds", () => {
    let server: Server;
    let baseUrl: string;
    let feedCache: RecordingFeedCache;

    beforeEach(async () => {
        const store = new MemoryStore();
        feedCache = new RecordingFeedCache();
        const keystore = new MemoryKeystore();
        const factManager = new FactManager(
            new PassThroughFork(store), new ObservableSource(store), store, new NetworkNoOp(), []);
        // No authorization or distribution rules. Neither route consults them
        // before parsing, and leaving them out keeps a refusal here from being
        // confusable with a 403.
        const authorization = new AuthorizationKeystore(factManager, store, keystore, null, null);
        const router = new HttpRouter(factManager, authorization, feedCache, "*");

        const app = express();
        app.use(express.text());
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

    function post(path: string, trailing: string) {
        return fetch(`${baseUrl}${path}`, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: body(trailing)
        });
    }

    describe("a word after the specification", () => {
        const TRAILING_WORD = "\ngarbage\n";

        // Criterion 1. Red before the fix: the route answered 200 and
        // registered the feeds of the specification it did read.
        it("answers 400 on POST /feeds", async () => {
            const response = await post("/feeds", TRAILING_WORD);

            expect(response.status).toBe(400);
        });

        it("registers no feed", async () => {
            await post("/feeds", TRAILING_WORD);

            expect(feedCache.registered).toEqual([]);
        });

        // The parser's own message, rather than one this route composes, so
        // the two routes refuse the same body for the same stated reason.
        it("reports the same refusal /read reports for that body", async () => {
            const feeds = await post("/feeds", TRAILING_WORD);
            const read = await post("/read", TRAILING_WORD);
            const feedsBody = await feeds.text();

            expect(read.status).toBe(400);
            expect(feedsBody).toEqual(await read.text());
        });
    });

    describe("a second specification after the first", () => {
        const TRAILING_SPECIFICATION = `\n${SECOND_SPECIFICATION}`;

        // Red before the fix, and the case the issue reports: a client sends
        // two specifications, gets the feeds of the first, and is told
        // nothing. Well-formed trailing text is the one shape no error from
        // inside the parser can catch on its own.
        it("answers 400 on POST /feeds", async () => {
            const response = await post("/feeds", TRAILING_SPECIFICATION);

            expect(response.status).toBe(400);
        });

        it("registers no feed", async () => {
            await post("/feeds", TRAILING_SPECIFICATION);

            expect(feedCache.registered).toEqual([]);
        });
    });

    // Criterion 3. The control: it holds the declaration, the specification
    // and the route fixed and varies only the trailing text, so the refusals
    // above cannot be a route that refuses every body it is sent.
    describe("nothing after the specification", () => {
        it("registers a feed on POST /feeds", async () => {
            const response = await post("/feeds", "");

            expect(response.status).toBe(200);
            expect(feedCache.registered.length).toBeGreaterThan(0);
        });
    });

    // Criterion 2. `expectEnd()` skips whitespace before it looks for the end
    // of input, so a client that terminates its body with a newline — or with
    // the blank line a text editor leaves — is unaffected by the change.
    describe("only whitespace after the specification", () => {
        it.each([
            ["a newline", "\n"],
            ["a blank line", "\n\n"],
            ["spaces and a newline", "   \n"],
            ["a tab", "\t"]
        ])("registers a feed on POST /feeds for %s", async (_name, trailing) => {
            const response = await post("/feeds", trailing);

            expect(response.status).toBe(200);
            expect(feedCache.registered.length).toBeGreaterThan(0);
        });
    });
});
