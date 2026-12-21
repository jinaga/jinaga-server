/**
 * Sliding-window read counts per feed instance, and the decisions they drive:
 * initialize a log for an instance once its reads in the window reach
 * `initReads`, and evict it once they fall below `evictReads`. The gap
 * between the two thresholds is hysteresis, so an instance read at a rate
 * near one threshold does not flap between a log and the fallback.
 *
 * The counts are kept in this process. Several replicator processes sharing
 * one database each see only their own reads, so each decides on a share of
 * the demand. The log itself is shared through the database and stays
 * correct whichever process initializes or evicts it.
 */

export interface FeedLogThresholds {
    /** Reads within the window at which an instance gets a log. */
    initReads: number;
    /** The window, in milliseconds. */
    windowMs: number;
    /** Reads within the window below which a logged instance is evicted. */
    evictReads: number;
}

/** What an instance is pinned to, overriding demand. */
export type FeedLogMode = "auto" | "log" | "fallback";

export type DemandDecision = "initialize" | "none";

export class DemandTracker {
    private readonly reads = new Map<string, number[]>();

    constructor(
        private thresholds: FeedLogThresholds,
        private readonly now: () => number = Date.now
    ) {
        validateThresholds(thresholds);
    }

    get current(): FeedLogThresholds {
        return { ...this.thresholds };
    }

    setThresholds(thresholds: Partial<FeedLogThresholds>): FeedLogThresholds {
        const merged = { ...this.thresholds, ...thresholds };
        // A new initReads without an evictReads moves the eviction threshold
        // with it, as the configuration's own default does.
        if (thresholds.initReads !== undefined && thresholds.evictReads === undefined) {
            merged.evictReads = defaultEvictReads(merged.initReads);
        }
        validateThresholds(merged);
        this.thresholds = merged;
        return this.current;
    }

    /** Record one read and return how many reads the instance had within the window, this one included. */
    record(instanceKey: string): number {
        const at = this.now();
        let times = this.reads.get(instanceKey);
        if (!times) {
            times = [];
            this.reads.set(instanceKey, times);
        }
        times.push(at);
        return this.prune(times, at);
    }

    /** Reads of the instance within the window ending now. */
    count(instanceKey: string): number {
        const times = this.reads.get(instanceKey);
        if (!times) {
            return 0;
        }
        const n = this.prune(times, this.now());
        if (n === 0) {
            this.reads.delete(instanceKey);
        }
        return n;
    }

    shouldInitialize(readsInWindow: number): boolean {
        return readsInWindow >= this.thresholds.initReads;
    }

    shouldEvict(instanceKey: string): boolean {
        return this.count(instanceKey) < this.thresholds.evictReads;
    }

    private prune(times: number[], at: number): number {
        const cutoff = at - this.thresholds.windowMs;
        let drop = 0;
        while (drop < times.length && times[drop] <= cutoff) {
            drop++;
        }
        if (drop > 0) {
            times.splice(0, drop);
        }
        return times.length;
    }
}

export function defaultEvictReads(initReads: number): number {
    return Math.floor(initReads / 2);
}

export function validateThresholds(t: FeedLogThresholds): void {
    if (!Number.isInteger(t.initReads) || t.initReads < 1) {
        throw new RangeError(`feedLog.initReads must be a positive integer, so it cannot be ${t.initReads}.`);
    }
    if (!Number.isFinite(t.windowMs) || t.windowMs <= 0) {
        throw new RangeError(`feedLog.windowMs must be a positive number of milliseconds, so it cannot be ${t.windowMs}.`);
    }
    if (!Number.isInteger(t.evictReads) || t.evictReads < 0 || t.evictReads > t.initReads) {
        throw new RangeError(`feedLog.evictReads must be an integer from 0 to initReads (${t.initReads}), so it cannot be ${t.evictReads}.`);
    }
}
