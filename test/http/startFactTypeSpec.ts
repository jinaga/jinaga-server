import express from "express";
import { Server } from "http";
import { AddressInfo } from "net";

import {
    FactManager,
    FactReference,
    FeedCache,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    ProjectedResult,
    Specification
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { HttpRouter } from "../../src/http/router";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

// Issue #347. Both routes resolve a request's start facts with `selectStart`,
// which finds the declared fact of the same name as each given. A client may
// declare a fact of any type under that name, so the one thing the binding can
// get wrong is the type.
//
// `POST /feeds` compared the types itself and answered 400. `POST /read`
// compared nothing and handed the mistyped reference to the store, which is
// entitled to refuse a start fact of the wrong type: `PostgresStore` does so
// (`validateGiven`), and the router classifies that refusal as neither
// `Invalid` nor `Forbidden`, so `handleError` answers 500 where `/feeds`
// answers 400 for the same request. `MemoryStore` does not refuse it at all,
// so here the read was simply answered.
//
// The check is now one statement, in `selectStart`, which both routes reach.
// These tests hold both routes to the same answer for the same request.

const SPECIFICATION = `
    (o: StartFactType.Office) {
        e: StartFactType.Employee [
            e->office: StartFactType.Office = o
        ]
    } => e
`;

// `o` is declared as an Employee, under the name the specification's Office
// given carries. Nothing else about the request differs from the control.
const MISTYPED_DECLARATION = `
    let o: StartFactType.Employee = { identifier: "not-an-office" }
`;

// The control: the same name bound to a fact of the given's own type. It
// shares the specification, the fact types and the declared name with the
// request above, so a 400 there and a 200 here can only be the declared type.
const WELL_TYPED_DECLARATION = `
    let o: StartFactType.Office = { identifier: "office-1" }
`;

// Records every read and feed the router asks of storage, so that a refusal
// can be shown to happen before the store is reached rather than inside it.
class RecordingStore extends MemoryStore {
    public readSpecifications: Specification[] = [];
    public feedSpecifications: Specification[] = [];

    read(start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
        this.readSpecifications.push(specification);
        return super.read(start, specification);
    }

    feed(feed: Specification, start: FactReference[], bookmark: string) {
        this.feedSpecifications.push(feed);
        return super.feed(feed, start, bookmark);
    }
}

describe("a start fact of the wrong type on /read and POST /feeds", () => {
    let server: Server;
    let baseUrl: string;
    let store: RecordingStore;

    beforeEach(async () => {
        store = new RecordingStore();
        const keystore = new MemoryKeystore();
        const factManager = new FactManager(
            new PassThroughFork(store), new ObservableSource(store), store, new NetworkNoOp(), []);
        // No authorization or distribution rules: neither route consults them
        // before it selects its start facts, and leaving them out keeps a
        // refusal here from being confusable with a 403.
        const authorization = new AuthorizationKeystore(factManager, store, keystore, null, null);
        const router = new HttpRouter(factManager, authorization, new FeedCache(), "*");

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

    function post(path: string, declaration: string) {
        return fetch(`${baseUrl}${path}`, {
            method: "POST",
            headers: { "Content-Type": "text/plain" },
            body: `${declaration}\n${SPECIFICATION}`
        });
    }

    // Criterion 1.
    it("answers 400 on /read, naming both types", async () => {
        const response = await post("/read", MISTYPED_DECLARATION);
        const body = await response.text();

        expect(response.status).toBe(400);
        // Both types, which is what distinguishes this refusal from any other
        // 400 the route can produce and tells the client what to change.
        expect(body).toContain("StartFactType.Employee");
        expect(body).toContain("StartFactType.Office");
    });

    it("reads nothing from storage for a mistyped /read", async () => {
        await post("/read", MISTYPED_DECLARATION);

        expect(store.readSpecifications).toEqual([]);
        expect(store.feedSpecifications).toEqual([]);
    });

    // The same request, and the same answer, from the route that already
    // checked. Criterion 1 is that the two agree.
    it("answers 400 on POST /feeds, naming both types", async () => {
        const response = await post("/feeds", MISTYPED_DECLARATION);
        const body = await response.text();

        expect(response.status).toBe(400);
        expect(body).toContain("StartFactType.Employee");
        expect(body).toContain("StartFactType.Office");
    });

    it("does not report either refusal as a server error", async () => {
        const read = await post("/read", MISTYPED_DECLARATION);
        const feeds = await post("/feeds", MISTYPED_DECLARATION);

        expect(read.status).not.toBe(500);
        expect(feeds.status).not.toBe(500);
    });

    // The control. Without it, every test above would pass for a route that
    // refused every request it received.
    describe("the same name bound to a fact of the given's own type", () => {
        it("answers /read and reaches storage", async () => {
            const response = await post("/read", WELL_TYPED_DECLARATION);

            expect(response.status).toBe(200);
            expect(store.readSpecifications).toHaveLength(1);
        });

        it("registers a feed on POST /feeds", async () => {
            const response = await post("/feeds", WELL_TYPED_DECLARATION);

            expect(response.status).toBe(200);
        });
    });
});
