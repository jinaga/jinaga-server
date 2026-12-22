import {
    describeSpecification,
    FactFeed,
    FactRecord,
    FactReference,
    FactTuple,
    invertSpecification,
    ReferencesByName,
    Specification,
    SpecificationParser,
    Trace
} from "jinaga";
import { createHash } from "crypto";
import { Client, PoolClient } from "pg";
import { performance } from "perf_hooks";

import { DemandTracker, FeedLogMode, FeedLogTrigger } from "../feeds/feed-log/demand";
import { formatLogBookmark, isLogBookmark, parseLogBookmark } from "../feeds/feed-log/log-bookmark";
import { pageOf } from "../feeds/feed-log/log-page";
import { validateWatermarkCacheTiming, WatermarkCache, WatermarkCacheTiming, WatermarkToken } from "../feeds/feed-log/watermark-cache";
import { instanceKeyer, shapeKey } from "../feeds/feed-identity";
import { parseBookmarkPositions } from "../util/bookmark";
import { ConnectionFactory } from "./connection";
import { FactTypeMap, RoleMap } from "./maps";
import type { FeedStatementMode } from "./postgres-store";
import { sqlFromFeed } from "./specification-sql";

/**
 * A feed log: the tuples of one feed instance, stored once at positions of
 * their own, so that a feed read many times is a range scan instead of the
 * feed query (jinaga-server#208, jinaga-spec#158).
 *
 * ## What a log holds
 *
 * One log per feed instance (a feed specification together with its start
 * facts, keyed by `instanceKey` from `feed-identity.ts`). Each tuple of the
 * instance sits at a position, and the positions are 1 to the instance's
 * watermark `W`, with no gap. A reader is served positions at or below `W`
 * and nothing else. An append takes the instance row's lock (`SELECT … FOR
 * UPDATE`), inserts its new tuples at `W + 1, W + 2, …` and moves `W` past
 * them, in one transaction that holds the lock until it commits (see {@link
 * PostgresFeedLog.append}). So every row at or below `W` committed with `W`,
 * and no tuple can appear behind a bookmark a reader holds. A position is
 * never reused once published: an append that rolls back leaves `W` where it
 * was, and the next append takes the positions it had used, which no reader
 * was ever handed. A log rebuilt after eviction is a new generation.
 *
 * jinaga-spec states this protocol (`FeedLog.lean`) and proves it
 * (`Proofs/FeedLog.lean`): positions dense in commit order, no late
 * publication, read completeness, deadlock freedom under one lock order, and
 * refinement of #158's reserve, insert and resolve run back to back.
 *
 * ## How it is kept
 *
 * - **Backfill.** A log is initialized by running the feed query once over all
 *   history, in one snapshot, and appending every tuple in fact-id bookmark
 *   order. See {@link PostgresFeedLog.initialize} for why no concurrent save
 *   is missed or doubled.
 * - **Append.** After a save commits, on the save's own connection,
 *   `afterSave` reads from `feed_log_shape` the shapes that have an instance
 *   initializing or ready in any process and pin one of the saved types, and
 *   runs their inverses (jinaga's `invertSpecification`) from each new fact
 *   they pin. An `add` inverse yields the tuples the fact completes, and a
 *   `remove` inverse the tuples it excludes. A result names the instance it
 *   belongs to by its given labels, so by its instance key, and only the
 *   instances so named are read. A save of a type no logged shape pins sends
 *   that one read and nothing else.
 * - **Removal.** A feed from `buildFeeds` carries at most one, unnested,
 *   negative level, so a tuple it excludes stays excluded. The tuple's row is
 *   marked removed; it keeps its position, which readers pass over (#158
 *   §5.6). A tuple excluded before it is appended gets a tombstone row with
 *   no position, and the append that later meets it gives it the next
 *   position and leaves it removed. A restoring branch is a separate feed
 *   with a log of its own.
 *
 * ## Lock order
 *
 * Every transaction that writes a log's rows takes the rows of
 * `feed_log_instance` it needs first, in `instance_id` order, then the rows
 * of `feed_log_shape` in `text_md5` order, then rows of `feed_log_tuple` in
 * `(instance_id, hashes)` order (an eviction locks them so before its
 * delete).
 * An append, a removal and an eviction all hold an instance's row lock
 * before they touch its tuples, so two of them never wait for one another
 * on a tuple, and no cycle of waits can form (jinaga-spec's
 * `ordered_no_cycle`). Step 1 of an initialization takes one instance row,
 * then one shape row. The save's advisory lock plays no part: `afterSave`
 * runs after the save has committed and released it.
 *
 * ## Which reads it serves
 *
 * Cost decides (`demand.ts`): an instance gets a log once the Postgres CPU
 * its store reads would have saved over the decay horizon, less what the
 * writes landing in it would have cost the log, exceeds the cost of building
 * it, and loses it when that net saving turns negative, when its shape no
 * longer pays for itself, or when the budget of logs needs its place. Until a
 * log is ready every read runs the feed query, which this module calls the
 * fallback. A test or a load harness can pin an instance, or every instance,
 * to either mode with the controller.
 *
 * ## Bookmarks
 *
 * A page served from a log returns `L<generation>:<position>`
 * (`log-bookmark.ts`). A page served by the fallback returns its fact-id
 * bookmark. A reader crossing between the two never misses a tuple:
 *
 * - Fact-id bookmark `b` to a ready log: the reader resumes just before the
 *   first position holding a tuple whose fact-id bookmark is past `b`, and no
 *   later than the watermark: `p = min(W, min{pos : fb(pos) > b} - 1)`. A
 *   tuple past `b` that is not yet in the log will be appended above `W`, so
 *   it is ahead of `p` too. Tuples at or before `b` that sit above `p` are
 *   delivered again, which a replica absorbs because facts are idempotent.
 *   Taking the first position past `b` rather than the last one at or before
 *   it matters, because concurrent writers can append in an order other
 *   than fact-id order.
 * - Log bookmark of a stale generation, to a ready log: the reader starts the
 *   current log from position 0, which holds the whole history.
 * - Log bookmark to an instance with no ready log (evicted, or never
 *   initialized in this process): the fallback reads from the start. A log
 *   position says nothing about fact ids, so the only safe fact-id bookmark
 *   is the empty one.
 *
 * ## Limits
 *
 * - Which logs a save keeps is decided in the database, so a save in any
 *   process appends to the logs of every process. Demand and the routing of
 *   reads are per process. Each is safe on its own: a process serves a page
 *   from a log only after reading the log's row as `ready` in the same
 *   statement as the page, and an eviction by another process makes that
 *   read fall back. Processes with different demand can evict and rebuild
 *   one another's logs, which costs initializations but loses no tuple.
 * - Appends happen after the save commits, in the process that saved. A
 *   crash between the commit and the append leaves the log without the tuple
 *   (#210's outbox closes that). A failed append evicts the instance, so a
 *   log never serves with a tuple missing while the process lives.
 * - Appends to one instance are serialized by its row lock, so the writers
 *   of a hot instance queue for it. Appends to different instances do not.
 * - A log kept by the earlier three-transaction protocol (#158: reserve,
 *   insert, resolve) may hold a reservation stranded by a crash, and so rows
 *   above `W`. An append finds that under the lock, as `next_position` other
 *   than `W + 1`, and evicts the instance instead of appending to it (see
 *   {@link PostgresFeedLog.append}).
 * - Shapes logged: feeds with no positive existential condition, no nested
 *   negation, and no condition on a given, whose every inverse names the
 *   feed's labels and givens. Every other feed is always served by the
 *   fallback. An instance is logged only once all its givens are stored, so a
 *   late given cannot complete a tuple behind a bookmark (jinaga-spec#146).
 * - Purge is not reflected: a purge evicts every log.
 */

/** What the store lends the log: its connections and its type and role caches. */
export interface FeedLogHost {
    connectionFactory: ConnectionFactory;
    schema: string;
    /**
     * Whether the write path's repeated statements (inverses, fact ids,
     * instance lookup) are sent named, as the read path's feed statements
     * are. `"unnamed"` is for a transaction-mode pooler.
     */
    feedStatements: FeedStatementMode;
    /** With a connection, any load runs on it rather than on a pooled one. */
    loadFactTypesFromFeed(feed: Specification, connection?: PoolClient): Promise<FactTypeMap>;
    loadRolesFromFeed(feed: Specification, factTypes: FactTypeMap, connection?: PoolClient): Promise<RoleMap>;
    idOrderValidated(): Promise<boolean>;
    /**
     * A client outside the pool, for the connection that listens for other
     * processes' changes to logs. Without one, the watermark cache is off.
     */
    newListener?: () => Client;
}

/** The control surface a host or a load harness uses. */
export interface FeedLogController {
    /** The trigger's constants in force. */
    trigger(): FeedLogTrigger;
    /** Change the trigger's constants at runtime. Omitted fields keep their values. */
    setTrigger(trigger: Partial<FeedLogTrigger>): FeedLogTrigger;
    /**
     * The mode of every instance not pinned on its own: `"auto"` follows
     * demand, `"log"` logs an instance at its first read, `"fallback"` never
     * logs and evicts nothing by itself.
     */
    setDefaultMode(mode: FeedLogMode): void;
    /**
     * Pin one instance. `"log"` initializes it and resolves once it is ready
     * (true) or found unloggable (false). `"fallback"` evicts it and resolves
     * once it is gone. `"auto"` returns it to demand.
     */
    force(feed: Specification, start: FactReference[], mode: FeedLogMode): Promise<boolean>;
    /** Evict every log, in this process's view and in the database. */
    evictAll(): Promise<void>;
    /** Evict the logs that no longer pay, and those beyond the budget. */
    sweep(): Promise<void>;
    /** Resolves when every initialization and eviction started so far has finished. */
    idle(): Promise<void>;
    /**
     * Turn the watermark cache on or off in this process (on by default), and
     * optionally change how often its listener proves it is connected and
     * how long the cache answers after the last proof.
     */
    setWatermarkCache(enabled: boolean, timing?: Partial<WatermarkCacheTiming>): void;
    stats(): FeedLogStats;
}

export interface FeedLogStats {
    trigger: FeedLogTrigger;
    defaultMode: FeedLogMode;
    readyInstances: number;
    initializingInstances: number;
    /** Reads a log served, from the database or from the watermark cache. */
    logReads: number;
    /** Of those, the empty reads the watermark cache answered without a connection. */
    cachedReads: number;
    fallbackReads: number;
    initializations: number;
    failedInitializations: number;
    evictions: number;
    appendedTuples: number;
    removedTuples: number;
    /** Tuples written by backfills of successful initializations. */
    backfilledTuples: number;
    /** Wall time of successful initializations, from start to ready, summed and largest. */
    initMsTotal: number;
    initMsMax: number;
    /** Where the write path spends its time; cumulative. */
    write: FeedLogWriteStats;
    watermarkCache: { enabled: boolean; live: boolean; entries: number };
    /**
     * Per instance this process knows: decayed reads and landing writes, the
     * observed connection time of one read on each path, and the net saving
     * and init cost the trigger compares, in ms.
     */
    instances: {
        instanceKey: string; status: InstanceStatus; mode: FeedLogMode; reads: number; writes: number;
        fallbackMs: number | null; logMs: number | null; net: number; initCost: number;
    }[];
}

/**
 * Cumulative cost of `afterSave`, the part of a save the log adds. Times are
 * wall milliseconds in this process; `*Statements` count the statements sent
 * to Postgres, transaction control included. Every statement runs on the
 * save's own connection, so `afterSave` waits for no pooled connection.
 */
export interface FeedLogWriteStats {
    /** Calls of `afterSave` with at least one new fact. */
    saves: number;
    /**
     * Saves of which no fact has a type that a logged shape pins, in any
     * process. They send the read of the shape set and nothing else.
     */
    savesSkipped: number;
    /** Saves whose inverses named at least one logged instance. */
    savesWithLogged: number;
    /** Wall time of every `afterSave`, end to end. */
    totalMs: number;
    /** The read of the logged shapes that pin a saved type, one per save. */
    shapesMs: number;
    shapesStatements: number;
    /**
     * The query for the logged instances the inverses' results name, by
     * instance key. It runs only when an inverse returned a row.
     */
    lookupMs: number;
    lookupStatements: number;
    /** Instance rows the lookup returned, summed over saves. */
    lookupRows: number;
    /** Instance keys the lookup asked for, summed over saves. */
    lookupKeys: number;
    /** The query for the saved facts' ids. */
    factIdMs: number;
    factIdStatements: number;
    /** Inverse queries, by shape key. */
    inverses: { [shapeKey: string]: FeedLogInverseStats };
    /** Removals: one transaction, the instance locks and the tombstones. */
    removeMs: number;
    removeStatements: number;
    /**
     * Appends: one transaction each, the instance locks, the insert and the
     * move of the watermark (before this protocol, the three transactions
     * reserve, insert and resolve).
     */
    appendMs: number;
    appendStatements: number;
    /** Calls of `append`. */
    appends: number;
    /**
     * Instances an append found kept by the earlier protocol, with rows
     * possibly above the watermark, and evicted instead of appending to.
     */
    legacyEvictions: number;
}

export interface FeedLogInverseStats {
    /** The shape's text, to name it. */
    specification: string;
    ms: number;
    statements: number;
    /** Rows the inverse queries returned. */
    rows: number;
    /** Rows that named a logged instance, and so became an add or a remove. */
    matched: number;
}

function emptyWriteStats(): FeedLogWriteStats {
    return {
        saves: 0, savesSkipped: 0, savesWithLogged: 0, totalMs: 0,
        shapesMs: 0, shapesStatements: 0,
        lookupMs: 0, lookupStatements: 0, lookupRows: 0, lookupKeys: 0,
        factIdMs: 0, factIdStatements: 0,
        inverses: {},
        removeMs: 0, removeStatements: 0,
        appendMs: 0, appendStatements: 0,
        appends: 0, legacyEvictions: 0
    };
}

type InstanceStatus = "none" | "initializing" | "ready";

interface LogLabel {
    name: string;
    type: string;
}

interface LogInverse {
    operation: "add" | "remove";
    specification: Specification;
    pinType: string;
}

interface LogShape {
    feed: Specification;
    text: string;
    shapeKey: string;
    keyer: (namedStart: ReferencesByName) => string;
    givenNames: string[];
    /** Why the shape is never logged, or null when it can be. */
    refusal: string | null;
    inverses: LogInverse[];
    /** The types of fact whose arrival can change a log of this shape. */
    factTypes: string[];
}

interface InstanceState {
    key: string;
    shape: LogShape;
    start: FactReference[];
    mode: FeedLogMode;
    status: InstanceStatus;
    work: Promise<unknown> | null;
}

/** The two ways the log checks out a pooled connection. */
interface Connections {
    with<T>(callback: (connection: PoolClient) => Promise<T>): Promise<T>;
    withTransaction<T>(callback: (connection: PoolClient) => Promise<T>): Promise<T>;
}

interface LogTuple {
    hashes: string[];
    factBookmark: number[];
}

/** A row an inverse returned, before the instance it names is looked up. */
interface Candidate {
    key: string;
    shape: LogShape;
    operation: "add" | "remove";
    fact: FactRecord;
    tupleOf: (labels: LogLabel[], pinId: number) => LogTuple;
}

interface AppendBatch {
    instanceId: number;
    tuples: LogTuple[];
}

/** The fallback's page size, so a page is the same size on either path. */
const pageLimit = 100;
/** Rows per statement while backfilling, all within one snapshot. */
const backfillPage = 10000;
const unlimited = 2147483647;

export class PostgresFeedLog implements FeedLogController {
    private readonly demand: DemandTracker;
    private readonly shapes = new Map<string, LogShape>();
    private readonly shapesByFeed = new WeakMap<Specification, LogShape>();
    private readonly instances = new Map<string, InstanceState>();
    private readonly shapeVerdicts = new WeakMap<LogShape, { at: number; pays: boolean }>();
    private readonly background = new Set<Promise<unknown>>();
    private defaultMode: FeedLogMode = "auto";
    private lastSweep = 0;
    private counters = {
        logReads: 0,
        cachedReads: 0,
        fallbackReads: 0,
        initializations: 0,
        failedInitializations: 0,
        evictions: 0,
        appendedTuples: 0,
        removedTuples: 0,
        backfilledTuples: 0,
        initMsTotal: 0,
        initMsMax: 0
    };
    private write = emptyWriteStats();
    private readonly watermarks: WatermarkCache;
    private listener: Client | null = null;
    private heartbeat: NodeJS.Timeout | null = null;
    private closed = false;

    constructor(
        private readonly host: FeedLogHost,
        trigger: FeedLogTrigger,
        private readonly now: () => number = Date.now
    ) {
        this.demand = new DemandTracker(trigger, now);
        this.watermarks = new WatermarkCache(now);
    }

    // ---- Controller ----

    trigger(): FeedLogTrigger {
        return this.demand.current;
    }

    setTrigger(trigger: Partial<FeedLogTrigger>): FeedLogTrigger {
        return this.demand.setTrigger(trigger);
    }

    setDefaultMode(mode: FeedLogMode): void {
        validateMode(mode);
        this.defaultMode = mode;
    }

    async force(feed: Specification, start: FactReference[], mode: FeedLogMode): Promise<boolean> {
        validateMode(mode);
        const instance = this.instanceOf(feed, start);
        instance.mode = mode;
        if (mode === "log") {
            await this.startInitialize(instance);
            return instance.status === "ready";
        }
        if (mode === "fallback") {
            await this.startEvict(instance);
            return false;
        }
        return instance.status === "ready";
    }

    async evictAll(): Promise<void> {
        await this.idle();
        for (const instance of this.instances.values()) {
            instance.status = "none";
        }
        await this.evictWhere("true", [], this.host.connectionFactory);
    }

    setWatermarkCache(enabled: boolean, timing?: Partial<WatermarkCacheTiming>): void {
        if (timing) {
            const next = { ...this.watermarks.timing, ...timing };
            validateWatermarkCacheTiming(next);
            this.watermarks.timing = next;
        }
        this.watermarks.setEnabled(enabled);
    }

    /** Stop listening for other processes' changes. */
    async close(): Promise<void> {
        this.closed = true;
        const listener = this.listener;
        this.listener = null;
        this.stopHeartbeat();
        this.watermarks.deaf();
        if (listener) {
            await listener.end().catch(() => undefined);
        }
    }

    async sweep(): Promise<void> {
        this.startSweep();
        await this.idle();
    }

    /**
     * Evict, among the ready logs that follow demand: each whose net saving
     * is negative; every one of a shape whose logs together save less than
     * the shape costs, unless a pinned log keeps the shape anyway; and, past
     * `maxLogs` ready logs, the least recently read.
     */
    private startSweep(): void {
        this.lastSweep = this.now();
        const ready = [...this.instances.values()].filter(i => i.status === "ready");
        const auto = ready.filter(i => this.modeOf(i) === "auto");
        const evict = new Set(auto.filter(i => this.demand.shouldEvict(i.key)));
        const byShape = new Map<string, InstanceState[]>();
        for (const instance of auto) {
            if (!evict.has(instance)) {
                const list = byShape.get(instance.shape.shapeKey) ?? [];
                list.push(instance);
                byShape.set(instance.shape.shapeKey, list);
            }
        }
        for (const [shapeKey, list] of byShape) {
            const pinned = ready.some(i => i.shape.shapeKey === shapeKey && this.modeOf(i) === "log");
            const saving = list.reduce((sum, i) => sum + this.demand.net(i.key), 0);
            if (!pinned && saving < this.demand.shapeCost(list[0].shape.factTypes)) {
                list.forEach(i => evict.add(i));
            }
        }
        const over = ready.length - evict.size - this.demand.current.maxLogs;
        if (over > 0) {
            auto.filter(i => !evict.has(i))
                .sort((a, b) => this.demand.counts(a.key).lastRead - this.demand.counts(b.key).lastRead)
                .slice(0, over)
                .forEach(i => evict.add(i));
        }
        for (const instance of evict) {
            // Nothing awaits a sweep's evictions when a read started it. One
            // that fails leaves the log ready in the database, which is safe:
            // this process reads it again only after finding it ready.
            this.startEvict(instance).catch(error => Trace.error(error));
        }
        // Forget what has decayed to nothing and holds no log, pin or work.
        const keep = (key: string) => {
            const i = this.instances.get(key);
            return i !== undefined && (i.status !== "none" || i.mode !== "auto" || i.work !== null);
        };
        this.demand.prune(keep);
        this.watermarks.prune();
        for (const [key, instance] of this.instances) {
            if (!keep(key) && this.demand.counts(key).reads === 0 && this.demand.counts(key).writes === 0) {
                this.instances.delete(key);
            }
        }
    }

    async idle(): Promise<void> {
        while (this.background.size > 0) {
            await Promise.allSettled([...this.background]);
        }
    }

    stats(): FeedLogStats {
        const instances = [...this.instances.values()].map(i => {
            const { reads, writes, fallbackMs, logMs } = this.demand.counts(i.key);
            return {
                instanceKey: i.key, status: i.status, mode: i.mode, reads, writes, fallbackMs, logMs,
                net: this.demand.net(i.key), initCost: this.demand.initCost(i.key)
            };
        });
        return {
            trigger: this.demand.current,
            defaultMode: this.defaultMode,
            readyInstances: instances.filter(i => i.status === "ready").length,
            initializingInstances: instances.filter(i => i.status === "initializing").length,
            ...this.counters,
            watermarkCache: this.watermarks.stats(),
            write: {
                ...this.write,
                inverses: Object.fromEntries(Object.entries(this.write.inverses).map(([k, v]) => [k, { ...v }]))
            },
            instances
        };
    }

    // ---- Read path ----

    /**
     * Serve a page from the instance's log when it has a ready one, and
     * otherwise say which bookmark the fallback should read from.
     */
    async read(feed: Specification, start: FactReference[], bookmark: string): Promise<{ served: FactFeed } | { fallbackBookmark: string }> {
        const instance = this.instanceOf(feed, start);
        this.considerSweep();
        if (instance.status === "none" && instance.shape.refusal === null) {
            const mode = this.modeOf(instance);
            if (mode === "log" || (mode === "auto" && this.worthLogging(instance))) {
                this.startInitialize(instance);
            }
        }
        if (instance.status === "ready" && this.modeOf(instance) !== "fallback") {
            const logBookmark = parseLogBookmark(bookmark);
            if (logBookmark !== null && this.watermarks.answersEmpty(instance.key, logBookmark.generation, logBookmark.position)) {
                this.counters.logReads++;
                this.counters.cachedReads++;
                this.demand.recordLogRead(instance.key, 0);
                // Resolve on a later turn, as a read that went to the
                // database would, so a caller polling in a loop still
                // yields to the rest of the process.
                await new Promise(resolve => setImmediate(resolve));
                return { served: { tuples: [], bookmark } };
            }
            const began = performance.now();
            const served = await this.readLog(instance, bookmark);
            if (served) {
                this.counters.logReads++;
                this.demand.recordLogRead(instance.key, performance.now() - began);
                return { served };
            }
        }
        this.counters.fallbackReads++;
        return { fallbackBookmark: isLogBookmark(bookmark) ? "" : bookmark };
    }

    /**
     * What the fallback served for an instance, from a fact-id bookmark, and
     * the connection time it took: the trigger counts the read at that cost,
     * and infers the writes that landed in the instance from the tuples newer
     * than any it has shown (see `DemandTracker.observePage`).
     */
    observeFallback(feed: Specification, start: FactReference[], bookmark: string, tuples: FactTuple[], ms: number): void {
        const instance = this.instanceOf(feed, start);
        this.demand.recordFallbackRead(instance.key, ms);
        const newest = (b: string) => (parseBookmarkPositions(b) ?? []).reduce((a, x) => Math.max(a, x), 0);
        this.demand.observePage(instance.key, newest(bookmark), tuples.map(t => newest(t.bookmark)), pageLimit);
    }

    /**
     * Whether the trigger logs the instance: its net saving repays its init,
     * and, while this process holds no log of its shape, the instances of the
     * shape that qualify together repay the shape's cost. That second sum
     * walks the shape's instances, so its verdict is kept for a second.
     */
    private worthLogging(instance: InstanceState): boolean {
        if (!this.demand.shouldInitialize(instance.key)) {
            return false;
        }
        if (this.shapeLogged(instance.shape)) {
            return true;
        }
        const at = this.now();
        const memo = this.shapeVerdicts.get(instance.shape);
        if (memo && at - memo.at < 1000) {
            return memo.pays;
        }
        const keys = [...this.instances.values()].filter(i => i.shape === instance.shape).map(i => i.key);
        const pays = this.demand.shapePays(keys, instance.shape.factTypes);
        this.shapeVerdicts.set(instance.shape, { at, pays });
        return pays;
    }

    /** Whether this process holds a log of the shape, ready or being built. */
    private shapeLogged(shape: LogShape): boolean {
        for (const instance of this.instances.values()) {
            if (instance.shape === shape && instance.status !== "none") {
                return true;
            }
        }
        return false;
    }

    private async readLog(instance: InstanceState, bookmark: string): Promise<FactFeed | null> {
        const logBookmark = parseLogBookmark(bookmark);
        const positions = logBookmark === null ? parseBookmarkPositions(bookmark) : null;
        if (logBookmark === null && positions === null) {
            // Not a bookmark of either kind; the fallback refuses it.
            return null;
        }
        const token = this.watermarks.begin();
        const outcome = await this.host.connectionFactory.with(async connection => {
            if (logBookmark !== null || positions!.length === 0) {
                // The common case is one statement, and so one snapshot.
                const from = logBookmark?.position ?? 0;
                const page = await this.page(connection, instance.key, from);
                if (page !== "absent" && logBookmark !== null && page.generation !== logBookmark.generation) {
                    // A position of another generation means nothing here.
                    // This log holds the whole history, so start it over.
                    return await this.page(connection, instance.key, 0);
                }
                return page;
            }
            // A fact-id bookmark from the fallback. The position it maps to
            // and the page after it are read in one snapshot.
            await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
            try {
                const { rows } = await connection.query(
                    `SELECT i.instance_id, i.watermark,` +
                    ` (SELECT min(t.position) FROM ${this.host.schema}.feed_log_tuple t` +
                    `   WHERE t.instance_id = i.instance_id AND t.position IS NOT NULL` +
                    `   AND t.fact_bookmark > $2::integer[]) AS first_past` +
                    ` FROM ${this.host.schema}.feed_log_instance i WHERE i.instance_key = $1`,
                    [instance.key, positions]);
                if (rows.length === 0) {
                    return "absent";
                }
                return await this.page(connection, instance.key,
                    resumePosition(Number(rows[0].watermark), rows[0].first_past === null ? null : Number(rows[0].first_past)));
            }
            finally {
                await connection.query('COMMIT');
            }
        });
        if (outcome === "absent") {
            // Another process evicted it, or it never finished here.
            instance.status = "none";
            return null;
        }
        this.watermarks.offer(token, instance.key, outcome.instanceId, outcome.generation, outcome.watermark);
        return outcome.feed;
    }

    /**
     * One page of the instance's log after a position, with the watermark and
     * the rows in one statement, so in one snapshot. A row at or below the
     * watermark committed before the watermark passed it, so any snapshot
     * that sees the watermark sees the row.
     */
    private async page(connection: PoolClient, instanceKey: string, from: number): Promise<{ feed: FactFeed; instanceId: number; generation: number; watermark: number } | "absent"> {
        const s = this.host.schema;
        const { rows } = await connection.query(
            `SELECT i.instance_id, i.generation, i.state, i.watermark, i.labels, t.position, t.hashes` +
            ` FROM ${s}.feed_log_instance i` +
            ` LEFT JOIN LATERAL (SELECT position, hashes FROM ${s}.feed_log_tuple` +
            `   WHERE instance_id = i.instance_id AND position > $2 AND position <= i.watermark AND NOT removed` +
            `   ORDER BY position LIMIT $3) t ON true` +
            ` WHERE i.instance_key = $1` +
            ` ORDER BY t.position`,
            [instanceKey, from, pageLimit + 1]);
        if (rows.length === 0 || rows[0].state !== "ready") {
            return "absent";
        }
        const generation: number = rows[0].generation;
        const watermark = Number(rows[0].watermark);
        const labels: LogLabel[] = rows[0].labels;
        const { page, next } = pageOf(
            rows
                .filter(r => r.position !== null)
                .map(r => ({ position: Number(r.position), hashes: r.hashes as string[] })),
            watermark,
            pageLimit);
        const tuples: FactTuple[] = page.map(r => ({
            facts: labels.map((label, i) => ({ type: label.type, hash: r.hashes[i] })),
            bookmark: formatLogBookmark({ generation, position: r.position })
        }));
        return {
            instanceId: rows[0].instance_id,
            generation,
            watermark,
            feed: {
                tuples,
                bookmark: formatLogBookmark({ generation, position: next })
            }
        };
    }

    // ---- Initialization ----

    private startInitialize(instance: InstanceState): Promise<unknown> {
        if (instance.work) {
            return instance.work;
        }
        if (instance.status !== "none" || instance.shape.refusal !== null) {
            return Promise.resolve();
        }
        instance.status = "initializing";
        const began = performance.now();
        return this.track(instance, this.initialize(instance)
            .then(ready => {
                instance.status = ready ? "ready" : "none";
                if (ready) {
                    const elapsed = performance.now() - began;
                    this.demand.recordInit(instance.key, elapsed);
                    this.ensureListener();
                    this.counters.initializations++;
                    this.counters.initMsTotal += elapsed;
                    this.counters.initMsMax = Math.max(this.counters.initMsMax, elapsed);
                }
                else {
                    this.counters.failedInitializations++;
                }
            }, error => {
                // The row was evicted on the way out. If even that failed,
                // it stays `initializing`, which no reader is ever served
                // from, so it needs no appends either.
                instance.status = "none";
                this.counters.failedInitializations++;
                Trace.error(error);
            }));
    }

    /**
     * Build the instance's log from history, while saves keep committing, in
     * this process or in any other process sharing the database.
     *
     * Every tuple must land in the log exactly once: either the backfill
     * snapshot sees it, or a writer appends it. The order of the steps is
     * what guarantees that.
     *
     * 1. In one transaction, insert the instance row, in state
     *    `initializing`, and count it in its shape's row of
     *    `feed_log_shape`. From that commit on, every writer in every
     *    process finds the shape in the shape set and the instance in its
     *    lookup.
     * 2. Only then take the backfill snapshot.
     *
     * A tuple comes to exist when the save holding its last fact commits.
     * After its save has committed, on the same connection, a writer (in
     * whichever process saved) reads the shape set, runs the inverses of the
     * shapes it holds, and looks up the instances they name, each in a
     * statement that starts after the commit and after the one before it.
     *
     * - If that save committed before the snapshot was taken, the snapshot
     *   sees the tuple, and the backfill appends it.
     * - If it committed after the snapshot was taken, then the writer's read
     *   of the shape set started after that commit, so after the snapshot,
     *   so after step 1 committed. A statement sees every transaction that
     *   committed before it started, so the read finds the shape counted,
     *   whatever process ran step 1. The writer runs the shape's inverse,
     *   which names the instance, and its lookup, later still, sees the
     *   instance row. The writer appends the tuple.
     *
     * The count of a shape falls only in the transaction that marks one of
     * its instances evicted, so it stays above zero while any instance of the
     * shape is initializing or ready, in any process. No process keeps a copy
     * of the set, so no copy can be stale. The cost is one statement per
     * save, on the connection the save already holds.
     *
     * Saves take their fact ids under the save lock, in commit order, but the
     * argument does not lean on that: it reads only the order of commits and
     * statements. Both cases can hold at once, when a save commits before the
     * snapshot but looks up after step 1. Then the backfill and the writer
     * both append the tuple. Both appends hold the instance row's lock, so the
     * second sees the first's row and does not insert it again: the tuple
     * takes one position and leaves no gap.
     *
     * A removal racing either append takes the same lock. Whichever comes
     * second sees what the first wrote: an append meeting a tombstone gives
     * it the next position and leaves it removed, and a removal meeting a
     * positioned row marks it removed. So an exclusion that commits after the
     * snapshot is not lost behind a backfilled row.
     *
     * Readers are not served from the log until step 4 marks it ready, so the
     * writers' tuples and the backfill can arrive in either order.
     *
     * The givens are checked in the snapshot. A log is made only for an
     * instance whose givens are all stored, because a given saved later is
     * not an output of the feed, so no inverse appends the tuples it completes
     * (jinaga-spec#146).
     */
    private async initialize(instance: InstanceState): Promise<boolean> {
        const s = this.host.schema;
        const { feed } = instance.shape;
        const factTypes = await this.host.loadFactTypesFromFeed(feed);
        const roleMap = await this.host.loadRolesFromFeed(feed, factTypes);
        const idOrderValidated = await this.host.idOrderValidated();
        // The order the fallback returns a tuple's facts in. A feed that
        // names a type or role the store has never seen has no statement, and
        // no tuples either, until a fact brings that type in; its log starts
        // empty, with the facts in the order the matches declare them.
        const probe = sqlFromFeed(feed, instance.start, s, "", backfillPage, factTypes, roleMap, idOrderValidated);
        const labels: LogLabel[] = probe
            ? probe.labels.map((l, i) => ({ name: probe.labelNames[i], type: l.type }))
            : feed.matches.map(m => ({ name: m.unknown.name, type: m.unknown.type }));
        const givens = instance.start.map(r => ({ type: r.type, hash: r.hash }));

        // Step 1: the instance row and its shape's count, visible to writers
        // in every process once this commits.
        const created = await this.host.connectionFactory.withTransaction(async connection => {
            const { rows } = await connection.query(
                `INSERT INTO ${s}.feed_log_instance` +
                ` (instance_key, shape_key, specification, givens, labels, fact_types, generation, state, next_position, watermark)` +
                ` VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::text[], 1, 'initializing', 1, 0)` +
                ` ON CONFLICT (instance_key) DO UPDATE SET` +
                `   generation = ${s}.feed_log_instance.generation + 1,` +
                `   state = 'initializing', next_position = 1, watermark = 0,` +
                `   specification = EXCLUDED.specification, givens = EXCLUDED.givens,` +
                `   labels = EXCLUDED.labels, fact_types = EXCLUDED.fact_types` +
                ` WHERE ${s}.feed_log_instance.state = 'evicted'` +
                ` RETURNING instance_id, generation`,
                [instance.key, instance.shape.shapeKey, instance.shape.text, JSON.stringify(givens),
                    JSON.stringify(labels), instance.shape.factTypes]);
            if (rows.length === 0) {
                return undefined;
            }
            // After the instance row, as every eviction locks the instance
            // before the shape, so the two cannot deadlock.
            await connection.query(
                `INSERT INTO ${s}.feed_log_shape (text_md5, specification, fact_types, instances)` +
                ` VALUES (md5($1), $1, $2::text[], 1)` +
                ` ON CONFLICT (text_md5) DO UPDATE SET instances = ${s}.feed_log_shape.instances + 1`,
                [instance.shape.text, instance.shape.factTypes]);
            return rows[0] as { instance_id: number; generation: number };
        });
        if (!created) {
            // Another process is initializing it or has it ready.
            return await this.isReady(instance.key);
        }
        const instanceId = created.instance_id;
        const generation = created.generation;

        try {
            // Step 2: the backfill, in one snapshot taken after step 1 committed.
            const tuples = await this.host.connectionFactory.with(async connection => {
                await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
                try {
                    if (!await givensStored(connection, s, instance.start, factTypes)) {
                        return null;
                    }
                    if (probe === null) {
                        return [];
                    }
                    await connection.query('SET LOCAL join_collapse_limit = 1');
                    await connection.query('SET LOCAL from_collapse_limit = 1');
                    const all: LogTuple[] = [];
                    let bookmark = "";
                    while (true) {
                        const sql = sqlFromFeed(feed, instance.start, s, bookmark, backfillPage, factTypes, roleMap, idOrderValidated)!;
                        const { rows } = await connection.query(sql.sql, sql.parameters);
                        for (const row of rows) {
                            all.push({
                                hashes: sql.labels.map(l => row[`hash${l.index}`]),
                                factBookmark: row.bookmark
                            });
                        }
                        if (rows.length < backfillPage) {
                            return all;
                        }
                        bookmark = (rows[rows.length - 1].bookmark as number[]).join(".");
                    }
                }
                finally {
                    await connection.query('COMMIT');
                }
            });
            if (tuples === null) {
                await this.evictRow(instanceId);
                return false;
            }

            // Step 3: append the backfill through the same append writers use.
            await this.append([{ instanceId, tuples }], this.host.connectionFactory);
            this.counters.backfilledTuples += tuples.length;

            // Step 4: open it to readers.
            const { rowCount } = await this.host.connectionFactory.with(connection => connection.query(
                `UPDATE ${s}.feed_log_instance SET state = 'ready'` +
                ` WHERE instance_id = $1 AND generation = $2 AND state = 'initializing'`,
                [instanceId, generation]));
            this.watermarks.invalidate([instanceId]);
            return rowCount === 1;
        }
        catch (error) {
            await this.evictRow(instanceId).catch(e => Trace.error(e));
            throw error;
        }
    }

    private async isReady(instanceKey: string): Promise<boolean> {
        const { rows } = await this.host.connectionFactory.with(connection => connection.query(
            `SELECT state FROM ${this.host.schema}.feed_log_instance WHERE instance_key = $1`,
            [instanceKey]));
        return rows[0]?.state === "ready";
    }

    // ---- Eviction ----

    private startEvict(instance: InstanceState): Promise<unknown> {
        const evict = async () => {
            if (instance.work) {
                await instance.work.catch(() => undefined);
            }
            instance.status = "none";
            await this.evictKey(instance.key);
            this.counters.evictions++;
        };
        return this.track(instance, evict());
    }

    private async evictKey(instanceKey: string): Promise<void> {
        const { rows } = await this.host.connectionFactory.with(connection => connection.query(
            `SELECT instance_id FROM ${this.host.schema}.feed_log_instance WHERE instance_key = $1`,
            [instanceKey]));
        if (rows.length > 0) {
            await this.evictRow(rows[0].instance_id);
        }
    }

    private async evictRow(instanceId: number, connections: Connections = this.host.connectionFactory): Promise<void> {
        await this.evictWhere("instance_id = ANY($1::integer[])", [[instanceId]], connections, [instanceId]);
    }

    /**
     * Mark the instances the condition selects evicted, uncount them from
     * their shapes in the same transaction, and drop their rows. The rows of
     * `alsoIds` are dropped even when they were evicted already.
     */
    private async evictWhere(condition: string, parameters: any[], connections: Connections, alsoIds: number[] = []): Promise<void> {
        const ids = await connections.withTransaction(connection =>
            this.evictLocked(connection, condition, parameters, alsoIds));
        this.watermarks.invalidate(ids);
    }

    /**
     * The body of an eviction, in a transaction the caller holds. It takes
     * the instance rows first, in `instance_id` order, before it changes any
     * row, so that it waits for an append or a removal holding one of them
     * rather than holding a tuple that one waits for. Then the shape rows,
     * in `text_md5` order. A shape's count drops by the number of its
     * instances this transaction moved out of a live state, so a concurrent
     * initialization's increment is never lost.
     *
     * Deleting the instances' reservations is for a writer of the earlier
     * three-transaction protocol, which may still run in another process
     * during an upgrade: it fences that writer, whose insert must update its
     * reservation row to commit and finds none.
     */
    private async evictLocked(connection: PoolClient, condition: string, parameters: any[], alsoIds: number[] = []): Promise<number[]> {
        const s = this.host.schema;
        const also = `$${parameters.length + 1}::integer[]`;
        const { rows: locked } = await connection.query(
            `SELECT instance_id, state, md5(specification) AS text_md5 FROM ${s}.feed_log_instance` +
            ` WHERE ((${condition}) AND state <> 'evicted') OR instance_id = ANY(${also})` +
            ` ORDER BY instance_id FOR UPDATE`,
            [...parameters, alsoIds]);
        const live = locked.filter(r => r.state !== "evicted");
        if (live.length > 0) {
            await connection.query(
                `UPDATE ${s}.feed_log_instance SET state = 'evicted' WHERE instance_id = ANY($1::integer[])`,
                [live.map(r => r.instance_id)]);
            // Delivered to every listening process when this commits.
            await connection.query(`SELECT pg_notify($1, $2)`,
                [this.channel, notificationPayload(live.map(r => r.instance_id))]);
            const released = new Map<string, number>();
            for (const r of live) {
                released.set(r.text_md5, (released.get(r.text_md5) ?? 0) + 1);
            }
            const md5s = [...released.keys()].sort();
            await connection.query(
                `SELECT 1 FROM ${s}.feed_log_shape WHERE text_md5 = ANY($1::text[]) ORDER BY text_md5 FOR UPDATE`,
                [md5s]);
            await connection.query(
                `UPDATE ${s}.feed_log_shape sh SET instances = sh.instances - x.n` +
                ` FROM unnest($1::text[], $2::integer[]) AS x (text_md5, n)` +
                ` WHERE sh.text_md5 = x.text_md5`,
                [md5s, md5s.map(m => released.get(m)!)]);
        }
        const ids = locked.map(r => r.instance_id as number);
        if (ids.length > 0) {
            await connection.query(`DELETE FROM ${s}.feed_log_reservation WHERE instance_id = ANY($1::integer[])`, [ids]);
            // The tuple rows in key order before the delete, which takes them
            // in scan order. This process's writers hold the instance lock
            // before any tuple, so they never wait here; a writer of the
            // earlier protocol, during an upgrade, does not.
            await connection.query(
                `SELECT 1 FROM ${s}.feed_log_tuple WHERE instance_id = ANY($1::integer[])` +
                ` ORDER BY instance_id, hashes FOR UPDATE`,
                [ids]);
            await connection.query(`DELETE FROM ${s}.feed_log_tuple WHERE instance_id = ANY($1::integer[])`, [ids]);
        }
        return live.map(r => r.instance_id as number);
    }

    // ---- Write path ----

    /**
     * Append the tuples that newly saved facts complete, and remove those they
     * exclude, in every log of every process. Called after the save commits,
     * on the save's connection: every statement runs on it, so a logged save
     * checks out no connection beyond the save's own. A removal and an
     * append are one transaction each.
     *
     * A failure here does not fail the save, whose facts are already
     * committed. It evicts the logs it could not keep, so that none is served
     * with a tuple missing. If even the eviction fails on this connection,
     * the returned function retries it on a pooled one; the caller runs it
     * once it has released this connection.
     */
    async afterSave(facts: FactRecord[], connection: PoolClient): Promise<(() => Promise<void>) | null> {
        if (facts.length === 0) {
            return null;
        }
        const began = performance.now();
        this.write.saves++;
        try {
            return await this.keepLogs(facts, connection);
        }
        finally {
            this.write.totalMs += performance.now() - began;
        }
    }

    private async keepLogs(facts: FactRecord[], connection: PoolClient): Promise<(() => Promise<void>) | null> {
        const w = this.write;
        const s = this.host.schema;
        const held = heldConnection(connection);
        const types = [...new Set(facts.map(f => f.type))];
        this.demand.recordSave(types);
        const candidates: Candidate[] = [];
        const adds = new Map<number, Map<string, LogTuple>>();
        const removes = new Map<number, Map<string, LogTuple>>();
        const affected = new Set<number>();
        try {
            // The shapes with an instance initializing or ready in any
            // process that pin a saved type. See `initialize` for why a save
            // that commits after a backfill snapshot finds its shape here.
            let t = performance.now();
            const { rows: shapeRows } = await this.statement(connection,
                `SELECT specification FROM ${s}.feed_log_shape` +
                ` WHERE instances > 0 AND fact_types && $1::text[]`,
                [types]);
            w.shapesMs += performance.now() - t;
            w.shapesStatements++;
            const shapes = shapeRows
                .map(row => this.shapeOfText(row.specification))
                .filter(shape => shape.refusal === null);
            if (shapes.length === 0) {
                w.savesSkipped++;
                return null;
            }

            // Run each relevant inverse from each fact it pins. A row names the
            // instance it belongs to by its givens, and so by its instance key.
            for (const shape of shapes) {
                const factTypes = await this.host.loadFactTypesFromFeed(shape.feed, connection);
                const roleMap = await this.host.loadRolesFromFeed(shape.feed, factTypes, connection);
                const inverseStats = w.inverses[shape.shapeKey] ??= {
                    specification: shape.text, ms: 0, statements: 0, rows: 0, matched: 0
                };
                for (const inverse of shape.inverses) {
                    for (const fact of facts.filter(f => f.type === inverse.pinType)) {
                        const sql = sqlFromFeed(inverse.specification, [{ type: fact.type, hash: fact.hash }],
                            s, "", unlimited, factTypes, roleMap, false, true);
                        if (sql === null) {
                            continue;
                        }
                        const queried = performance.now();
                        const { rows } = await this.statement(connection, sql.sql, sql.parameters);
                        inverseStats.ms += performance.now() - queried;
                        inverseStats.statements++;
                        inverseStats.rows += rows.length;
                        const column = new Map(sql.labels.map((l, i) => [sql.labelNames[i], l.index]));
                        const pinName = inverse.specification.given[0].label.name;
                        for (const row of rows) {
                            const hashOf = (name: string): string =>
                                name === pinName ? fact.hash : row[`hash${column.get(name)}`];
                            const idOf = (name: string, pinId: number): number =>
                                name === pinName ? pinId : Number(row[`id${column.get(name)}`]);
                            const namedStart: ReferencesByName = {};
                            shape.feed.given.forEach(given => {
                                namedStart[given.label.name] = { type: given.label.type, hash: hashOf(given.label.name) };
                            });
                            candidates.push({
                                key: shape.keyer(namedStart),
                                shape,
                                operation: inverse.operation,
                                fact,
                                tupleOf: (labels, pinId) => ({
                                    hashes: labels.map(l => hashOf(l.name)),
                                    factBookmark: labels.map(l => idOf(l.name, pinId)).sort((a, b) => b - a)
                                })
                            });
                        }
                    }
                }
            }
            if (candidates.length === 0) {
                return null;
            }

            // Only the instances the inverses named, by their unique key.
            const keys = [...new Set(candidates.map(c => c.key))];
            t = performance.now();
            const { rows: logged } = await this.statement(connection,
                `SELECT instance_id, instance_key, specification, labels FROM ${s}.feed_log_instance` +
                ` WHERE instance_key = ANY($1::text[]) AND state <> 'evicted'`,
                [keys]);
            w.lookupMs += performance.now() - t;
            w.lookupStatements++;
            w.lookupKeys += keys.length;
            w.lookupRows += logged.length;
            if (logged.length === 0) {
                return null;
            }
            w.savesWithLogged++;
            const instanceByKey = new Map(logged.map(row => [row.instance_key as string, row]));

            // A pinned fact is the inverse's given, so its id is not among the
            // query's outputs. It is read once per save, and only for a save
            // that lands in a logged instance.
            t = performance.now();
            const pinIds = await this.factIds(facts, connection);
            w.factIdMs += performance.now() - t;
            w.factIdStatements++;

            for (const candidate of candidates) {
                const target = instanceByKey.get(candidate.key);
                if (!target || target.specification !== candidate.shape.text) {
                    // Not logged; or logged from the same shape under other
                    // label names, whose text is then in the shape set too,
                    // and whose own inverse keeps it.
                    continue;
                }
                const instanceId: number = target.instance_id;
                if (!affected.has(instanceId)) {
                    // One landing write per save and instance, as one append
                    // or removal serves it.
                    this.demand.recordWrites(candidate.key);
                }
                affected.add(instanceId);
                const pinId = pinIds.get(`${candidate.fact.type}:${candidate.fact.hash}`);
                if (pinId === undefined) {
                    throw new Error(`The saved fact ${candidate.fact.type} ${candidate.fact.hash} has no id.`);
                }
                const tuple = candidate.tupleOf(target.labels, pinId);
                w.inverses[candidate.shape.shapeKey].matched++;
                const into = candidate.operation === "add" ? adds : removes;
                const map = into.get(instanceId) ?? new Map<string, LogTuple>();
                map.set(tuple.hashes.join(","), tuple);
                into.set(instanceId, map);
            }

            if (removes.size > 0) {
                t = performance.now();
                await this.remove(removes, held);
                w.removeMs += performance.now() - t;
                w.removeStatements += 4;
            }
            if (adds.size > 0) {
                await this.append([...adds.entries()].map(([instanceId, tuples]) => ({
                    instanceId,
                    tuples: [...tuples.values()]
                })), held);
            }
            return null;
        }
        catch (error) {
            Trace.error(error);
            // The instances it reached, or, if it failed before it knew
            // them, every live instance of every shape a saved type pins.
            const evict = (connections: Connections) => affected.size > 0
                ? this.evictWhere("instance_id = ANY($1::integer[])", [[...affected]], connections, [...affected])
                : this.evictWhere("fact_types && $1::text[]", [types], connections);
            try {
                await evict(held);
                return null;
            }
            catch (e) {
                Trace.error(e);
                return () => evict(this.host.connectionFactory).catch(e => Trace.error(e));
            }
        }
    }

    /**
     * Send one of the write path's repeated statements: named, so that a
     * connection plans it once, unless the store sends feed statements
     * unnamed. The name is derived from the text, as the read path's are,
     * so there is one per inverse of each logged shape, plus the fact-id
     * and the instance lookup.
     */
    private statement(connection: PoolClient, text: string, values: any[]) {
        return this.host.feedStatements === "unnamed"
            ? connection.query(text, values)
            : connection.query({ name: logStatementName(text), text, values });
    }

    private async factIds(facts: FactRecord[], connection: PoolClient): Promise<Map<string, number>> {
        const s = this.host.schema;
        const { rows } = await this.statement(connection,
            `SELECT t.name, f.hash, f.fact_id FROM ${s}.fact f` +
            ` JOIN ${s}.fact_type t ON t.fact_type_id = f.fact_type_id` +
            ` JOIN unnest($1::text[], $2::text[]) AS v (name, hash) ON v.name = t.name AND v.hash = f.hash`,
            [facts.map(f => f.type), facts.map(f => f.hash)]);
        return new Map(rows.map(r => [`${r.name}:${r.hash}`, Number(r.fact_id)]));
    }

    /**
     * Mark tuples removed. A tuple not yet appended gets a tombstone row with
     * no position, which the append that meets it later positions and leaves
     * removed. The instance rows are locked first, in `instance_id` order, as
     * every writer of a log locks them; the removal then waits for an append
     * or an eviction of the same instance rather than racing it on a tuple.
     */
    private async remove(removes: Map<number, Map<string, LogTuple>>, connections: Connections): Promise<void> {
        const s = this.host.schema;
        const ids = [...removes.keys()].sort((a, b) => a - b);
        let removed = 0;
        await connections.withTransaction(async connection => {
            const { rows: locked } = await connection.query(
                `SELECT instance_id, generation FROM ${s}.feed_log_instance` +
                ` WHERE instance_id = ANY($1::integer[]) AND state <> 'evicted'` +
                ` ORDER BY instance_id FOR UPDATE`,
                [ids]);
            const rows = locked.flatMap(row => [...removes.get(row.instance_id)!.values()].map(t => ({
                instance_id: row.instance_id,
                generation: row.generation,
                hashes: t.hashes,
                fact_bookmark: t.factBookmark
            })));
            if (rows.length === 0) {
                return;
            }
            await connection.query(
                `INSERT INTO ${s}.feed_log_tuple (instance_id, generation, position, hashes, fact_bookmark, removed)` +
                ` SELECT instance_id, generation, NULL, hashes, fact_bookmark, true` +
                ` FROM jsonb_to_recordset($1::jsonb) AS x(instance_id integer, generation integer, hashes text[], fact_bookmark integer[])` +
                ` ORDER BY instance_id, hashes` +
                ` ON CONFLICT (instance_id, hashes) DO UPDATE SET removed = true`,
                [JSON.stringify(rows)]);
            removed = rows.length;
        });
        this.counters.removedTuples += removed;
    }

    /**
     * Append tuples to several instances' logs, in one transaction, on the
     * connection given (jinaga-spec's `FeedLog.lean`):
     *
     *     lock the instance rows, in instance_id order, FOR UPDATE   -- to COMMIT
     *     for each locked instance i:
     *       fresh := its tuples with no positioned row in i's log, each once
     *       insert fresh[k] at W_i + 1 + k; a tombstone takes the position
     *       W_i := W_i + |fresh|
     *     COMMIT                                                      -- or ROLLBACK
     *
     * Every positioned row of an instance is written while its row lock is
     * held, and the lock is held until the rows and `W` commit together, so
     * `fresh` is exact, positions stay `1 … W` with no gap, and a reader
     * that sees `W` sees every row at or below it. A failure rolls back
     * everything, `W` included: nothing is stranded and no position is
     * skipped. The caller evicts what it could not keep.
     *
     * Both statements are sent named, as the rest of the write path's are,
     * and run with sequential scans, hash joins and merge joins off for the
     * transaction (set in the same round trip as BEGIN). A connection keeps
     * the generic plan it first makes, and one made while the log tables
     * are nearly empty scans them whole: measured, an append's insert took
     * 2–6 ms instead of 0.15 once a hot log had grown, until autovacuum's
     * ANALYZE replaced the plan. With those settings the plan probes the
     * unique indexes whatever the tables' size. Sent unnamed instead, an
     * append would pay about 0.35 ms of planning.
     *
     * The lock is taken in a statement of its own. A READ COMMITTED
     * statement that waits for a row lock re-reads that row, but nothing
     * else, once it is granted; the insert's snapshot is taken after the
     * lock, so it sees the rows and the watermark of every append that held
     * the lock before.
     *
     * The switch from #158's three transactions: the merged append is safe
     * on an instance only when nothing is reserved above its watermark, that
     * is, when `next_position = W + 1`. A crash between the old insert and
     * resolve leaves committed rows above `W`, and appending at `W + 1`
     * would put two rows at one position, of which a page can return one and
     * move past the other. An instance the lock finds in that state is
     * evicted in this transaction instead of appended to: a demand-driven
     * log is rebuilt in a new generation, and a reader holding an old
     * bookmark starts it over. The check runs on every append, not once:
     * while a #158 writer may still run in another process it can reserve
     * after any merged append, which is why the merged append keeps
     * `next_position = W + 1` too. jinaga-spec proves that `N = W + 1`
     * exactly when nothing is reserved (`idle_iff`), so the instance row is
     * the whole check, and that the log is safe from such a state on
     * (`merged_switch`, `inv158_reach`). `ux_feed_log_tuple_position`, unique on
     * `(instance_id, position)`, makes any other route to a duplicate
     * position an error, and so an eviction, rather than a skipped tuple.
     */
    private async append(batches: AppendBatch[], connections: Connections): Promise<void> {
        const s = this.host.schema;
        const nonEmpty = batches
            .filter(b => b.tuples.length > 0)
            .sort((a, b) => a.instanceId - b.instanceId);
        if (nonEmpty.length === 0) {
            return;
        }
        const w = this.write;
        w.appends++;
        const t = performance.now();
        try {
            const appended = await connections.with(connection => inTransaction(connection, appendSettings, async () => {
                const { rows: locked } = await this.statement(connection,
                    `SELECT instance_id, next_position, watermark FROM ${s}.feed_log_instance` +
                    ` WHERE instance_id = ANY($1::integer[]) AND state <> 'evicted'` +
                    ` ORDER BY instance_id FOR UPDATE`,
                    [nonEmpty.map(b => b.instanceId)]);
                w.appendStatements += 3;
                const legacy = locked
                    .filter(r => Number(r.next_position) !== Number(r.watermark) + 1)
                    .map(r => r.instance_id as number);
                if (legacy.length > 0) {
                    await this.evictLocked(connection, "false", [], legacy);
                    w.legacyEvictions += legacy.length;
                }
                const ready = new Set(locked
                    .map(r => r.instance_id as number)
                    .filter(id => !legacy.includes(id)));
                const rows = nonEmpty
                    .filter(b => ready.has(b.instanceId))
                    .flatMap(b => b.tuples.map((tuple, ordinal) => ({
                        instance_id: b.instanceId,
                        ordinal,
                        hashes: tuple.hashes,
                        fact_bookmark: tuple.factBookmark
                    })));
                if (rows.length === 0) {
                    return 0;
                }
                // Fresh tuples take the next positions in the order given
                // (fact-id order for a backfill). A tombstone of a tuple
                // removed before its append is the only row the insert can
                // meet; it takes the position and stays removed.
                const { rows: counts } = await this.statement(connection,
                    `WITH x AS (` +
                    `   SELECT DISTINCT ON (instance_id, hashes) instance_id, ordinal, hashes, fact_bookmark` +
                    `   FROM jsonb_to_recordset($1::jsonb) AS x(instance_id integer, ordinal integer, hashes text[], fact_bookmark integer[])` +
                    `   ORDER BY instance_id, hashes, ordinal),` +
                    ` fresh AS (` +
                    `   SELECT x.instance_id, i.generation, x.hashes, x.fact_bookmark,` +
                    `     i.watermark + row_number() OVER (PARTITION BY x.instance_id ORDER BY x.ordinal) AS position` +
                    `   FROM x JOIN ${s}.feed_log_instance i ON i.instance_id = x.instance_id` +
                    `   WHERE NOT EXISTS (SELECT 1 FROM ${s}.feed_log_tuple t` +
                    `     WHERE t.instance_id = x.instance_id AND t.hashes = x.hashes AND t.position IS NOT NULL)),` +
                    ` inserted AS (` +
                    `   INSERT INTO ${s}.feed_log_tuple AS t (instance_id, generation, position, hashes, fact_bookmark)` +
                    `   SELECT instance_id, generation, position, hashes, fact_bookmark FROM fresh` +
                    `   ORDER BY instance_id, hashes` +
                    `   ON CONFLICT (instance_id, hashes) DO UPDATE SET position = EXCLUDED.position` +
                    `   WHERE t.position IS NULL` +
                    `   RETURNING t.instance_id),` +
                    ` counted AS (SELECT instance_id, count(*) AS n FROM inserted GROUP BY instance_id),` +
                    ` moved AS (` +
                    `   UPDATE ${s}.feed_log_instance i SET watermark = i.watermark + c.n, next_position = i.watermark + c.n + 1` +
                    `   FROM counted c WHERE i.instance_id = c.instance_id` +
                    `   RETURNING i.instance_id),` +
                    // Delivered to every listening process when this commits.
                    ` agg AS (SELECT string_agg(instance_id::text, ',') AS ids FROM moved HAVING count(*) > 0),` +
                    ` notified AS (SELECT pg_notify($2, CASE WHEN length(ids) <= ${notificationLimit} THEN ids ELSE '${everyInstance}' END) FROM agg)` +
                    ` SELECT (SELECT count(*) FROM fresh) AS fresh, (SELECT coalesce(sum(n), 0) FROM counted) AS inserted,` +
                    ` (SELECT count(*) FROM notified) AS notified`,
                    [JSON.stringify(rows), this.channel]);
                w.appendStatements++;
                const fresh = Number(counts[0].fresh);
                if (Number(counts[0].inserted) !== fresh) {
                    // Only a positioned row could have refused a fresh
                    // tuple, and the lock rules that out. Roll back rather
                    // than leave a hole below the watermark.
                    throw new Error(`The feed log inserted ${counts[0].inserted} of ${fresh} fresh tuples.`);
                }
                return fresh;
            }));
            this.counters.appendedTuples += appended;
        }
        finally {
            // After the commit (or the rollback), before the save returns.
            this.watermarks.invalidate(nonEmpty.map(b => b.instanceId));
            w.appendMs += performance.now() - t;
        }
    }

    // ---- Shapes and instances ----

    private instanceOf(feed: Specification, start: FactReference[]): InstanceState {
        const shape = this.shapeOf(feed);
        const namedStart: ReferencesByName = {};
        feed.given.forEach((given, i) => {
            // Type and hash only, as the write path keys the givens an
            // inverse returns.
            namedStart[given.label.name] = { type: start[i].type, hash: start[i].hash };
        });
        const key = shape.keyer(namedStart);
        let instance = this.instances.get(key);
        if (!instance) {
            instance = { key, shape, start, mode: "auto", status: "none", work: null };
            this.instances.set(key, instance);
        }
        return instance;
    }

    private shapeOf(feed: Specification): LogShape {
        const cached = this.shapesByFeed.get(feed);
        if (cached) {
            return cached;
        }
        const text = describeSpecification(feed, 0);
        let shape = this.shapes.get(text);
        if (!shape) {
            shape = analyzeShape(feed, text);
            this.shapes.set(text, shape);
        }
        this.shapesByFeed.set(feed, shape);
        return shape;
    }

    private shapeOfText(text: string): LogShape {
        let shape = this.shapes.get(text);
        if (!shape) {
            const parser = new SpecificationParser(text);
            parser.skipWhitespace();
            shape = analyzeShape(parser.parseSpecification(), text);
            this.shapes.set(text, shape);
        }
        return shape;
    }

    private modeOf(instance: InstanceState): FeedLogMode {
        return instance.mode !== "auto" ? instance.mode : this.defaultMode;
    }

    /** Sweep at most once per `sweepMs`, from the read path, so that no timer is needed. */
    /** The channel on which a commit that changes a log's watermark, generation or state notifies. */
    private get channel(): string {
        return `jinaga_feed_log.${this.host.schema}`;
    }

    /**
     * Listen, on a connection of its own, for other processes' changes to
     * logs. The watermark cache keeps entries only while it listens; when the
     * connection drops, every entry goes, and it tries again in a second.
     */
    private ensureListener(): void {
        if (this.listener || this.closed || !this.host.newListener) {
            return;
        }
        const client = this.host.newListener();
        this.listener = client;
        const fail = (error?: unknown) => {
            if (this.listener !== client) {
                return;
            }
            this.listener = null;
            this.stopHeartbeat();
            this.watermarks.deaf();
            if (error) {
                Trace.warn(`The feed log's listener failed: ${error}`);
            }
            client.end().catch(() => undefined);
            // A connection that went silent never answers the end; let go
            // of its socket rather than wait.
            (client as any).connection?.stream?.destroy?.();
            if (!this.closed) {
                setTimeout(() => this.ensureListener(), 1000).unref();
            }
        };
        client.on("error", fail);
        client.on("end", () => fail());
        client.on("notification", message => {
            if (message.channel === this.channel && message.payload) {
                if (message.payload === everyInstance) {
                    this.watermarks.clear();
                }
                else {
                    this.watermarks.invalidate(message.payload.split(",").map(Number));
                }
            }
        });
        client.connect()
            .then(() => client.query(`LISTEN "${this.channel.replace(/"/g, '""')}"`))
            .then(() => {
                if (this.listener === client) {
                    // A listening socket does not keep the process alive.
                    (client as any).connection?.stream?.unref?.();
                    this.watermarks.listening();
                    this.startHeartbeat(client, fail);
                }
            }, fail);
    }

    /**
     * Prove, every `heartbeatMs`, that the listening connection still
     * delivers: an answered query confirms every notification committed
     * before it was sent. One unanswered for `maxSilenceMs` drops the
     * connection, which may be open at both ends and yet carry nothing.
     */
    private startHeartbeat(client: Client, fail: (error?: unknown) => void): void {
        let pending: number | null = null;
        const beat = () => {
            if (this.listener !== client) {
                return;
            }
            const at = this.now();
            if (pending !== null) {
                if (at - pending > this.watermarks.timing.maxSilenceMs) {
                    fail(new Error(`no answer to a heartbeat in ${at - pending} ms`));
                }
                return;
            }
            pending = at;
            client.query('SELECT 1').then(() => {
                if (this.listener === client) {
                    this.watermarks.confirm(at);
                }
                pending = null;
            }, fail);
        };
        this.stopHeartbeat();
        this.heartbeat = setInterval(beat, this.watermarks.timing.heartbeatMs);
        this.heartbeat.unref();
    }

    private stopHeartbeat(): void {
        if (this.heartbeat) {
            clearInterval(this.heartbeat);
            this.heartbeat = null;
        }
    }

    private considerSweep(): void {
        if (this.now() - this.lastSweep >= this.demand.current.sweepMs) {
            this.startSweep();
        }
    }

    private track(instance: InstanceState, work: Promise<unknown>): Promise<unknown> {
        const tracked = work.finally(() => {
            this.background.delete(tracked);
            if (instance.work === tracked) {
                instance.work = null;
            }
        });
        instance.work = tracked;
        this.background.add(tracked);
        return tracked;
    }
}

/**
 * Decide whether a feed can be logged, and gather the inverses that keep its
 * log. A refusal is a reason, and leaves the feed to the fallback.
 */
export function analyzeShape(feed: Specification, text: string): LogShape {
    const givenNames = feed.given.map(g => g.label.name);
    const shape: LogShape = {
        feed,
        text,
        shapeKey: shapeKey(feed),
        keyer: instanceKeyer(feed),
        givenNames,
        refusal: null,
        inverses: [],
        factTypes: []
    };
    const refuse = (reason: string) => ({ ...shape, refusal: reason });

    if (feed.given.some(g => (g.conditions ?? []).length > 0)) {
        return refuse("a given has conditions");
    }
    for (const match of feed.matches) {
        for (const condition of match.conditions) {
            if (condition.type === "existential") {
                if (condition.exists) {
                    return refuse("a positive existential condition");
                }
                if (condition.matches.some(m => m.conditions.some(c => c.type === "existential"))) {
                    return refuse("a nested existential condition");
                }
            }
        }
    }
    const feedLabels = feed.matches.map(m => m.unknown.name);
    let inverses;
    try {
        inverses = invertSpecification(feed);
    }
    catch (e) {
        return refuse(`it cannot be inverted: ${e instanceof Error ? e.message : String(e)}`);
    }
    for (const inverse of inverses) {
        if (inverse.path !== "") {
            return refuse("an inverse of a nested specification");
        }
        const pin = inverse.inverseSpecification.given[0].label;
        if (givenNames.includes(pin.name)) {
            // The arrival of a given. A logged instance's givens are stored
            // before its log is built, so this never fires for one.
            continue;
        }
        const named = new Set([
            ...inverse.inverseSpecification.given.map(g => g.label.name),
            ...inverse.inverseSpecification.matches.map(m => m.unknown.name)
        ]);
        if ([...givenNames, ...feedLabels].some(name => !named.has(name))) {
            return refuse("an inverse does not name every label of the feed");
        }
        shape.inverses.push({
            operation: inverse.operation,
            specification: inverse.inverseSpecification,
            pinType: pin.type
        });
    }
    shape.factTypes = [...new Set(shape.inverses.map(i => i.pinType))];
    return shape;
}

/**
 * Where a reader holding a fact-id bookmark `b` resumes in a log: just
 * before the first position whose tuple's fact-id bookmark is past `b`, and
 * no later than the watermark. `firstPast` is that first position, or null
 * when no logged tuple is past `b`.
 *
 * Every tuple past `b` is either logged at or after `firstPast`, or not yet
 * logged, and so bound for a position above the watermark. Taking the last
 * position at or before `b` instead would be wrong: concurrent writers append
 * in the order they take the instance's lock, which need not be fact-id
 * order, so a tuple past `b` can sit below one that is not.
 */
export function resumePosition(watermark: number, firstPast: number | null): number {
    return firstPast === null
        ? watermark
        : Math.min(watermark, firstPast - 1);
}

async function givensStored(connection: PoolClient, schema: string, start: FactReference[], factTypes: FactTypeMap): Promise<boolean> {
    const distinct = start.filter((r, i) => start.findIndex(o => o.type === r.type && o.hash === r.hash) === i);
    const typeIds = distinct.map(r => factTypes.get(r.type));
    if (typeIds.some(id => id === undefined)) {
        return false;
    }
    const { rows } = await connection.query(
        `SELECT count(*) AS n FROM ${schema}.fact f` +
        ` JOIN unnest($1::text[], $2::integer[]) AS v (hash, fact_type_id)` +
        ` ON v.fact_type_id = f.fact_type_id AND v.hash = f.hash`,
        [distinct.map(r => r.hash), typeIds]);
    return Number(rows[0].n) === distinct.length;
}


function validateMode(mode: FeedLogMode): void {
    if (mode !== "auto" && mode !== "log" && mode !== "fallback") {
        throw new RangeError(`A feed log mode is "auto", "log" or "fallback", so it cannot be ${JSON.stringify(mode)}.`);
    }
}

/**
 * The name a write-path statement is sent under, derived from its text as
 * `feedStatementName` derives the read path's, under a prefix of its own.
 */
export function logStatementName(sql: string): string {
    return `flog_${createHash('sha1').update(sql, 'utf8').digest('hex')}`;
}

/**
 * The longest list of instance ids a notification carries. PostgreSQL refuses
 * a payload of 8000 bytes or more, and the refusal fails the transaction that
 * sends it: an append naming that many instances would roll back, and so
 * would the eviction meant to replace it, leaving logs served without the
 * tuples. Past this length a commit notifies `everyInstance` instead, and a
 * listening process drops every entry of its watermark cache.
 */
export const notificationLimit = 7000;
const everyInstance = "*";

export function notificationPayload(ids: number[]): string {
    const payload = ids.join(",");
    return payload.length <= notificationLimit ? payload : everyInstance;
}

/** Planner settings for the append's transaction; see `append`. */
const appendSettings = "SET LOCAL enable_seqscan = off; SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off";

/**
 * Run the callback in a transaction on the connection, sending `settings`
 * (statements without parameters) in the same round trip as BEGIN.
 */
async function inTransaction<T>(connection: PoolClient, settings: string, callback: () => Promise<T>): Promise<T> {
    await connection.query(`BEGIN; ${settings}`);
    try {
        const result = await callback();
        await connection.query('COMMIT');
        return result;
    }
    catch (e) {
        await connection.query('ROLLBACK');
        throw e;
    }
}

/**
 * One connection already checked out, offered through the factory's two
 * calls: `with` runs on it, and `withTransaction` runs BEGIN, the callback,
 * and COMMIT or ROLLBACK on it.
 */
function heldConnection(connection: PoolClient): Connections {
    return {
        with: callback => callback(connection),
        withTransaction: async callback => {
            try {
                await connection.query('BEGIN');
                const result = await callback(connection);
                await connection.query('COMMIT');
                return result;
            }
            catch (e) {
                await connection.query('ROLLBACK');
                throw e;
            }
        }
    };
}
