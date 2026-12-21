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
import { PoolClient } from "pg";
import { performance } from "perf_hooks";

import { DemandTracker, FeedLogMode, FeedLogThresholds } from "../feeds/feed-log/demand";
import { formatLogBookmark, isLogBookmark, parseLogBookmark } from "../feeds/feed-log/log-bookmark";
import { pageOf, ReservationBook, ReservationStatus } from "../feeds/feed-log/reservations";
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
 * instance sits at a position. Positions are allocated by reservation and
 * published by watermark, as `reservations.ts` describes: a reader is served
 * positions at or below the watermark and nothing else, so no tuple can
 * appear behind a bookmark a reader holds. Positions are never reused within
 * a generation, and a log rebuilt after eviction is a new generation.
 *
 * ## How it is kept
 *
 * - **Backfill.** A log is initialized by running the feed query once over all
 *   history, in one snapshot, and appending every tuple in fact-id bookmark
 *   order. See {@link PostgresFeedLog.initialize} for why no concurrent save
 *   is missed or doubled.
 * - **Append.** After a save commits, `afterSave` runs the inverses
 *   (jinaga's `invertSpecification`) of each shape this process logs, from
 *   each new fact they pin. An `add` inverse yields the tuples the fact
 *   completes, and a `remove` inverse the tuples it excludes. A result names
 *   the instance it belongs to by its given labels, so by its instance key,
 *   and only the instances so named are read. A save of a type no logged
 *   shape pins sends nothing.
 * - **Removal.** A feed from `buildFeeds` carries at most one, unnested,
 *   negative level, so a tuple it excludes stays excluded. The tuple's row is
 *   marked removed and its position stays a permanent gap (#158 §5.6). A
 *   restoring branch is a separate feed with a log of its own.
 *
 * ## Which reads it serves
 *
 * Demand decides (`demand.ts`): once an instance's reads within the window
 * reach `initReads` it gets a log, and when they fall below `evictReads` the
 * log is evicted. Until a log is ready every read runs the feed query, which
 * this module calls the fallback. A test or a load harness can pin an
 * instance, or every instance, to either mode with the controller.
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
 * - Everything is per process: demand, the routing of reads, and which
 *   shapes a save keeps. A process runs the inverses only of shapes of which
 *   it has an instance initializing or ready itself, so a save committed by
 *   another process sharing the database is not appended to this process's
 *   logs. Until the set of logged shapes is shared through the database, a
 *   deployment with the log enabled saves through one process.
 * - Appends happen after the save commits, in the process that saved. A
 *   crash between the commit and the append leaves the log without the tuple
 *   (#210's outbox closes that). A failed append evicts the instance, so a
 *   log never serves with a tuple missing while the process lives.
 * - A reservation stranded by a crash holds its instance's watermark until
 *   the instance is evicted.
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
    loadFactTypesFromFeed(feed: Specification): Promise<FactTypeMap>;
    loadRolesFromFeed(feed: Specification, factTypes: FactTypeMap): Promise<RoleMap>;
    idOrderValidated(): Promise<boolean>;
}

/** The control surface a host or a load harness uses. */
export interface FeedLogController {
    /** The demand thresholds in force. */
    thresholds(): FeedLogThresholds;
    /** Change the demand thresholds at runtime. Omitted fields keep their values. */
    setThresholds(thresholds: Partial<FeedLogThresholds>): FeedLogThresholds;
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
    /** Evict the instances whose demand has fallen below `evictReads`. */
    sweep(): Promise<void>;
    /** Resolves when every initialization and eviction started so far has finished. */
    idle(): Promise<void>;
    stats(): FeedLogStats;
}

export interface FeedLogStats {
    thresholds: FeedLogThresholds;
    defaultMode: FeedLogMode;
    readyInstances: number;
    initializingInstances: number;
    logReads: number;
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
    instances: { instanceKey: string; status: InstanceStatus; mode: FeedLogMode; readsInWindow: number }[];
}

/**
 * Cumulative cost of `afterSave`, the part of a save the log adds. Times are
 * wall milliseconds in this process, including the wait for a pooled
 * connection; `*Statements` count the statements sent to Postgres, transaction
 * control included.
 */
export interface FeedLogWriteStats {
    /** Calls of `afterSave` with at least one new fact. */
    saves: number;
    /**
     * Saves of which no fact has a type that a shape logged in this process
     * pins. They send no statement at all.
     */
    savesSkipped: number;
    /** Saves whose inverses named at least one logged instance. */
    savesWithLogged: number;
    /** Wall time of every `afterSave`, end to end. */
    totalMs: number;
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
    removeMs: number;
    removeStatements: number;
    reserveMs: number;
    reserveStatements: number;
    insertMs: number;
    insertStatements: number;
    resolveMs: number;
    resolveStatements: number;
    /** Calls of `append`, retries included. */
    appends: number;
    /** Pooled connections `afterSave` checked out, and its wall time waiting for them. */
    acquisitions: number;
    poolWaitMs: number;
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
        lookupMs: 0, lookupStatements: 0, lookupRows: 0, lookupKeys: 0,
        factIdMs: 0, factIdStatements: 0,
        inverses: {},
        removeMs: 0, removeStatements: 0,
        reserveMs: 0, reserveStatements: 0,
        insertMs: 0, insertStatements: 0,
        resolveMs: 0, resolveStatements: 0,
        appends: 0,
        acquisitions: 0, poolWaitMs: 0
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
    /** Whether this instance counts toward its shape in `loggedShapes`. */
    holdsShape: boolean;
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
    private readonly background = new Set<Promise<unknown>>();
    private defaultMode: FeedLogMode = "auto";
    private lastSweep = 0;
    private counters = {
        logReads: 0,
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
    /**
     * The shapes this process has an instance of that is initializing or
     * ready, with the number of such instances. `afterSave` runs only these
     * shapes' inverses, and sends nothing for a save whose types none of them
     * pins. See {@link PostgresFeedLog.initialize} for why a save committing
     * during an initialization still finds its shape here.
     */
    private readonly loggedShapes = new Map<LogShape, number>();
    /** The write path's connections, counted and timed into `write`. */
    private readonly writeConnections: Connections;

    constructor(
        private readonly host: FeedLogHost,
        thresholds: FeedLogThresholds,
        private readonly now: () => number = Date.now
    ) {
        this.demand = new DemandTracker(thresholds, now);
        this.writeConnections = countedConnections(host.connectionFactory, this.write);
    }

    // ---- Controller ----

    thresholds(): FeedLogThresholds {
        return this.demand.current;
    }

    setThresholds(thresholds: Partial<FeedLogThresholds>): FeedLogThresholds {
        return this.demand.setThresholds(thresholds);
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
        await this.host.connectionFactory.withTransaction(async connection => {
            const s = this.host.schema;
            await connection.query(`UPDATE ${s}.feed_log_instance SET state = 'evicted' WHERE state <> 'evicted'`);
            await connection.query(`DELETE FROM ${s}.feed_log_reservation`);
            await connection.query(`DELETE FROM ${s}.feed_log_tuple`);
        });
        for (const instance of this.instances.values()) {
            this.releaseShape(instance);
        }
    }

    async sweep(): Promise<void> {
        this.startSweep();
        await this.idle();
    }

    private startSweep(): void {
        this.lastSweep = this.now();
        for (const instance of this.instances.values()) {
            if (instance.status === "ready" && this.modeOf(instance) === "auto" && this.demand.shouldEvict(instance.key)) {
                this.startEvict(instance);
            }
        }
    }

    async idle(): Promise<void> {
        while (this.background.size > 0) {
            await Promise.allSettled([...this.background]);
        }
    }

    stats(): FeedLogStats {
        const instances = [...this.instances.values()].map(i => ({
            instanceKey: i.key,
            status: i.status,
            mode: i.mode,
            readsInWindow: this.demand.count(i.key)
        }));
        return {
            thresholds: this.demand.current,
            defaultMode: this.defaultMode,
            readyInstances: instances.filter(i => i.status === "ready").length,
            initializingInstances: instances.filter(i => i.status === "initializing").length,
            ...this.counters,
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
        const reads = this.demand.record(instance.key);
        this.considerSweep();
        if (instance.status === "none" && instance.shape.refusal === null) {
            const mode = this.modeOf(instance);
            if (mode === "log" || (mode === "auto" && this.demand.shouldInitialize(reads))) {
                this.startInitialize(instance);
            }
        }
        if (instance.status === "ready" && this.modeOf(instance) !== "fallback") {
            const served = await this.readLog(instance, bookmark);
            if (served) {
                this.counters.logReads++;
                return { served };
            }
        }
        this.counters.fallbackReads++;
        return { fallbackBookmark: isLogBookmark(bookmark) ? "" : bookmark };
    }

    private async readLog(instance: InstanceState, bookmark: string): Promise<FactFeed | null> {
        const logBookmark = parseLogBookmark(bookmark);
        const positions = logBookmark === null ? parseBookmarkPositions(bookmark) : null;
        if (logBookmark === null && positions === null) {
            // Not a bookmark of either kind; the fallback refuses it.
            return null;
        }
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
            this.releaseShape(instance);
            return null;
        }
        return outcome.feed;
    }

    /**
     * One page of the instance's log after a position, with the watermark and
     * the rows in one statement, so in one snapshot. A row at or below the
     * watermark committed before the watermark passed it, so any snapshot
     * that sees the watermark sees the row.
     */
    private async page(connection: PoolClient, instanceKey: string, from: number): Promise<{ feed: FactFeed; generation: number } | "absent"> {
        const s = this.host.schema;
        const { rows } = await connection.query(
            `SELECT i.generation, i.state, i.watermark, i.labels, t.position, t.hashes` +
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
            generation,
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
        // Before step 1 of the initialization is even sent, so before its
        // commit: a save that commits after the backfill snapshot finds the
        // shape here.
        this.holdShape(instance);
        const began = performance.now();
        return this.track(instance, this.initialize(instance)
            .then(ready => {
                instance.status = ready ? "ready" : "none";
                if (!ready) {
                    // Its row was evicted, or belongs to another process.
                    this.releaseShape(instance);
                }
                if (ready) {
                    const elapsed = performance.now() - began;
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
                this.releaseShape(instance);
                this.counters.failedInitializations++;
                Trace.error(error);
            }));
    }

    /**
     * Build the instance's log from history, while saves keep committing.
     *
     * Every tuple must land in the log exactly once: either the backfill
     * snapshot sees it, or a writer appends it. The order of the steps is
     * what guarantees that.
     *
     * 1. Commit the instance row, in state `initializing`. From that commit on,
     *    the instance is visible to every writer's lookup.
     * 2. Only then take the backfill snapshot.
     *
     * A tuple comes to exist when the save holding its last fact commits.
     * After its save has committed, a writer reads the in-process set of
     * logged shapes, runs those shapes' inverses, and looks up the instances
     * they name in a statement that starts after all of that.
     *
     * - If that save committed before the snapshot was taken, the snapshot
     *   sees the tuple, and the backfill appends it.
     * - If it committed after the snapshot was taken, then the writer read
     *   the set after that commit, so after the snapshot, so after step 1
     *   committed, and so after the shape entered the set, which
     *   `startInitialize` does before step 1 is sent. The writer runs the
     *   shape's inverse, which names the instance, and its lookup started
     *   after step 1 committed, so it sees the instance row. The writer
     *   appends the tuple. The shape leaves the set only once no instance of
     *   it is initializing or ready here and its eviction has committed.
     *
     * Saves take their fact ids under the save lock, in commit order, but the
     * argument does not lean on that: it reads only the order of commits and
     * statements. Both cases can hold at once, when a save commits before the
     * snapshot but looks up after step 1. Then the backfill and the writer
     * both append the tuple. The unique key on `(instance_id, hashes)` keeps
     * one of them, and the other's position stays empty, which is a resolved
     * gap readers pass over.
     *
     * The same key settles a removal racing either append: whichever of the
     * insert and the tombstone reaches the key second sees the first, whether
     * or not the first has committed, because a unique index waits for it.
     * So an exclusion that commits after the snapshot is not lost behind a
     * backfilled row.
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

        // Step 1: the instance row, visible to writers once this commits.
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
            return rows[0] as { instance_id: number; generation: number } | undefined;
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

            // Step 3: append the backfill through the same reservations writers use.
            if (!await this.append([{ instanceId, tuples }])) {
                await this.evictRow(instanceId);
                return false;
            }
            this.counters.backfilledTuples += tuples.length;

            // Step 4: open it to readers.
            const { rowCount } = await this.host.connectionFactory.with(connection => connection.query(
                `UPDATE ${s}.feed_log_instance SET state = 'ready'` +
                ` WHERE instance_id = $1 AND generation = $2 AND state = 'initializing'`,
                [instanceId, generation]));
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
            // Only once the eviction has committed: until then a save may
            // still find the row, and must keep it.
            this.releaseShape(instance);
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

    /**
     * Mark the instance evicted and drop its rows. Deleting its reservations
     * fences every writer that holds one: that writer's insert must update its
     * reservation row to commit, and finds none.
     */
    private async evictRow(instanceId: number): Promise<void> {
        const s = this.host.schema;
        await this.host.connectionFactory.withTransaction(async connection => {
            await connection.query(
                `UPDATE ${s}.feed_log_instance SET state = 'evicted' WHERE instance_id = $1`, [instanceId]);
            await connection.query(`DELETE FROM ${s}.feed_log_reservation WHERE instance_id = $1`, [instanceId]);
            await connection.query(`DELETE FROM ${s}.feed_log_tuple WHERE instance_id = $1`, [instanceId]);
        });
    }

    // ---- Write path ----

    /**
     * Append the tuples that newly saved facts complete, and remove those they
     * exclude, in every log of every process. Called after the save commits.
     *
     * A failure here does not fail the save, whose facts are already
     * committed. It evicts the logs it could not keep, so that none is served
     * with a tuple missing.
     */
    async afterSave(facts: FactRecord[]): Promise<void> {
        if (facts.length === 0) {
            return;
        }
        const began = performance.now();
        this.write.saves++;
        try {
            await this.keepLogs(facts);
        }
        finally {
            this.write.totalMs += performance.now() - began;
        }
    }

    private async keepLogs(facts: FactRecord[]): Promise<void> {
        const w = this.write;
        const s = this.host.schema;
        const types = new Set(facts.map(f => f.type));
        const shapes = [...this.loggedShapes.keys()]
            .filter(shape => shape.refusal === null && shape.factTypes.some(t => types.has(t)));
        if (shapes.length === 0) {
            // No shape logged here pins any of these types: nothing to send.
            w.savesSkipped++;
            return;
        }

        // Run each relevant inverse from each fact it pins. A row names the
        // instance it belongs to by its givens, and so by its instance key.
        const candidates: Candidate[] = [];
        const adds = new Map<number, Map<string, LogTuple>>();
        const removes = new Map<number, Map<string, LogTuple>>();
        const affected = new Set<number>();
        try {
            for (const shape of shapes) {
                const factTypes = await this.host.loadFactTypesFromFeed(shape.feed);
                const roleMap = await this.host.loadRolesFromFeed(shape.feed, factTypes);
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
                        const { rows } = await this.writeConnections.with(connection =>
                            this.statement(connection, sql.sql, sql.parameters));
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
                return;
            }

            // Only the instances the inverses named, by their unique key.
            const keys = [...new Set(candidates.map(c => c.key))];
            let t = performance.now();
            const { rows: logged } = await this.writeConnections.with(connection => this.statement(connection,
                `SELECT instance_id, instance_key, specification, labels FROM ${s}.feed_log_instance` +
                ` WHERE instance_key = ANY($1::text[]) AND state <> 'evicted'`,
                [keys]));
            w.lookupMs += performance.now() - t;
            w.lookupStatements++;
            w.lookupKeys += keys.length;
            w.lookupRows += logged.length;
            if (logged.length === 0) {
                return;
            }
            w.savesWithLogged++;
            const instanceByKey = new Map(logged.map(row => [row.instance_key as string, row]));

            // A pinned fact is the inverse's given, so its id is not among the
            // query's outputs. It is read once per save, and only for a save
            // that lands in a logged instance.
            t = performance.now();
            const pinIds = await this.factIds(facts);
            w.factIdMs += performance.now() - t;
            w.factIdStatements++;

            for (const candidate of candidates) {
                const target = instanceByKey.get(candidate.key);
                if (!target) {
                    continue;
                }
                const instanceId: number = target.instance_id;
                affected.add(instanceId);
                if (target.specification !== candidate.shape.text) {
                    // The same shape under other label names, initialized by
                    // another process. Its labels do not name this inverse's
                    // columns, so it cannot be kept from here.
                    throw new Error(`The logged instance ${candidate.key} was built from another specification text.`);
                }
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
                await this.remove(removes, this.writeConnections);
                w.removeMs += performance.now() - t;
                w.removeStatements += 3;
            }
            if (adds.size > 0) {
                const batches = [...adds.entries()].map(([instanceId, tuples]) => ({
                    instanceId,
                    tuples: [...tuples.values()]
                }));
                // One retry with fresh reservations; a writer whose
                // reservation was fenced or aborted inserted nothing.
                if (!await this.append(batches, this.writeConnections) && !await this.append(batches, this.writeConnections)) {
                    throw new Error("The feed log could not append a save's tuples.");
                }
            }
        }
        catch (error) {
            Trace.error(error);
            const toEvict = affected.size > 0
                ? [...affected]
                : await this.instancesOf(shapes).catch(e => { Trace.error(e); return [] as number[]; });
            for (const instanceId of toEvict) {
                await this.evictRow(instanceId).catch(e => Trace.error(e));
            }
        }
    }

    /** Every instance of these shapes not evicted, in any process. */
    private async instancesOf(shapes: LogShape[]): Promise<number[]> {
        const { rows } = await this.host.connectionFactory.with(connection => connection.query(
            `SELECT instance_id FROM ${this.host.schema}.feed_log_instance` +
            ` WHERE state <> 'evicted' AND specification = ANY($1::text[])`,
            [shapes.map(shape => shape.text)]));
        return rows.map(r => r.instance_id as number);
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

    private async factIds(facts: FactRecord[]): Promise<Map<string, number>> {
        const s = this.host.schema;
        const { rows } = await this.writeConnections.with(connection => this.statement(connection,
            `SELECT t.name, f.hash, f.fact_id FROM ${s}.fact f` +
            ` JOIN ${s}.fact_type t ON t.fact_type_id = f.fact_type_id` +
            ` JOIN unnest($1::text[], $2::text[]) AS v (name, hash) ON v.name = t.name AND v.hash = f.hash`,
            [facts.map(f => f.type), facts.map(f => f.hash)]));
        return new Map(rows.map(r => [`${r.name}:${r.hash}`, Number(r.fact_id)]));
    }

    /**
     * Mark tuples removed. A tuple not yet inserted gets a tombstone row with
     * no position, so that its insert lands on the unique key and does nothing.
     */
    private async remove(removes: Map<number, Map<string, LogTuple>>, connections: Connections): Promise<void> {
        const s = this.host.schema;
        const rows = [...removes.entries()]
            .flatMap(([instanceId, tuples]) => [...tuples.values()].map(t => ({
                instance_id: instanceId,
                hashes: t.hashes,
                fact_bookmark: t.factBookmark
            })));
        // The statement inserts in `(instance_id, hashes)` order, as every
        // insert into this table does, so two writers taking overlapping
        // unique keys take them in the same order and cannot deadlock.
        await connections.withTransaction(async connection => {
            await connection.query(
                `INSERT INTO ${s}.feed_log_tuple (instance_id, generation, position, hashes, fact_bookmark, removed)` +
                ` SELECT x.instance_id, i.generation, NULL, x.hashes, x.fact_bookmark, true` +
                ` FROM jsonb_to_recordset($1::jsonb) AS x(instance_id integer, hashes text[], fact_bookmark integer[])` +
                ` JOIN ${s}.feed_log_instance i ON i.instance_id = x.instance_id AND i.state <> 'evicted'` +
                ` ORDER BY x.instance_id, x.hashes` +
                ` ON CONFLICT (instance_id, hashes) DO UPDATE SET removed = true`,
                [JSON.stringify(rows)]);
        });
        this.counters.removedTuples += rows.length;
    }

    /**
     * Reserve, insert and resolve (#158 §5.1 to §5.4), for several instances
     * at once. Returns false when any reservation could not commit, in which
     * case its positions became a resolved gap and its tuples are not in the
     * log; the caller retries or evicts.
     *
     * Each step locks the instance rows it touches in `instance_id` order, so
     * two writers touching overlapping instances cannot deadlock. The insert
     * holds no instance lock at all.
     */
    private async append(batches: AppendBatch[], connections: Connections = this.host.connectionFactory): Promise<boolean> {
        const s = this.host.schema;
        const nonEmpty = batches
            .filter(b => b.tuples.length > 0)
            .sort((a, b) => a.instanceId - b.instanceId);
        if (nonEmpty.length === 0) {
            return true;
        }
        const ids = nonEmpty.map(b => b.instanceId);
        const w = this.write;
        w.appends++;

        // Reserve: a short lock on each instance row, to move N and record the range.
        let t = performance.now();
        const reservations = await connections.withTransaction(async connection => {
            const { rows: locked } = await connection.query(
                `SELECT instance_id, generation, next_position FROM ${s}.feed_log_instance` +
                ` WHERE instance_id = ANY($1::integer[]) AND state <> 'evicted'` +
                ` ORDER BY instance_id FOR UPDATE`,
                [ids]);
            const reserved: { instanceId: number; generation: number; first: number; last: number; tuples: LogTuple[] }[] = [];
            for (const row of locked) {
                const batch = nonEmpty.find(b => b.instanceId === row.instance_id)!;
                const book = ReservationBook.load(Number(row.next_position), 0, []);
                const range = book.reserve(batch.tuples.length);
                reserved.push({ instanceId: row.instance_id, generation: row.generation, ...range, tuples: batch.tuples });
                await connection.query(
                    `UPDATE ${s}.feed_log_instance SET next_position = $2 WHERE instance_id = $1`,
                    [row.instance_id, book.nextPosition]);
            }
            if (reserved.length > 0) {
                await connection.query(
                    `INSERT INTO ${s}.feed_log_reservation (instance_id, generation, first_position, last_position, status)` +
                    ` SELECT instance_id, generation, first_position, last_position, 'pending'` +
                    ` FROM jsonb_to_recordset($1::jsonb) AS x(instance_id integer, generation integer, first_position bigint, last_position bigint)`,
                    [JSON.stringify(reserved.map(r => ({
                        instance_id: r.instanceId,
                        generation: r.generation,
                        first_position: r.first,
                        last_position: r.last
                    })))]);
            }
            w.reserveStatements += 3 + locked.length + (reserved.length > 0 ? 1 : 0);
            return reserved;
        });
        w.reserveMs += performance.now() - t;
        if (reservations.length === 0) {
            // Every instance was evicted meanwhile; nothing to keep.
            return true;
        }

        // Insert: outside any instance lock. The reservation row is the
        // fence. Its update to `committed` is the committed outcome, recorded
        // in the same transaction as the tuples; a reservation already
        // resolved has no row to update, and its tuples are not written.
        let committed = 0;
        t = performance.now();
        try {
            committed = await connections.withTransaction(async connection => {
                const keys = reservations.map(r => ({ instance_id: r.instanceId, generation: r.generation, first_position: r.first }));
                const { rows: owned } = await connection.query(
                    `UPDATE ${s}.feed_log_reservation r SET status = 'committed'` +
                    ` FROM jsonb_to_recordset($1::jsonb) AS x(instance_id integer, generation integer, first_position bigint)` +
                    ` WHERE r.instance_id = x.instance_id AND r.generation = x.generation` +
                    ` AND r.first_position = x.first_position AND r.status = 'pending'` +
                    ` RETURNING r.instance_id, r.first_position`,
                    [JSON.stringify(keys)]);
                const ownedKeys = new Set(owned.map(o => `${o.instance_id}:${o.first_position}`));
                const rows = reservations
                    .filter(r => ownedKeys.has(`${r.instanceId}:${r.first}`))
                    .flatMap(r => r.tuples.map((t, i) => ({
                        instance_id: r.instanceId,
                        generation: r.generation,
                        position: r.first + i,
                        hashes: t.hashes,
                        fact_bookmark: t.factBookmark
                    })));
                if (rows.length > 0) {
                    await connection.query(
                        `INSERT INTO ${s}.feed_log_tuple (instance_id, generation, position, hashes, fact_bookmark)` +
                        ` SELECT instance_id, generation, position, hashes, fact_bookmark` +
                        ` FROM jsonb_to_recordset($1::jsonb) AS x(instance_id integer, generation integer, position bigint, hashes text[], fact_bookmark integer[])` +
                        ` ORDER BY instance_id, hashes` +
                        ` ON CONFLICT (instance_id, hashes) DO NOTHING`,
                        [JSON.stringify(rows)]);
                }
                w.insertStatements += 3 + (rows.length > 0 ? 1 : 0);
                return owned.length;
            });
            this.counters.appendedTuples += reservations
                .reduce((n, r) => n + r.tuples.length, 0);
        }
        finally {
            w.insertMs += performance.now() - t;
            // Resolve: complete what committed, abort what did not. Both delete
            // the reservation and advance the watermark as far as the
            // remaining reservations allow.
            t = performance.now();
            await this.resolve(reservations, connections);
            w.resolveMs += performance.now() - t;
        }
        return committed === reservations.length;
    }

    private async resolve(reservations: { instanceId: number; generation: number; first: number; last: number }[], connections: Connections): Promise<void> {
        const s = this.host.schema;
        const ids = [...new Set(reservations.map(r => r.instanceId))].sort((a, b) => a - b);
        await connections.withTransaction(async connection => {
            const { rows: locked } = await connection.query(
                `SELECT instance_id, generation, next_position, watermark FROM ${s}.feed_log_instance` +
                ` WHERE instance_id = ANY($1::integer[]) ORDER BY instance_id FOR UPDATE`,
                [ids]);
            await connection.query(
                `DELETE FROM ${s}.feed_log_reservation r` +
                ` USING jsonb_to_recordset($1::jsonb) AS x(instance_id integer, generation integer, first_position bigint)` +
                ` WHERE r.instance_id = x.instance_id AND r.generation = x.generation AND r.first_position = x.first_position`,
                [JSON.stringify(reservations.map(r => ({
                    instance_id: r.instanceId,
                    generation: r.generation,
                    first_position: r.first
                })))]);
            const { rows: remaining } = await connection.query(
                `SELECT instance_id, generation, first_position, last_position, status FROM ${s}.feed_log_reservation` +
                ` WHERE instance_id = ANY($1::integer[])`,
                [ids]);
            this.write.resolveStatements += 5;
            for (const row of locked) {
                const pending = remaining
                    .filter(r => r.instance_id === row.instance_id && r.generation === row.generation)
                    .map(r => ({ first: Number(r.first_position), last: Number(r.last_position), status: r.status as ReservationStatus }));
                const watermark = ReservationBook
                    .load(Number(row.next_position), Number(row.watermark), pending)
                    .resolve([]);
                if (watermark !== Number(row.watermark)) {
                    this.write.resolveStatements++;
                    await connection.query(
                        `UPDATE ${s}.feed_log_instance SET watermark = $2 WHERE instance_id = $1`,
                        [row.instance_id, watermark]);
                }
            }
        });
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
            instance = { key, shape, start, mode: "auto", status: "none", work: null, holdsShape: false };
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

    private holdShape(instance: InstanceState): void {
        if (!instance.holdsShape) {
            instance.holdsShape = true;
            this.loggedShapes.set(instance.shape, (this.loggedShapes.get(instance.shape) ?? 0) + 1);
        }
    }

    private releaseShape(instance: InstanceState): void {
        if (instance.holdsShape) {
            instance.holdsShape = false;
            const n = (this.loggedShapes.get(instance.shape) ?? 1) - 1;
            if (n > 0) {
                this.loggedShapes.set(instance.shape, n);
            }
            else {
                this.loggedShapes.delete(instance.shape);
            }
        }
    }

    private modeOf(instance: InstanceState): FeedLogMode {
        return instance.mode !== "auto" ? instance.mode : this.defaultMode;
    }

    /** Sweep at most once per window, from the read path, so that no timer is needed. */
    private considerSweep(): void {
        if (this.now() - this.lastSweep >= this.demand.current.windowMs) {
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
 * in the order they reserve, which need not be fact-id order, so a tuple past
 * `b` can sit below one that is not.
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
 * The connection factory's two calls, counting each connection checked out
 * and the wall time spent waiting for it from the pool into `stats`. The
 * transaction is the factory's own: BEGIN, the callback, COMMIT or ROLLBACK.
 */
function countedConnections(factory: ConnectionFactory, stats: FeedLogWriteStats): Connections {
    const counted = <T>(callback: (connection: PoolClient) => Promise<T>): Promise<T> => {
        let asked = performance.now();
        return factory.with(async connection => {
            stats.acquisitions++;
            stats.poolWaitMs += performance.now() - asked;
            try {
                return await callback(connection);
            }
            finally {
                // A transient error retries; time its next wait from here.
                asked = performance.now();
            }
        });
    };
    return {
        with: counted,
        withTransaction: <T>(callback: (connection: PoolClient) => Promise<T>) => counted(async connection => {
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
        })
    };
}
