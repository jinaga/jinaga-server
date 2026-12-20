/**
 * How fast one caller may make content requests (NF-3, #284).
 *
 * One option, because the problem has one axis: how many requests a minute
 * admits (Constitution, Article 1). Absence is not a value of it. A server
 * configured without the setting mounts no limiter at all, so there is no
 * "unlimited" state of a bucket to represent and none to forbid.
 */
export interface ContentRateLimit {
    requestsPerMinute: number;
}

const MillisecondsPerMinute = 60000;

/** One caller's bucket: the tokens it held, and when it held them. */
interface Bucket {
    tokens: number;
    at: number;
}

/**
 * A token bucket per caller, holding `requestsPerMinute` tokens and refilling
 * at that same rate.
 *
 * Capacity equals the rate, so a caller may spend a minute's worth at once and
 * a drained bucket refills in exactly one minute. That one window is what
 * {@link sweep} relies on.
 *
 * The clock is a parameter rather than a call to `Date.now`, so a test states
 * the passage of a minute instead of waiting one out.
 */
export class ContentRateLimiter {
    private readonly buckets = new Map<string, Bucket>();
    private lastSweep: number;

    constructor(
        private readonly requestsPerMinute: number,
        private readonly now: () => number = Date.now
    ) {
        // The same screen the configuration gets, because this class is
        // exported and a caller mounting their own router reaches the bucket
        // without passing through `JinagaServer.create`. A rate of `NaN`
        // admits every request and one of zero refuses every request with an
        // infinite retry, so neither may reach a bucket by any path. The rule
        // is stated once, below, and both entry points read it (Constitution,
        // Article 2); `create` still calls it in its own right, to fail before
        // any pool is opened.
        validateContentRateLimit({ requestsPerMinute });
        this.lastSweep = now();
    }

    /**
     * Take one token for `key`.
     *
     * Returns `undefined` where a token was available, and otherwise the whole
     * seconds until the bucket holds one, which is what `Retry-After` carries.
     * Rounded up, so a caller that waits exactly that long finds a token
     * rather than another refusal.
     */
    take(key: string): number | undefined {
        const now = this.now();
        this.sweep(now);
        const bucket = this.buckets.get(key);
        // An absent bucket is a full one. A caller the map has never seen and
        // one whose bucket has refilled are the same caller as far as the rate
        // is concerned, which is what lets `sweep` forget the second.
        const tokens = bucket === undefined
            ? this.requestsPerMinute
            : Math.min(
                this.requestsPerMinute,
                bucket.tokens + (now - bucket.at) * this.requestsPerMinute / MillisecondsPerMinute);
        if (tokens < 1) {
            // Recorded at this instant even though nothing was spent, so the
            // level carried forward is the refilled one and the refusal does
            // not re-credit the same elapsed time on the next request.
            this.buckets.set(key, { tokens, at: now });
            return Math.ceil(
                (1 - tokens) * MillisecondsPerMinute / this.requestsPerMinute / 1000);
        }
        this.buckets.set(key, { tokens: tokens - 1, at: now });
        return undefined;
    }

    /**
     * Forget the buckets that have refilled.
     *
     * A bucket at capacity answers exactly as an absent one does, so holding
     * it stores nothing (Constitution, Article 4) while growing the map by one
     * entry for every caller the process has ever served. A bucket untouched
     * for a whole window has provably refilled, whatever it held, so age alone
     * decides and no level has to be recomputed to find out.
     *
     * Once per window at most, so the cost falls on one request in a window
     * rather than on every one.
     */
    private sweep(now: number): void {
        if (now - this.lastSweep < MillisecondsPerMinute) {
            return;
        }
        this.lastSweep = now;
        for (const [key, bucket] of this.buckets) {
            if (now - bucket.at >= MillisecondsPerMinute) {
                this.buckets.delete(key);
            }
        }
    }
}

/**
 * Refuse a configuration whose rate is not a rate.
 *
 * The type admits any `number`, and a bucket of zero would refuse every
 * content request while one of `NaN` would admit every one: both by accident,
 * neither expressible as an intent. The representation cannot narrow `number`
 * to the positive integers, so the guard stands where the representation
 * stops (Constitution, Article 3).
 *
 * Omitting `contentRateLimit` is how a server says it wants no limit, so this
 * accepts absence and screens only a stated one.
 */
export function validateContentRateLimit(limit: ContentRateLimit | undefined): void {
    if (limit === undefined) {
        return;
    }
    const requestsPerMinute = limit.requestsPerMinute;
    if (!Number.isSafeInteger(requestsPerMinute) || requestsPerMinute <= 0) {
        throw new RangeError(
            "contentRateLimit.requestsPerMinute must be a positive integer no " +
            `greater than ${Number.MAX_SAFE_INTEGER}, so it cannot be ` +
            `${requestsPerMinute}. Omit contentRateLimit to leave content ` +
            "requests unlimited.");
    }
}
