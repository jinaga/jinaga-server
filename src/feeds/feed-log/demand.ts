/**
 * The cost-based trigger: per feed instance, the database time its reads
 * actually cost on the path that served them, what a log would have cost
 * instead, the writes that land in it, and the decisions they drive.
 *
 * Costs are milliseconds of database connection time: the wall time of the
 * statements a read runs, from checkout to release. That is the resource a
 * worker's mostly empty reads consume, and it is what the store can observe
 * for each read without asking Postgres. Every read counts, empty or not.
 *
 * Per instance the tracker keeps a running estimate of what one fallback read
 * costs (observed on every read the fallback serves) and of what one log read
 * costs (observed on every read a log serves; zero when the watermark cache
 * answers without a connection). Each read adds to a decayed saving the
 * difference between the path it did not take and the one it took:
 *
 *     fallback read costing f:  S += f − l̂        log read costing l:  S += f̂ − l
 *
 * Decayed landing writes W cost `hitCostMs` each in a log, so the net saving
 * over the horizon is `net = S − W · hitCostMs`. The past horizon stands for
 * the next one:
 *
 * - initialize when net exceeds the instance's init cost: the connection
 *   time it held when it was last initialized, or else the probe's estimate
 *   (below), and never before one of the two is known; and, for the first
 *   log of a shape in this process, only when
 *   the instances of the shape that each qualify together repay the shape:
 *   Σ (net − init) > shapeCostMs · F, F the decayed saves of the types the
 *   shape pins (`shapePays`);
 * - evict when net < 0, or when the shape's logged instances together save
 *   less than the shape costs, or beyond `maxLogs` logs, least recently read
 *   first.
 *
 * The init cost is the hysteresis: a log is made only when it repays its
 * init within one horizon, and kept while it saves anything. An idle log,
 * read and written rarely, costs almost nothing and is kept until the budget
 * needs its place.
 *
 * The init probe. A backfill appends every tuple of the feed and, for each
 * statement of up to 10,000 rows, walks what the feed's written join order
 * walks; neither depends on what a caught-up read costs, which is bounded
 * whatever the history. So before an instance's first init the store counts
 * its tuples once, with the backfill's join order and no ordering or limit
 * (`recordProbe`): N tuples, in a statement that took T ms. The init then costs
 *
 *     initCostMs + initTupleMs · N + initScanRatio · T · (⌊N / 10 000⌋ + 1)
 *
 * (integration-test/load/RESULTS.md, "Feed-log setup cost"). The probe runs
 * once per instance, when net first exceeds `initCostMs`, the least an init
 * can cost, and its result is kept with the instance's counts. It costs T,
 * which is at most what the init's walk costs: a few percent of the init of
 * a feed that backfills many tuples, and most of the init of one that walks
 * a long history to backfill few. A count that runs past `probeTimeoutMs`
 * is stopped, and the init then costs at least what that walk would
 * (`recordProbeExceeded`), which the trigger takes as its cost.
 *
 * Reads are the store's reads, after `AuthorizationKeystore.feedOnce` has
 * merged identical ones in flight, so they are what a log would serve. Writes
 * that land are counted exactly while the instance is logged (the write
 * path's inverses name it). Without a log nothing runs those inverses, so
 * they are inferred from the fallback's pages: a tuple whose newest fact is
 * newer than any the instance has shown is a new one. That sees appends, not
 * removals: a completion that removes a tuple from a negative feed shows on
 * no page of that feed. The estimate is therefore optimistic for negative
 * feeds until a log exists, and the exact count then corrects it.
 *
 * The counts are kept in this process, which the server assumes is the only
 * one on its database, so they see every read and save.
 */

export interface FeedLogTrigger {
    /** Time constant of the decay, in milliseconds. */
    horizonMs: number;
    /** What an init costs besides its tuples and its walk: the least it can cost. */
    initCostMs: number;
    /** What an init costs per tuple it backfills. */
    initTupleMs: number;
    /** What an init's walk of the feed costs, per statement of the backfill, as a multiple of the probe's count. */
    initScanRatio: number;
    /** The longest the init probe's count may run. */
    probeTimeoutMs: number;
    /** What a fallback read saves over a log read, before either has been observed for the instance. */
    readSavingMs: number;
    /** What a log read costs, before one has been observed for the instance. */
    logReadMs: number;
    /** Cost of one write landing in a logged instance. */
    hitCostMs: number;
    /** Cost per save of a type a logged shape pins. */
    shapeCostMs: number;
    /** Logs this process keeps at most; beyond it, the least recently read are evicted. */
    maxLogs: number;
    /** How often eviction is considered, in milliseconds. */
    sweepMs: number;
}

/** What an instance is pinned to, overriding demand. */
export type FeedLogMode = "auto" | "log" | "fallback";

/** Measured on this branch (integration-test/load/RESULTS.md); connection milliseconds. */
export const defaultTrigger: FeedLogTrigger = {
    horizonMs: 21_600_000,
    initCostMs: 6,
    initTupleMs: 0.023,
    initScanRatio: 1.1,
    probeTimeoutMs: 5_000,
    readSavingMs: 0.5,
    logReadMs: 0.8,
    hitCostMs: 1,
    shapeCostMs: 0.3,
    maxLogs: 10_000,
    sweepMs: 60_000
};

/** Weight of a new observation in an instance's running estimate of a read's cost. */
const estimateWeight = 0.3;

/** Rows per statement of a backfill (`backfillPage` in `postgres/feed-log.ts`). */
export const backfillRows = 10000;

/**
 * What the init probe found: the feed's tuples and the connection time their
 * count took, or, when the count ran past its budget, that budget.
 */
type Probe = { tuples: number; ms: number } | { exceededMs: number };

interface Decayed {
    reads: number;
    saving: number;
    writes: number;
    /** When the decayed fields were last brought up to date. */
    at: number;
    lastRead: number;
    /** The newest fact id a page of this instance has shown, or null before the end of the feed was seen. */
    highWater: number | null;
    fallbackMs: number | null;
    logMs: number | null;
    initMs: number | null;
    probe: Probe | null;
}

export class DemandTracker {
    private readonly instances = new Map<string, Decayed>();
    private readonly saves = new Map<string, { n: number; at: number }>();

    constructor(
        private trigger: FeedLogTrigger,
        private readonly now: () => number = Date.now
    ) {
        validateTrigger(trigger);
    }

    get current(): FeedLogTrigger {
        return { ...this.trigger };
    }

    setTrigger(trigger: Partial<FeedLogTrigger>): FeedLogTrigger {
        const merged = { ...this.trigger, ...trigger };
        validateTrigger(merged);
        this.trigger = merged;
        return this.current;
    }

    /** A read the fallback served, costing `ms` of connection time. */
    recordFallbackRead(key: string, ms: number): void {
        const d = this.read(key);
        d.saving += ms - this.logEstimate(d);
        d.fallbackMs = d.fallbackMs === null ? ms : d.fallbackMs + estimateWeight * (ms - d.fallbackMs);
    }

    /** A read a log served, costing `ms` of connection time (zero from the watermark cache). */
    recordLogRead(key: string, ms: number): void {
        const d = this.read(key);
        d.saving += this.fallbackEstimate(d) - ms;
        d.logMs = d.logMs === null ? ms : d.logMs + estimateWeight * (ms - d.logMs);
    }

    /** What initializing the instance cost, in connection time. */
    recordInit(key: string, ms: number): void {
        this.entry(key).initMs = ms;
    }

    /** The init probe counted `tuples` tuples in the feed in `ms` of connection time. */
    recordProbe(key: string, tuples: number, ms: number): void {
        this.entry(key).probe = { tuples, ms };
    }

    /** The init probe's count ran past `ms`, its timeout, and was stopped. */
    recordProbeExceeded(key: string, ms: number): void {
        this.entry(key).probe = { exceededMs: ms };
    }

    /**
     * Whether to probe the instance's init cost now: it has never been
     * initialized or probed, and its net saving exceeds the least an init
     * can cost.
     */
    wantsProbe(key: string): boolean {
        const d = this.instances.get(key);
        return d !== undefined && d.initMs === null && d.probe === null && this.net(key) > this.trigger.initCostMs;
    }

    /** Record writes that landed in the instance. */
    recordWrites(key: string, n = 1): void {
        this.entry(key).writes += n;
    }

    /**
     * Infer landing writes from a page the fallback served from a bookmark
     * whose newest fact id is `fromNewest` (0 for the empty bookmark): each
     * tuple whose newest fact is newer than the instance's high-water mark
     * is new. The mark is set only by a page that reached the end of the
     * feed (fewer tuples than `pageLimit`), so the pages of a reader catching
     * up on history are not counted as writes.
     */
    observePage(key: string, fromNewest: number, newestFactIds: number[], pageLimit: number): void {
        const d = this.entry(key);
        const top = newestFactIds.reduce((a, b) => Math.max(a, b), fromNewest);
        if (d.highWater === null) {
            if (newestFactIds.length < pageLimit) {
                d.highWater = top;
            }
            return;
        }
        const mark = d.highWater;
        d.writes += newestFactIds.filter(id => id > mark).length;
        d.highWater = Math.max(mark, top);
    }

    /** Record one save of facts of these types. */
    recordSave(types: string[]): void {
        const at = this.now();
        for (const type of new Set(types)) {
            const s = this.saves.get(type);
            if (s) {
                s.n = s.n * this.decay(at - s.at) + 1;
                s.at = at;
            }
            else {
                this.saves.set(type, { n: 1, at });
            }
        }
    }

    /** Decayed saves of any of these types. */
    savesOf(types: string[]): number {
        const at = this.now();
        let n = 0;
        for (const type of types) {
            const s = this.saves.get(type);
            if (s) {
                n += s.n * this.decay(at - s.at);
            }
        }
        return n;
    }

    /** Decayed reads, saving and landing writes of the instance, and its estimates. */
    counts(key: string): { reads: number; saving: number; writes: number; lastRead: number; fallbackMs: number | null; logMs: number | null } {
        const d = this.instances.get(key);
        if (!d) {
            return { reads: 0, saving: 0, writes: 0, lastRead: -Infinity, fallbackMs: null, logMs: null };
        }
        this.bring(d);
        return { reads: d.reads, saving: d.saving, writes: d.writes, lastRead: d.lastRead, fallbackMs: d.fallbackMs, logMs: d.logMs };
    }

    /** Net connection time a log of the instance saves over the horizon, in milliseconds. */
    net(key: string): number {
        const { saving, writes } = this.counts(key);
        return saving - writes * this.trigger.hitCostMs;
    }

    /**
     * What initializing the instance is expected to cost: what its last init
     * held, or else the probe's estimate (at least what the walk would cost,
     * when the count ran past its timeout), or else, before a probe, the
     * least an init can cost.
     */
    initCost(key: string): number {
        const d = this.instances.get(key);
        const t = this.trigger;
        if (d && d.initMs !== null) {
            return d.initMs;
        }
        if (!d || d.probe === null) {
            return t.initCostMs;
        }
        if ("exceededMs" in d.probe) {
            return t.initCostMs + t.initScanRatio * d.probe.exceededMs;
        }
        const statements = Math.floor(d.probe.tuples / backfillRows) + 1;
        return t.initCostMs + t.initTupleMs * d.probe.tuples + t.initScanRatio * d.probe.ms * statements;
    }

    /** Whether the instance's init cost has been measured or probed. */
    initCostKnown(key: string): boolean {
        const d = this.instances.get(key);
        return d !== undefined && (d.initMs !== null || d.probe !== null);
    }

    /** The cost of logging the first instance of a shape whose inverses pin these types. */
    shapeCost(factTypes: string[]): number {
        return this.trigger.shapeCostMs * this.savesOf(factTypes);
    }

    /** Whether a log of the instance repays its known init cost within a horizon, its shape's cost aside. */
    shouldInitialize(key: string): boolean {
        return this.initCostKnown(key) && this.net(key) > this.initCost(key);
    }

    /**
     * Whether the instances of a shape, logged together, repay the shape's
     * cost and their inits. One whose init cost is not known adds nothing.
     */
    shapePays(keys: string[], factTypes: string[]): boolean {
        return shapePays(keys.map(k => ({ net: this.net(k), init: this.initCostKnown(k) ? this.initCost(k) : Infinity })), this.shapeCost(factTypes));
    }

    /** Whether a log of the instance costs more than it saves. */
    shouldEvict(key: string): boolean {
        return this.net(key) < 0;
    }

    /** Drop the counts of instances that have decayed to nothing, except those kept. */
    prune(keep: (key: string) => boolean): void {
        for (const [key, d] of this.instances) {
            this.bring(d);
            if (d.reads + Math.abs(d.saving) + d.writes < 0.01 && !keep(key)) {
                this.instances.delete(key);
            }
        }
    }

    private read(key: string): Decayed {
        const d = this.entry(key);
        d.reads += 1;
        d.lastRead = d.at;
        return d;
    }

    private fallbackEstimate(d: Decayed): number {
        return d.fallbackMs ?? this.logEstimate(d) + this.trigger.readSavingMs;
    }

    private logEstimate(d: Decayed): number {
        return d.logMs ?? this.trigger.logReadMs;
    }

    private entry(key: string): Decayed {
        let d = this.instances.get(key);
        if (!d) {
            d = { reads: 0, saving: 0, writes: 0, at: this.now(), lastRead: -Infinity, highWater: null, fallbackMs: null, logMs: null, initMs: null, probe: null };
            this.instances.set(key, d);
        }
        else {
            this.bring(d);
        }
        return d;
    }

    private bring(d: Decayed): void {
        const at = this.now();
        if (at > d.at) {
            const f = this.decay(at - d.at);
            d.reads *= f;
            d.saving *= f;
            d.writes *= f;
            d.at = at;
        }
    }

    private decay(ms: number): number {
        return Math.exp(-ms / this.trigger.horizonMs);
    }
}

/**
 * The first log of a shape costs the shape's own write overhead besides its
 * init. Logging every instance whose net saving exceeds its init then pays
 * when their surplus covers the shape: Σ max(0, net − init) > shapeCost.
 */
export function shapePays(instances: { net: number; init: number }[], shapeCostMs: number): boolean {
    const surplus = instances.reduce((sum, i) => sum + Math.max(0, i.net - i.init), 0);
    return surplus > shapeCostMs;
}

export function validateTrigger(t: FeedLogTrigger): void {
    const positive: (keyof FeedLogTrigger)[] = ["horizonMs", "sweepMs", "probeTimeoutMs"];
    const nonNegative: (keyof FeedLogTrigger)[] = ["initCostMs", "initTupleMs", "initScanRatio", "readSavingMs", "logReadMs", "hitCostMs", "shapeCostMs"];
    for (const k of positive) {
        if (!Number.isFinite(t[k]) || t[k] <= 0) {
            throw new RangeError(`feedLog.${k} must be a positive number, so it cannot be ${t[k]}.`);
        }
    }
    for (const k of nonNegative) {
        if (!Number.isFinite(t[k]) || t[k] < 0) {
            throw new RangeError(`feedLog.${k} must be a non-negative number, so it cannot be ${t[k]}.`);
        }
    }
    if (!Number.isInteger(t.maxLogs) || t.maxLogs < 0) {
        throw new RangeError(`feedLog.maxLogs must be a non-negative integer, so it cannot be ${t.maxLogs}.`);
    }
}
