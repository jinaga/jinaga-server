import { defaultTrigger, DemandTracker, FeedLogTrigger, shapePays } from "../../src/feeds/feed-log/demand";
import { feedLogTrigger } from "../../src/feeds/feed-log/config";
import { formatLogBookmark, isLogBookmark, parseLogBookmark } from "../../src/feeds/feed-log/log-bookmark";
import { parseBookmarkPositions } from "../../src/util/bookmark";
import { WatermarkCache } from "../../src/feeds/feed-log/watermark-cache";

describe("feed log trigger", () => {
    let now = 0;
    const clock = () => now;
    const t: FeedLogTrigger = defaultTrigger;

    beforeEach(() => {
        now = 1_000_000;
    });

    it("decays reads, saving and writes with the horizon as time constant", () => {
        const demand = new DemandTracker({ ...t, horizonMs: 1000 }, clock);
        demand.recordFallbackRead("a", 5);
        demand.recordFallbackRead("a", 5);
        demand.recordWrites("a", 4);
        now += 1000;
        expect(demand.counts("a").reads).toBeCloseTo(2 * Math.exp(-1), 10);
        expect(demand.counts("a").saving).toBeCloseTo(2 * (5 - t.logReadMs) * Math.exp(-1), 10);
        expect(demand.counts("a").writes).toBeCloseTo(4 * Math.exp(-1), 10);
        now += 500;
        demand.recordFallbackRead("a", 5);
        expect(demand.counts("a").reads).toBeCloseTo(2 * Math.exp(-1.5) + 1, 10);
        expect(demand.counts("b").reads).toBe(0);
    });

    it("counts each read at what it cost against what the other path costs", () => {
        const demand = new DemandTracker(t, clock);
        // Before any log read is seen, a fallback read saves its cost less the prior log read.
        demand.recordFallbackRead("a", 10);
        expect(demand.counts("a").saving).toBeCloseTo(10 - t.logReadMs, 10);
        // A log read saves the fallback's running estimate less its own cost;
        // an empty one the watermark cache answers costs nothing.
        demand.recordLogRead("a", 2);
        expect(demand.counts("a").saving).toBeCloseTo(10 - t.logReadMs + (10 - 2), 10);
        demand.recordLogRead("a", 0);
        expect(demand.counts("a").saving).toBeCloseTo(10 - t.logReadMs + 8 + 10, 10);
        // Before either is seen, a log read saves the prior saving.
        demand.recordLogRead("b", 0);
        expect(demand.counts("b").saving).toBeCloseTo(t.logReadMs + t.readSavingMs, 10);
    });

    it("initializes once the observed saving, net of landing writes, exceeds the init cost", () => {
        const demand = new DemandTracker(t, clock);
        const f = 3;
        // Before an init is measured, its cost is the larger of the floor and initReadRatio fallback reads.
        const init = Math.max(t.initCostMs, t.initReadRatio * f);
        const n = Math.floor(init / (f - t.logReadMs)) + 1;
        for (let i = 1; i < n; i++) {
            demand.recordFallbackRead("a", f);
        }
        expect(demand.initCost("a")).toBe(init);
        expect(demand.shouldInitialize("a")).toBe(false);
        demand.recordFallbackRead("a", f);
        expect(demand.shouldInitialize("a")).toBe(true);
        // Enough landing writes to bring the net below the init cost again.
        demand.recordWrites("a", Math.ceil((n * (f - t.logReadMs) - init) / t.hitCostMs) + 1);
        expect(demand.shouldInitialize("a")).toBe(false);
        expect(demand.shouldEvict("a")).toBe(false);
        // And enough more that the log would cost more than it saves.
        demand.recordWrites("a", Math.ceil(init / t.hitCostMs) + 1);
        expect(demand.net("a")).toBeLessThan(0);
        expect(demand.shouldEvict("a")).toBe(true);
        // A measured init replaces the estimate.
        demand.recordInit("a", 1234);
        expect(demand.initCost("a")).toBe(1234);
    });

    it("logs the first instances of a shape only when their surplus repays the saves the shape pins", () => {
        const demand = new DemandTracker(t, clock);
        const f = 1;
        const init = Math.max(t.initCostMs, t.initReadRatio * f);
        const reads = Math.ceil(init / (f - t.logReadMs)) + 5;
        for (const key of ["a", "b"]) {
            for (let i = 0; i < reads; i++) {
                demand.recordFallbackRead(key, f);
            }
        }
        const surplus = 2 * (reads * (f - t.logReadMs) - init);
        // Saves of the pinned type whose overhead, logged, just exceeds the surplus of both.
        const saves = Math.floor(surplus / t.shapeCostMs) + 1;
        for (let i = 0; i < saves; i++) {
            demand.recordSave(["Post", "Comment"]);
        }
        demand.recordSave(["Comment"]);
        expect(demand.savesOf(["Post"])).toBeCloseTo(saves, 6);
        expect(demand.shapeCost(["Post"])).toBeCloseTo(saves * t.shapeCostMs, 6);
        expect(demand.shouldInitialize("a")).toBe(true);
        expect(demand.shapePays(["a", "b"], ["Post"])).toBe(false);
        expect(demand.shapePays(["a", "b"], ["Title"])).toBe(true);
        // Instances that do not repay their own init add nothing to the surplus.
        expect(shapePays([{ net: 11, init: 10 }, { net: 5, init: 10 }], 0.99)).toBe(true);
        expect(shapePays([{ net: 11, init: 10 }, { net: 5, init: 10 }], 1)).toBe(false);
    });

    it("infers landing writes from the fallback's pages once it has seen the end of the feed", () => {
        const demand = new DemandTracker(t, clock);
        // A reader catching up on history: a full page, then the rest.
        demand.observePage("a", 0, Array.from({ length: 100 }, (_, i) => i + 1), 100);
        demand.observePage("a", 100, [150, 160], 100);
        expect(demand.counts("a").writes).toBe(0);
        // Caught up: each tuple newer than any shown is a write.
        demand.observePage("a", 160, [170], 100);
        demand.observePage("a", 170, [], 100);
        // A second reader, behind, shows nothing new.
        demand.observePage("a", 100, [150, 160, 170], 100);
        demand.observePage("a", 170, [171, 172], 100);
        expect(demand.counts("a").writes).toBe(3);
        // A reader that starts caught up sets the mark from its bookmark.
        demand.observePage("b", 500, [], 100);
        demand.observePage("b", 500, [501], 100);
        expect(demand.counts("b").writes).toBe(1);
    });

    /**
     * K workers poll a queue every `periodMs`; each poll is an empty read
     * that costs the fallback `f` ms of connection time. No write lands. The
     * saving after n polls, a unit decaying per poll, is
     * K · (f − l) · Σ_{j<n} e^{−j·period/horizon}, and the trigger
     * initializes iff that passes max(initCostMs, initReadRatio · f).
     */
    function poll(K: number, f: number, periodMs: number, polls: number): boolean {
        const demand = new DemandTracker(t, clock);
        let initialized = false;
        for (let n = 0; n < polls; n++) {
            now += periodMs;
            for (let k = 0; k < K; k++) {
                demand.recordFallbackRead("q", f);
                initialized ||= demand.shouldInitialize("q");
            }
        }
        return initialized;
    }

    it("logs a queue polled every five minutes when its empty reads cost more than its init within a horizon", () => {
        const periodMs = 300_000, polls = 200;
        const sum = (1 - Math.exp(-polls * periodMs / t.horizonMs)) / (1 - Math.exp(-periodMs / t.horizonMs));
        for (const K of [1, 2, 5]) {
            for (const f of [0.6, 1.4, 5, 31, 100]) {
                const expected = K * (f - t.logReadMs) * sum > Math.max(t.initCostMs, t.initReadRatio * f);
                expect([K, f, poll(K, f, periodMs, polls)]).toEqual([K, f, expected]);
            }
        }
        // At the defaults: one worker every five minutes logs a queue whose
        // empty read costs more than about one millisecond.
        expect(poll(1, 1.4, periodMs, polls)).toBe(true);
        expect(poll(1, 100, periodMs, polls)).toBe(true);
        expect(poll(1, 0.6, periodMs, polls)).toBe(false);
    });

    it("leaves alone an instance read once an hour", () => {
        expect(poll(1, 1.4, 3_600_000, 50)).toBe(false);
        expect(poll(1, 100, 3_600_000, 50)).toBe(false);
    });

    it("changes its constants at runtime and refuses unusable ones", () => {
        const demand = new DemandTracker(t, clock);
        expect(demand.setTrigger({ horizonMs: 60_000, maxLogs: 3 })).toEqual({ ...t, horizonMs: 60_000, maxLogs: 3 });
        expect(() => demand.setTrigger({ horizonMs: 0 })).toThrow(RangeError);
        expect(() => demand.setTrigger({ hitCostMs: -1 })).toThrow(RangeError);
        expect(() => demand.setTrigger({ maxLogs: 1.5 })).toThrow(RangeError);
        expect(demand.current.horizonMs).toBe(60_000);
    });
});

describe("watermark cache", () => {
    it("answers empty only at or past a watermark a read offered, in the same generation", () => {
        const cache = new WatermarkCache();
        cache.listening();
        cache.offer(cache.begin(), "k", 7, 2, 40);
        expect(cache.answersEmpty("k", 2, 40)).toBe(true);
        expect(cache.answersEmpty("k", 2, 39)).toBe(false);
        expect(cache.answersEmpty("k", 1, 40)).toBe(false);
        expect(cache.answersEmpty("other", 2, 40)).toBe(false);
    });

    it("drops an entry when its instance is invalidated, and refuses an offer from a read that raced it", () => {
        const cache = new WatermarkCache();
        cache.listening();
        cache.offer(cache.begin(), "k", 7, 2, 40);
        const racing = cache.begin();           // a read begins, and sees W = 40
        cache.invalidate([7]);                   // an append commits W = 41
        expect(cache.answersEmpty("k", 2, 40)).toBe(false);
        cache.offer(racing, "k", 7, 2, 40);      // the stale read finishes
        expect(cache.answersEmpty("k", 2, 40)).toBe(false);
        cache.offer(cache.begin(), "k", 7, 2, 41);
        expect(cache.answersEmpty("k", 2, 40)).toBe(false);
        expect(cache.answersEmpty("k", 2, 41)).toBe(true);
    });

    it("keeps nothing while it is not listening, nor from a read begun before it listened", () => {
        const cache = new WatermarkCache();
        cache.offer(cache.begin(), "k", 7, 2, 40);
        expect(cache.answersEmpty("k", 2, 40)).toBe(false);
        const before = cache.begin();
        cache.listening();
        cache.offer(before, "k", 7, 2, 40);
        expect(cache.answersEmpty("k", 2, 40)).toBe(false);
        cache.offer(cache.begin(), "k", 7, 2, 40);
        expect(cache.answersEmpty("k", 2, 40)).toBe(true);
        cache.deaf();
        expect(cache.answersEmpty("k", 2, 40)).toBe(false);
        cache.listening();
        cache.offer(cache.begin(), "k", 7, 2, 40);
        cache.setEnabled(false);
        expect(cache.answersEmpty("k", 2, 40)).toBe(false);
    });

    it("after pruning, refuses offers from reads begun before", () => {
        const cache = new WatermarkCache();
        cache.listening();
        const old = cache.begin();
        cache.invalidate([7]);
        cache.prune();
        cache.offer(old, "k", 7, 2, 40);
        expect(cache.answersEmpty("k", 2, 40)).toBe(false);
        cache.offer(cache.begin(), "k", 7, 2, 40);
        expect(cache.answersEmpty("k", 2, 40)).toBe(true);
    });
});

describe("feed log configuration", () => {
    it("is off unless enabled", () => {
        expect(feedLogTrigger(undefined)).toBeNull();
        expect(feedLogTrigger({ enabled: false, horizonMs: 5 })).toBeNull();
    });

    it("defaults the trigger to the measured constants", () => {
        expect(feedLogTrigger({ enabled: true })).toEqual(defaultTrigger);
        expect(feedLogTrigger({ enabled: true, hitCostMs: 1.2 })).toEqual({ ...defaultTrigger, hitCostMs: 1.2 });
    });

    it("refuses settings that are not usable, and the read-rate window it replaced", () => {
        expect(() => feedLogTrigger({ enabled: true, horizonMs: -1 })).toThrow(RangeError);
        expect(() => feedLogTrigger({ enabled: true, initReads: 30 } as any)).toThrow(/replaced/);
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
