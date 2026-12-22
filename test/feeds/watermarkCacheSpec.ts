import { WatermarkCache } from "../../src/feeds/feed-log/watermark-cache";
import { notificationLimit, notificationPayload } from "../../src/postgres/feed-log";

// The watermark cache answers a caught-up reader's read with an empty page.
// Each guard below keeps it from answering when the database might hold a
// tuple past the reader's position.
describe("watermark cache", () => {
    let clock: number;
    let cache: WatermarkCache;

    beforeEach(() => {
        clock = 1000;
        cache = new WatermarkCache(() => clock);
        cache.listening();
    });

    it("answers a bookmark at or past the watermark of the same generation", () => {
        cache.offer(cache.begin(), "k", 1, 3, 10);
        expect(cache.answersEmpty("k", 3, 10)).toBe(true);
        expect(cache.answersEmpty("k", 3, 12)).toBe(true);
        expect(cache.answersEmpty("k", 3, 9)).toBe(false);
    });

    it("does not answer a bookmark of another generation", () => {
        // A bookmark of an old generation restarts the new log from 0, which
        // may hold tuples the reader never had, whatever the position says.
        cache.offer(cache.begin(), "k", 1, 2, 5);
        expect(cache.answersEmpty("k", 1, 10)).toBe(false);
        expect(cache.answersEmpty("k", 3, 10)).toBe(false);
    });

    it("refuses what a read offers when the instance was invalidated after the read began", () => {
        const token = cache.begin();
        cache.invalidate([1]);
        cache.offer(token, "k", 1, 1, 5);
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
    });

    it("accepts what a read begun after the invalidation offers", () => {
        cache.invalidate([1]);
        cache.offer(cache.begin(), "k", 1, 1, 5);
        expect(cache.answersEmpty("k", 1, 5)).toBe(true);
    });

    it("never lowers a watermark when two reads offer out of order", () => {
        const first = cache.begin();
        const second = cache.begin();
        cache.offer(second, "k", 1, 1, 8);
        cache.offer(first, "k", 1, 1, 5);
        expect(cache.answersEmpty("k", 1, 7)).toBe(false);
        expect(cache.answersEmpty("k", 1, 8)).toBe(true);
    });

    it("drops the entry of an invalidated instance", () => {
        cache.offer(cache.begin(), "k", 1, 1, 5);
        cache.invalidate([1]);
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
    });

    it("drops every entry, and refuses reads begun before, when every instance is invalidated", () => {
        const token = cache.begin();
        cache.offer(cache.begin(), "k", 1, 1, 5);
        cache.clear();
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
        cache.offer(token, "k", 1, 1, 5);
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
    });

    it("keeps nothing while the listener is down, nor from reads begun before it listened again", () => {
        cache.offer(cache.begin(), "k", 1, 1, 5);
        cache.deaf();
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
        const before = cache.begin();
        cache.offer(before, "k", 1, 1, 5);
        cache.listening();
        cache.offer(before, "k", 1, 1, 5);
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
    });

    it("refuses reads begun before a prune, which forgot the invalidations they could race", () => {
        const token = cache.begin();
        cache.invalidate([1]);
        cache.prune();
        cache.offer(token, "k", 1, 1, 5);
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
    });

    it("stops answering once its listener has not been heard from for maxSilenceMs", () => {
        cache.timing = { heartbeatMs: 100, maxSilenceMs: 300 };
        cache.offer(cache.begin(), "k", 1, 1, 5);
        clock += 300;
        expect(cache.answersEmpty("k", 1, 5)).toBe(true);
        clock += 1;
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
        // A heartbeat sent at 1250 and answered confirms up to then.
        cache.confirm(1250);
        expect(cache.answersEmpty("k", 1, 5)).toBe(true);
    });

    it("answers nothing while disabled", () => {
        cache.offer(cache.begin(), "k", 1, 1, 5);
        cache.setEnabled(false);
        expect(cache.answersEmpty("k", 1, 5)).toBe(false);
    });
});

describe("feed log notification payload", () => {
    it("names the instances while the list fits", () => {
        expect(notificationPayload([3, 17, 42])).toBe("3,17,42");
    });

    it("names every instance once the list would pass the limit PostgreSQL allows", () => {
        const ids = Array.from({ length: 2000 }, (_, i) => 100000 + i);
        expect(ids.join(",").length).toBeGreaterThan(notificationLimit);
        expect(notificationLimit).toBeLessThan(8000);
        expect(notificationPayload(ids)).toBe("*");
    });
});
