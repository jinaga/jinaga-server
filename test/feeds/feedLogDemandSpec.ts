import { DemandTracker } from "../../src/feeds/feed-log/demand";
import { feedLogThresholds } from "../../src/feeds/feed-log/config";
import { formatLogBookmark, isLogBookmark, parseLogBookmark } from "../../src/feeds/feed-log/log-bookmark";
import { parseBookmarkPositions } from "../../src/util/bookmark";

describe("feed log demand", () => {
    let now = 0;
    const clock = () => now;

    beforeEach(() => {
        now = 1_000_000;
    });

    it("counts reads within a sliding window", () => {
        const demand = new DemandTracker({ initReads: 3, windowMs: 1000, evictReads: 1 }, clock);
        expect(demand.record("a")).toBe(1);
        now += 400;
        expect(demand.record("a")).toBe(2);
        now += 400;
        expect(demand.record("a")).toBe(3);
        now += 300;
        // The first read is now more than a window old.
        expect(demand.count("a")).toBe(2);
        expect(demand.count("b")).toBe(0);
    });

    it("initializes at initReads and evicts below evictReads", () => {
        const demand = new DemandTracker({ initReads: 3, windowMs: 1000, evictReads: 2 }, clock);
        expect(demand.shouldInitialize(demand.record("a"))).toBe(false);
        expect(demand.shouldInitialize(demand.record("a"))).toBe(false);
        expect(demand.shouldInitialize(demand.record("a"))).toBe(true);
        expect(demand.shouldEvict("a")).toBe(false);
        now += 1001;
        demand.record("a");
        expect(demand.shouldEvict("a")).toBe(true);
    });

    it("changes thresholds at runtime, moving the default eviction threshold with initReads", () => {
        const demand = new DemandTracker({ initReads: 10, windowMs: 1000, evictReads: 5 }, clock);
        expect(demand.setThresholds({ initReads: 40 })).toEqual({ initReads: 40, windowMs: 1000, evictReads: 20 });
        expect(demand.setThresholds({ evictReads: 0, windowMs: 50 })).toEqual({ initReads: 40, windowMs: 50, evictReads: 0 });
        expect(() => demand.setThresholds({ initReads: 0 })).toThrow(RangeError);
        expect(() => demand.setThresholds({ evictReads: 41 })).toThrow(RangeError);
        expect(demand.current).toEqual({ initReads: 40, windowMs: 50, evictReads: 0 });
    });
});

describe("feed log configuration", () => {
    it("is off unless enabled", () => {
        expect(feedLogThresholds(undefined)).toBeNull();
        expect(feedLogThresholds({ enabled: false, initReads: 5 })).toBeNull();
    });

    it("defaults the thresholds", () => {
        expect(feedLogThresholds({ enabled: true })).toEqual({ initReads: 100, windowMs: 10000, evictReads: 50 });
    });

    it("refuses thresholds that are not usable", () => {
        expect(() => feedLogThresholds({ enabled: true, windowMs: -1 })).toThrow(RangeError);
        expect(() => feedLogThresholds({ enabled: true, initReads: 2, evictReads: 3 })).toThrow(RangeError);
    });
});

describe("feed log bookmark", () => {
    it("round-trips a generation and position", () => {
        const text = formatLogBookmark({ generation: 3, position: 57 });
        expect(parseLogBookmark(text)).toEqual({ generation: 3, position: 57 });
    });

    it("is never read as a fact-id bookmark, and a fact-id bookmark is never read as one", () => {
        const text = formatLogBookmark({ generation: 1, position: 2 });
        expect(isLogBookmark(text)).toBe(true);
        expect(parseBookmarkPositions(text)).toBeNull();
        for (const factBookmark of ["", "12", "12.11.3"]) {
            expect(isLogBookmark(factBookmark)).toBe(false);
            expect(parseLogBookmark(factBookmark)).toBeNull();
        }
    });
});
