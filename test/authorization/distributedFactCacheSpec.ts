import { FactReference } from "jinaga";

import { DistributedFactCache } from "../../src/authorization/distributed-fact-cache";

// `POST /load` serves only what a feed already served to the same reader, and
// `DistributedFactCache` is the record it decides that from.
//
// `test/http/loadRefusalSpec.ts` drives the router for the cases it covers:
// a reader who was served the fact, a named reader and an anonymous one who
// were not, and a page served to someone else. Three parts of the record it
// does not reach, and they are the ones #402 reshapes: when a page stops
// admitting its reader, a page served to no reader, and references that come
// from two different pages.
//
// These hold the answers themselves, so they say nothing about how long a
// lookup takes. No timing assertion belongs in the suite.

const alice: FactReference = { type: "Jinaga.User", hash: "alice-hash" };
const bob: FactReference = { type: "Jinaga.User", hash: "bob-hash" };

function document(identifier: string): FactReference {
    return { type: "load.Document", hash: `${identifier}-hash` };
}

const threeMinutes = 1000 * 60 * 3;
const oneMinute = 1000 * 60;

describe("DistributedFactCache", () => {
    describe("a page served to no reader", () => {
        it("admits a named reader and an anonymous caller alike", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");

            cache.add([plan], null);

            expect(cache.includesAll([plan], alice)).toBe(true);
            expect(cache.includesAll([plan], bob)).toBe(true);
            expect(cache.includesAll([plan], null)).toBe(true);
        });

        it("does not make a page served to a reader admit anyone else", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");
            const memo = document("memo");

            cache.add([plan], null);
            cache.add([memo], alice);

            expect(cache.includesAll([memo], alice)).toBe(true);
            expect(cache.includesAll([memo], bob)).toBe(false);
            expect(cache.includesAll([memo], null)).toBe(false);
        });
    });

    describe("references that come from two pages", () => {
        it("admits a reader served each reference by a different page", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");
            const memo = document("memo");

            cache.add([plan], alice);
            cache.add([memo], alice);

            expect(cache.includesAll([plan, memo], alice)).toBe(true);
        });

        it("admits a reader served one reference by name and the other by a page served to no reader", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");
            const memo = document("memo");

            cache.add([plan], alice);
            cache.add([memo], null);

            expect(cache.includesAll([plan, memo], alice)).toBe(true);
        });

        it("refuses when one reference of several was never served", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");
            const memo = document("memo");
            const minutes = document("minutes");

            cache.add([plan], alice);
            cache.add([memo], alice);

            expect(cache.includesAll([plan, memo, minutes], alice)).toBe(false);
        });
    });

    describe("expiry", () => {
        beforeAll(() => {
            jest.useFakeTimers();
        });

        afterAll(() => {
            jest.useRealTimers();
        });

        beforeEach(() => {
            jest.setSystemTime(new Date("2026-12-26T00:00:00Z"));
        });

        it("stops admitting its reader five minutes after the page was served", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");

            cache.add([plan], alice);

            jest.setSystemTime(new Date("2026-12-26T00:04:00Z"));
            expect(cache.includesAll([plan], alice)).toBe(true);

            jest.setSystemTime(new Date("2026-12-26T00:06:00Z"));
            expect(cache.includesAll([plan], alice)).toBe(false);
        });

        it("stops admitting everyone five minutes after a page served to no reader", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");

            cache.add([plan], null);

            jest.setSystemTime(new Date("2026-12-26T00:06:00Z"));
            expect(cache.includesAll([plan], alice)).toBe(false);
            expect(cache.includesAll([plan], null)).toBe(false);
        });

        it("starts the five minutes again when the fact is served to the same reader again", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");

            cache.add([plan], alice);

            // Served again three minutes later, while the first page still
            // admits her.
            jest.advanceTimersByTime(threeMinutes);
            cache.add([plan], alice);

            // Six minutes from the first page, three from the second.
            jest.advanceTimersByTime(threeMinutes);
            expect(cache.includesAll([plan], alice)).toBe(true);

            // Nine minutes from the first, six from the second.
            jest.advanceTimersByTime(threeMinutes);
            expect(cache.includesAll([plan], alice)).toBe(false);
        });

        it("expires each page on its own clock, whichever was served first", () => {
            const cache = new DistributedFactCache();
            const plan = document("plan");
            const memo = document("memo");

            cache.add([plan], alice);
            jest.advanceTimersByTime(threeMinutes);
            cache.add([memo], alice);

            // Three minutes on, the first page has expired and the second has not.
            jest.advanceTimersByTime(threeMinutes);
            expect(cache.includesAll([plan], alice)).toBe(false);
            expect(cache.includesAll([memo], alice)).toBe(true);
            expect(cache.includesAll([plan, memo], alice)).toBe(false);

            jest.advanceTimersByTime(threeMinutes);
            expect(cache.includesAll([memo], alice)).toBe(false);
        });

        it("keeps a live entry that an expired one was served before", () => {
            // Serving the live fact again moves it behind the expired one, so
            // an expiry pass that stopped at the wrong entry would drop it.
            const cache = new DistributedFactCache();
            const plan = document("plan");
            const memo = document("memo");

            cache.add([memo], alice);
            jest.advanceTimersByTime(oneMinute);
            cache.add([plan], alice);
            jest.advanceTimersByTime(oneMinute * 2);
            cache.add([memo], alice);

            // Six minutes after `plan` was served, and four after `memo` was
            // served the second time.
            jest.advanceTimersByTime(oneMinute * 4);
            expect(cache.includesAll([plan], alice)).toBe(false);
            expect(cache.includesAll([memo], alice)).toBe(true);
        });

        it("expires a page served after the clock was stepped backward", () => {
            // `memo` is served before the step, so its time stays ahead of the
            // clock and it is still live when `plan`, behind it, expires.
            const cache = new DistributedFactCache();
            const plan = document("plan");
            const memo = document("memo");

            cache.add([memo], alice);
            jest.setSystemTime(new Date("2026-12-25T22:00:00Z"));
            cache.add([plan], alice);

            jest.advanceTimersByTime(oneMinute * 4);
            expect(cache.includesAll([plan], alice)).toBe(true);

            jest.advanceTimersByTime(oneMinute * 2);
            expect(cache.includesAll([plan], alice)).toBe(false);
        });
    });
});
