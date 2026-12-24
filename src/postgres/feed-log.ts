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
import { createHash, randomUUID } from "crypto";
import { PoolClient } from "pg";
import { performance } from "perf_hooks";

import { DemandTracker, FeedLogMode, FeedLogTrigger } from "../feeds/feed-log/demand";
import { formatLogBookmark, isLogBookmark, parseLogBookmark } from "../feeds/feed-log/log-bookmark";
import { pageOf } from "../feeds/feed-log/log-page";
import { WatermarkCache, WatermarkToken } from "../feeds/feed-log/watermark-cache";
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
 * jinaga-spec states this protocol (`FeedLog.lean`'s merged model) and
 * proves it (`Proofs/FeedLog.lean`): positions dense in commit order
 * (`reach_dense`), no late publication, read completeness (`delivered`),
 * deadlock freedom under one lock order (`ordered_no_cycle`), and refinement
 * of #158's reserve, insert and resolve run back to back (`merged_refines`).
 *
 * ## How it is kept
 *
 * - **Backfill.** A log is initialized by running the feed query once over all
 *   history, in one snapshot, and appending every tuple in fact-id bookmark
 *   order. See {@link PostgresFeedLog.initialize} for why no concurrent save
 *   is missed or doubled.
 * - **Append.** After a save commits, on the save's own connection,
 *   `afterSave` takes from this process's live instances the shapes that
 *   have an instance initializing or ready and pin one of the saved types,
 *   with each instance's generation, and runs their inverses (jinaga's
 *   `invertSpecification`) from each new fact they pin. An `add` inverse
 *   yields the tuples the fact completes, and a `remove` inverse the tuples
 *   it excludes. A result names the instance it belongs to by its given
 *   labels, so by its instance key, which this process finds in memory. A
 *   save of a type no logged shape pins sends no statement.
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
 * `feed_log_instance` it needs first, in `instance_id` order, and only then
 * touches rows of `feed_log_tuple`. Saves, reads, initializations and
 * evictions run concurrently on the pool's connections, so the order matters
 * within one process. An append, a removal and an eviction all hold an
 * instance's row lock before they touch its tuples, so two of them never
 * wait for one another on a tuple, whatever order each takes its tuples in,
 * and no cycle of waits can form (jinaga-spec's `ordered_no_cycle`, with the
 * instance rows as the only locks waited for). Step 1 of an initialization
 * takes one instance row.
 * The save's advisory lock plays no part: `afterSave` runs after the save
 * has committed and released it.
 *
 * ## Which reads it serves
 *
 * Cost decides (`demand.ts`): an instance gets a log once the connection
 * time its store reads would have saved over the decay horizon, less what
 * the writes landing in it would have cost the log, exceeds the cost of
 * building it, which a probe counting the feed's tuples estimates before the
 * first init (`probe`), and loses it when that net saving turns negative, when its shape no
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
 *   initialized): the fallback reads from the start. A log position says
 *   nothing about fact ids, so the only safe fact-id bookmark is the empty
 *   one. A store with the log turned off reads every log bookmark so.
 * - Log bookmark to a ready log an earlier run of the server left: served
 *   from it at once, from its position when the generation matches.
 *
 * ## Limits
 *
 * - One process per database. The server assumes it, as the replicator's
 *   image (which wraps the Postgres image) deploys it. The live instances
 *   and their generations, the recovery state and the watermark cache are
 *   this process's memory, kept by its own commits: a second process saving
 *   to the same database would not append to this one's logs, nor drop its
 *   cached watermarks. A process that starts fences the saves of every
 *   earlier one (see "Crash recovery"). Logs an earlier run left are found
 *   again: the live instances are loaded from `feed_log_instance` at start.
 * - Appends happen after the save commits, in the process that saved. A
 *   crash between the commit and the calls loses nothing: the next start
 *   reruns the work of every fact above the durable mark (see "Crash
 *   recovery"). A failed call leaves its facts pending, and their work
 *   reruns in the background until it commits.
 * - Appends to one instance are serialized by its row lock, so the writers
 *   of a hot instance queue for it. Appends to different instances do not.
 * - Shapes logged: feeds with no positive existential condition, no nested
 *   negation, and no condition on a given, whose every inverse names the
 *   feed's labels and givens. Every other feed is always served by the
 *   fallback. An instance is logged only once all its givens are stored, so a
 *   late given cannot complete a tuple behind a bookmark (jinaga-spec#146).
 * - Purge is not reflected: a purge evicts every log, in the transaction
 *   that deletes the facts, and serves none while it runs (see {@link
 *   PostgresFeedLog.purge}). A store with the log turned off clears the
 *   mark in that transaction instead ({@link clearFeedLogMark}), so the
 *   next store with the log on evicts every log when it starts.
 *
 * ## Crash recovery
 *
 * jinaga-spec states this protocol (`FeedLogRecovery.lean`) and proves it
 * (`Proofs/FeedLogRecovery.lean`), over every interleaving of saves, their
 * replies in any order, work completing in any order, failed calls, crashes
 * at any point, recoveries and re-initializations.
 *
 * - **The mark.** `feed_log_mark.high` is `m`: every committed fact with
 *   `fact_id <= m` has had its log work committed (`high_safe`). It is
 *   written as `GREATEST(m, bound)` in a transaction of its own, at most
 *   every `markIntervalMs` once work completes, where `bound` is the least
 *   of `known` (the largest fact id this process knows committed), the floor
 *   of every outstanding save, and every pending fact's id less one. A fact
 *   is pending from its save's reply until its removal and append calls
 *   have committed, so the mark never passes work a crash could lose.
 * - **Saves.** A save is outstanding from just before its insert, with
 *   `known` then as its floor: its ids are above it, whatever order the
 *   replies come back in. Its reply makes its facts pending, and only then
 *   is it dropped. A save whose insert fails may have committed and lost
 *   its reply, or may still be waiting at the save lock in its backend, so
 *   its floor stays until it is settled: `jinaga_revoke_save` revokes the
 *   save's token and looks its facts up by hash in one call under the save
 *   lock, and the insert, which carries the token, is refused once it is
 *   revoked. So it committed before and its facts are found, each above the
 *   floor becoming pending, or it never commits (assumption 9, `lost-reply`).
 *   A lookup that fails is retried, the floor holding the mark meanwhile.
 * - **Work.** A fact's work takes the live instances' generations before its
 *   inverse queries, and each call writes an instance only in the generation
 *   taken, so a tuple queried against one generation never lands in a later
 *   one (`stale-generation`). A call that fails leaves the fact pending.
 * - **Recovery.** Before the first save, `start` bumps the epoch and reads
 *   the largest fact id under the save lock, evicts the instances an earlier
 *   process left initializing, and makes every fact above the mark pending,
 *   its work rerun through the same calls, beside new saves. Reruns are
 *   absorbed by the append's unique key and `NOT EXISTS` and the tombstone
 *   rule (`content_perm`). Once nothing is pending the mark reaches the
 *   largest fact id (`quiet_advance`) and every ready log holds exactly the
 *   feed's results (`quiet_exact`). With no mark yet, or too many facts
 *   above it, recovery evicts every log and moves the mark instead, a
 *   re-initialization the theorems cover (`evict-at-startup`, `deploy`):
 *   an evicted log is served by the fallback until it is initialized again.
 * - **Serving during recovery.** A ready log an earlier run left is served
 *   at the first read: a tuple it lacks lands above its watermark, behind no
 *   bookmark (`replay_above`), and a reader that keeps reading receives it
 *   (`recovered_delivered`). Every reachable log is one the merged append
 *   reaches (`reach_log`), so the theorems of "What a log holds" hold
 *   through crashes.
 * - **The fence.** PostgreSQL runs a dead client's statement to completion,
 *   so a save of the previous process can still be waiting at the save lock
 *   when this one starts. Each save passes this process's epoch to
 *   `jinaga_insert_under_save_lock`, which refuses a stale one (JF001) once
 *   it holds the lock; the bump took the same lock, and held it while
 *   `known` was read (`admitted_awaited`, `late-commit-fenced`,
 *   `late-commit-before-fence`). A store of this process that meets JF001
 *   was fenced by another store on its schema: it recovers again and
 *   retries the save, which keeps tests that open several stores working;
 *   two live processes on one database remain unsupported.
 *
 * What the model leaves out, and how the server stands: one call writes
 * several instances, and a save holds several facts, both one commit for
 * all of them, so done-ness is one event per call; `initialize`'s own steps
 * are argued in its comment, not modelled; the fact-id bookmark's crossing
 * onto a log is argued under "Bookmarks".
 */

/** What the store lends the log: its connections and its type and role caches. */
export interface FeedLogHost {
    connectionFactory: ConnectionFactory;
    schema: string;
    /**
     * Whether the write path's repeated statements (the inverses) are sent
     * named, as the read path's feed statements are. `"unnamed"` is for a
     * transaction-mode pooler.
     */
    feedStatements: FeedStatementMode;
    /** With a connection, any load runs on it rather than on a pooled one. */
    loadFactTypesFromFeed(feed: Specification, connection?: PoolClient): Promise<FactTypeMap>;
    loadRolesFromFeed(feed: Specification, factTypes: FactTypeMap, connection?: PoolClient): Promise<RoleMap>;
    idOrderValidated(): Promise<boolean>;
    /** The first key of the save lock (`PostgresStore`), which recovery takes to fence older processes. */
    saveLockKey: number;
}

/** A committed fact whose log work is pending: its id, type and hash. */
export interface LoggedFact {
    id: number;
    type: string;
    hash: string;
}

/**
 * A save issued and not yet settled, with its floor: the largest fact id
 * this process knew committed when it was issued.
 */
export interface SaveTicket {
    readonly floor: number;
    /**
     * The save's own token, which its insert carries. `failed` revokes it
     * under the save lock, after which the insert is refused (JF002).
     */
    readonly token: string;
}

/** The steps of a fact's log work a test may hold (`PostgresFeedLog.onStep`). */
export type FeedLogStep = "ret" | "lost" | "generation" | "query" | "remove" | "append" | "done" | "failed";

/** The error a save meets when a later process has started on its schema. */
export const fencedErrorCode = "JF001";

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
     * Stop the background work (retries of failed work, the mark's writes)
     * and resolve once everything this log started has finished, so that
     * the pool can be ended. The facts still pending are rerun by the next
     * start's recovery. The store's `close` calls it.
     */
    close(): Promise<void>;
    /** Turn the watermark cache on or off (on by default). */
    setWatermarkCache(enabled: boolean): void;
    /**
     * Advance the durable high-water mark `m` as far as the work this
     * process knows committed allows, and resolve with it.
     */
    advanceMark(): Promise<number>;
    stats(): FeedLogStats;
}

/** The crash-recovery state of this process (jinaga-spec's `FeedLogRecovery.lean`). */
export interface FeedLogRecoveryStats {
    /** This process's epoch, the one its saves pass to the save lock's fence. */
    epoch: number | null;
    /** The durable mark `m` as this process last wrote or read it. */
    high: number;
    /** The largest fact id this process knows committed. */
    known: number;
    /** Saves issued and not settled. */
    outstanding: number;
    /** Committed facts whose log work has not committed. */
    pending: number;
    /** Of those, the ones whose work runs in the background (recovery, retries). */
    rerun: number;
    /** Facts found above `m` at startup, and whether the startup evicted every log instead. */
    recoveredFacts: number;
    evictedAtStartup: boolean;
    /** Initializations an earlier process left unfinished, evicted at startup. */
    abandonedInitializations: number;
    /** From the start of recovery until nothing it found was pending, in ms; null until then. */
    recoveryMs: number | null;
    /** Background batches of log work run, and those that failed. */
    rerunBatches: number;
    rerunFailures: number;
    /** Failed saves whose facts were looked up, and the facts found committed. */
    lostReplies: number;
    lostReplyFacts: number;
    /** Writes of `m`. */
    advances: number;
    /** Restarts after this process's saves were fenced by a later one. */
    restarts: number;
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
    /** Connection time successful initializations held, summed: what the trigger records as their cost. */
    initConnectionMsTotal: number;
    /** The last successful initialization, by part. */
    lastInit: FeedLogInitCost | null;
    /** Init probes run (`probe`), those whose count ran past its budget, and the count statements' wall time, summed. */
    probes: number;
    probesExceeded: number;
    probeMsTotal: number;
    /** Where the write path spends its time; cumulative. */
    write: FeedLogWriteStats;
    recovery: FeedLogRecoveryStats;
    watermarkCache: { enabled: boolean; entries: number };
    /**
     * Per instance this process knows: decayed reads and landing writes, the
     * observed connection time of one read on each path, and the net saving
     * and init cost the trigger compares, in ms.
     */
    instances: {
        instanceKey: string; status: InstanceStatus; mode: FeedLogMode; reads: number; writes: number;
        fallbackMs: number | null; logMs: number | null; net: number; initCost: number;
        /** Whether `initCost` was measured or estimated by the probe, rather than only bounded below. */
        initCostKnown: boolean;
    }[];
}

/**
 * What one initialization cost. Times are milliseconds: `connectionMs` the
 * connection time it held from checkout to release, summed over its
 * checkouts, of which `snapshotMs` is the backfill's snapshot and `appendMs`
 * the append of its `tuples`. `pages` counts the statements that read the
 * feed in the snapshot: one, or none for a feed that names a type or role the
 * store has never seen.
 */
export interface FeedLogInitCost {
    tuples: number;
    pages: number;
    wallMs: number;
    connectionMs: number;
    snapshotMs: number;
    appendMs: number;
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
     * Saves of which no fact has a type that a logged shape pins. They send
     * no statement.
     */
    savesSkipped: number;
    /** Saves whose inverses named at least one logged instance. */
    savesWithLogged: number;
    /** Wall time of every `afterSave`, end to end. */
    totalMs: number;
    /**
     * The lookup of the logged shapes that pin a saved type, and of the
     * generations of their live instances, in this process's memory. No
     * statement: the instances an inverse names are found there too.
     */
    shapesMs: number;
    /** Inverse queries, by shape key. */
    inverses: { [shapeKey: string]: FeedLogInverseStats };
    /** Removals: one call each, the instance locks and the tombstones. */
    removeMs: number;
    removeStatements: number;
    /**
     * Appends: one call each, the instance locks, the insert and the move of
     * the watermark.
     */
    appendMs: number;
    appendStatements: number;
    /** Calls of `append`. */
    appends: number;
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
        shapesMs: 0,
        inverses: {},
        removeMs: 0, removeStatements: 0,
        appendMs: 0, appendStatements: 0,
        appends: 0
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
    /** Whether an init probe of the instance is running. */
    probing: boolean;
}

/**
 * How the log checks out a pooled connection. Every write it makes is one
 * call that is its own transaction, so it opens no transaction block.
 */
interface Connections {
    with<T>(callback: (connection: PoolClient) => Promise<T>): Promise<T>;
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
    fact: LoggedFact;
    tupleOf: (labels: LogLabel[], pinId: number) => LogTuple;
}

/**
 * An instance live in the database (initializing or ready), as this process
 * knows it. Every change of an instance's generation or state is made by
 * this process (one process per database), and this record is replaced
 * before anything that relies on it can observe the change: after step 1 of
 * an initialization returns and before its backfill snapshot, and after an
 * eviction commits.
 */
interface LiveInstance {
    id: number;
    key: string;
    specification: string;
    labels: LogLabel[];
    /** The instance's givens, in the order of its feed's givens. */
    start: FactReference[];
    generation: number;
    state: "initializing" | "ready";
}

/**
 * The live instances by shape text, then by instance key. Each shape's map is
 * replaced, never changed, so a writer that takes it before its inverse
 * queries holds the generations of that moment however long the queries run.
 */
type LiveShapes = Map<string, ReadonlyMap<string, LiveInstance>>;

/**
 * The live instances an eviction selects: every one, unless `instanceIds`
 * names them or `factTypes` names a type they pin (both, if both are given).
 */
interface EvictionSelection {
    instanceIds?: number[];
    factTypes?: string[];
}

/** What an eviction moved out of a live state: the instances, and the text of each one's shape. */
interface Evicted {
    ids: number[];
    specifications: string[];
}

interface AppendBatch {
    instanceId: number;
    /** The generation noted before the tuples were queried: the call writes the instance only in it. */
    generation: number;
    tuples: LogTuple[];
}

/** The tuples a call writes to one instance, by their hashes, with the generation noted before they were queried. */
interface RemoveBatch {
    generation: number;
    tuples: Map<string, LogTuple>;
}

/** The fallback's page size, so a page is the same size on either path. */
const pageLimit = 100;
/**
 * The backfill's planner settings, `SET LOCAL` in its snapshot: the join
 * order the statement is written in, which its probe's count also walks.
 * With the given pinned by hash the planner prices every join at a row or
 * two, so it walks the feed by nested index probes from the given with or
 * without a limit (integration-test/load/RESULTS.md, "Backfill in one pass").
 */
const BACKFILL_SETTINGS =
    "SELECT set_config('join_collapse_limit', '1', true), set_config('from_collapse_limit', '1', true)";
const unlimited = 2147483647;
/**
 * How often, at most, the durable mark is written. Recovery reruns the work of
 * the facts above it, so a lagging mark costs only that.
 */
const defaultMarkIntervalMs = 100;
/** Facts per background batch of log work (recovery, retries). */
const rerunBatch = 200;
/** Failed background batches in a row after which the logs their facts' types pin are evicted. */
const evictAfterFailures = 3;
/**
 * Above this many facts past the mark at startup, recovery evicts every log
 * and moves the mark to the largest fact id, rather than rerunning each
 * fact's work: as many as a store with the log turned off for a while saves.
 */
const recoveryLimit = 100_000;

function isFenced(error: unknown): boolean {
    return (error as any)?.code === fencedErrorCode;
}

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
        initMsMax: 0,
        initConnectionMsTotal: 0,
        lastInit: null as FeedLogInitCost | null,
        probes: 0,
        probesExceeded: 0,
        probeMsTotal: 0
    };
    private write = emptyWriteStats();
    /**
     * Invalidated by this process's own commits only (appends, evictions,
     * ready), because the server assumes one process per database: no other
     * process changes a log.
     */
    private readonly watermarks: WatermarkCache;
    /**
     * The instances initializing or ready in the database: the shapes whose
     * inverses a save runs, and the generation each instance's calls write.
     * See `initialize` for why a save that commits during a backfill finds
     * its instance here. Read at startup from `feed_log_instance`, for the
     * logs an earlier run of the server left, and kept by this process from
     * then on.
     */
    private live: LiveShapes = new Map();
    private readonly liveById = new Map<number, LiveInstance>();

    // ---- Crash recovery (jinaga-spec's FeedLogRecovery.lean) ----
    //
    // The process's memory of the protocol: lost in a crash, rebuilt by
    // `start`. `known` rises only from a save's returned ids, from the ids a
    // failed save's lookup finds, and from `start`'s read under the save lock.
    private started: Promise<void> | null = null;
    private restarting: Promise<void> | null = null;
    private epochValue: number | null = null;
    private known = 0;
    private high = 0;
    private readonly outstanding = new Set<SaveTicket>();
    private readonly pending = new Map<number, LoggedFact>();
    /** Pending facts whose work the background drain runs: recovery's, and retries. */
    private readonly rerun = new Set<number>();
    private draining: Promise<void> | null = null;
    private advancing: Promise<unknown> | null = null;
    private advanceAgain = false;
    private markTimer: NodeJS.Timeout | null = null;
    /** Set by `close`: no background work starts, and the retry loops stop. */
    private closed = false;
    /** The waits between retries, which `close` ends early. */
    private readonly pauses = new Set<() => void>();
    /** Purges running: while any is, no log is served and none is initialized. */
    private purges = 0;
    /** Reads of a log in flight, which a purge waits for before it deletes. */
    private readonly logReads = new Set<Promise<unknown>>();
    /**
     * Facts whose save's own log work failed, by id, with their types, until
     * a retry commits that work. The save notified its listeners when it
     * returned, so a log of a shape that pins one of these types may lack a
     * tuple a woken listener reads for: those logs are not served meanwhile.
     */
    private readonly unsettled = new Map<number, string>();
    private lastAdvance = 0;
    private recoveryBegan = 0;
    private recoveryIds = new Set<number>();
    private recovery = {
        recoveredFacts: 0, evictedAtStartup: false, abandonedInitializations: 0, recoveryMs: null as number | null,
        rerunBatches: 0, rerunFailures: 0, lostReplies: 0, lostReplyFacts: 0, advances: 0, restarts: 0
    };
    /** At most one write of the mark per this many ms (`Infinity`: only `advanceMark` writes it). */
    markIntervalMs = defaultMarkIntervalMs;
    /**
     * A test seam: when set, each step of a fact's log work awaits it first,
     * so a test can hold, fail or abandon the work at that step. Never set in
     * production.
     */
    onStep: ((step: FeedLogStep, facts: number[]) => Promise<void> | void) | undefined = undefined;

    constructor(
        private readonly host: FeedLogHost,
        trigger: FeedLogTrigger,
        private readonly now: () => number = Date.now
    ) {
        this.demand = new DemandTracker(trigger, now);
        this.watermarks = new WatermarkCache();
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
        await this.evictWhere({}, this.host.connectionFactory);
    }

    setWatermarkCache(enabled: boolean): void {
        this.watermarks.setEnabled(enabled);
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
        // A ready log an earlier run left, which no read has asked for since,
        // has no state here yet. It is enrolled, so that it counts against
        // `maxLogs` and pays its way like any other: never read since, it
        // is among the first evicted past the budget.
        for (const live of this.liveById.values()) {
            if (live.state === "ready" && !this.instances.has(live.key)) {
                this.instances.set(live.key, {
                    key: live.key, shape: this.shapeOfText(live.specification), start: live.start,
                    mode: "auto", status: "ready", work: null, probing: false
                });
            }
        }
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

    async close(): Promise<void> {
        this.closed = true;
        if (this.markTimer) {
            clearTimeout(this.markTimer);
            this.markTimer = null;
        }
        this.pauses.forEach(wake => wake());
        await this.idle();
    }

    /**
     * Wait between retries. The timer does not keep the process alive, and
     * `close` ends the wait at once.
     */
    private pause(ms: number): Promise<void> {
        if (this.closed) {
            return Promise.resolve();
        }
        return new Promise(resolve => {
            const wake = () => {
                clearTimeout(timer);
                this.pauses.delete(wake);
                resolve();
            };
            const timer = setTimeout(wake, ms);
            timer.unref();
            this.pauses.add(wake);
        });
    }

    stats(): FeedLogStats {
        const instances = [...this.instances.values()].map(i => {
            const { reads, writes, fallbackMs, logMs } = this.demand.counts(i.key);
            return {
                instanceKey: i.key, status: i.status, mode: i.mode, reads, writes, fallbackMs, logMs,
                net: this.demand.net(i.key), initCost: this.demand.initCost(i.key),
                initCostKnown: this.demand.initCostKnown(i.key)
            };
        });
        return {
            trigger: this.demand.current,
            defaultMode: this.defaultMode,
            readyInstances: instances.filter(i => i.status === "ready").length,
            initializingInstances: instances.filter(i => i.status === "initializing").length,
            ...this.counters,
            recovery: {
                epoch: this.epochValue, high: this.high, known: this.known,
                outstanding: this.outstanding.size, pending: this.pending.size, rerun: this.rerun.size,
                ...this.recovery
            },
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
        if (instance.status === "none" && instance.work === null && this.modeOf(instance) !== "fallback" &&
            this.liveInstance(instance)?.state === "ready") {
            // A ready log an earlier run left (or this process kept while it
            // held no state for the instance). It is served at once: once
            // recovery has rerun the work above the mark it is exact
            // (`quiet_exact`), and before that every tuple it lacks lands
            // above its watermark, behind no bookmark (`replay_above`,
            // `recovered_delivered`).
            instance.status = "ready";
        }
        if (instance.status === "none" && instance.shape.refusal === null) {
            const mode = this.modeOf(instance);
            if (mode === "log" || (mode === "auto" && this.worthLogging(instance))) {
                this.startInitialize(instance);
            }
            else if (mode === "auto") {
                this.considerProbe(instance);
            }
        }
        if (instance.status === "ready" && this.modeOf(instance) !== "fallback" && !this.heldBack(instance)) {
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
            // Tracked from this turn, with no await since `heldBack`, so a
            // purge that begins later waits for it.
            const reading = this.readLog(instance, bookmark);
            const tracked = reading.finally(() => this.logReads.delete(tracked));
            this.logReads.add(tracked);
            const served = await reading;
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
     * Whether the instance's ready log is not to be served now: a purge is
     * running, or a save's failed work that may complete a tuple of it waits
     * to be retried. The fallback reads the facts themselves, so it is exact
     * meanwhile, and a reader crosses back onto the log as under "Bookmarks".
     */
    private heldBack(instance: InstanceState): boolean {
        if (this.purges > 0) {
            return true;
        }
        if (this.unsettled.size === 0) {
            return false;
        }
        const types = new Set(this.unsettled.values());
        return instance.shape.factTypes.some(type => types.has(type));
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
            // Evicted since this process found it ready, or never ready.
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

    // ---- Init probe ----

    /** Start a probe of the instance's init cost when the trigger wants one and none is running. */
    private considerProbe(instance: InstanceState): void {
        if (instance.probing || instance.work) {
            return;
        }
        if (!this.demand.wantsProbe(instance.key)) {
            return;
        }
        instance.probing = true;
        const tracked: Promise<unknown> = this.probe(instance, this.demand.current.probeTimeoutMs)
            .catch(error => Trace.error(error))
            .finally(() => {
                instance.probing = false;
                this.background.delete(tracked);
            });
        this.background.add(tracked);
    }

    /**
     * Count the feed's tuples as the backfill would find them, with its join
     * order and no ordering or limit, and record the count and the
     * connection time it took (`DemandTracker.recordProbe`). A count that
     * runs past `timeoutMs` is stopped, and that is recorded instead
     * (`recordProbeExceeded`). A probe that fails otherwise records nothing,
     * so the next read of the instance probes it again.
     */
    private async probe(instance: InstanceState, timeoutMs: number): Promise<void> {
        const s = this.host.schema;
        const { feed } = instance.shape;
        const factTypes = await this.host.loadFactTypesFromFeed(feed);
        const roleMap = await this.host.loadRolesFromFeed(feed, factTypes);
        const idOrderValidated = await this.host.idOrderValidated();
        const sql = sqlFromFeed(feed, instance.start, s, "", unlimited, factTypes, roleMap, idOrderValidated);
        this.counters.probes++;
        if (sql === null) {
            // A type or role the store has never seen: no tuples, nothing to walk.
            this.demand.recordProbe(instance.key, 0, 0);
            return;
        }
        const timeout = Math.max(1, Math.ceil(timeoutMs));
        await this.host.connectionFactory.with(async connection => {
            await connection.query('BEGIN READ ONLY');
            let ok = false;
            try {
                await connection.query(
                    `SELECT set_config('join_collapse_limit', '1', true), set_config('from_collapse_limit', '1', true),` +
                    ` set_config('statement_timeout', $1, true)`, [String(timeout)]);
                const began = performance.now();
                try {
                    const { rows } = await connection.query(sql.count.sql, sql.count.parameters);
                    const ms = performance.now() - began;
                    this.counters.probeMsTotal += ms;
                    this.demand.recordProbe(instance.key, Number(rows[0].n), ms);
                    ok = true;
                }
                catch (error: any) {
                    if (error?.code !== '57014') {
                        throw error;
                    }
                    // query_canceled: the count ran past its timeout.
                    this.counters.probeMsTotal += performance.now() - began;
                    this.counters.probesExceeded++;
                    this.demand.recordProbeExceeded(instance.key, timeout);
                }
            }
            finally {
                await connection.query(ok ? 'COMMIT' : 'ROLLBACK');
            }
        });
    }

    // ---- Initialization ----

    private startInitialize(instance: InstanceState): Promise<unknown> {
        if (instance.work) {
            return instance.work;
        }
        if (instance.status !== "none" || instance.shape.refusal !== null || this.purges > 0) {
            return Promise.resolve();
        }
        instance.status = "initializing";
        const began = performance.now();
        const cost: FeedLogInitCost = { tuples: 0, pages: 0, wallMs: 0, connectionMs: 0, snapshotMs: 0, appendMs: 0 };
        return this.track(instance, this.initialize(instance, cost)
            .then(ready => {
                instance.status = ready ? "ready" : "none";
                if (ready === "adopted") {
                    // A log an earlier run left ready: nothing was built, so
                    // nothing is learned of what building it costs.
                }
                else if (ready) {
                    cost.wallMs = performance.now() - began;
                    this.demand.recordInit(instance.key, cost.connectionMs);
                    this.counters.initializations++;
                    this.counters.initMsTotal += cost.wallMs;
                    this.counters.initMsMax = Math.max(this.counters.initMsMax, cost.wallMs);
                    this.counters.initConnectionMsTotal += cost.connectionMs;
                    this.counters.lastInit = { ...cost };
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
     * Build the instance's log from history, while saves keep committing on
     * other pooled connections.
     *
     * Every tuple must land in the log exactly once: either the backfill
     * snapshot sees it, or a writer appends it. The order of the steps is
     * what guarantees that.
     *
     * 1. In one statement, insert the instance row in state `initializing`
     *    (or move an evicted row to the next generation), and once it
     *    returns record the instance and its generation in this process's
     *    live set (`setLive`).
     * 2. Only then take the backfill snapshot.
     *
     * A tuple comes to exist when the save holding its last fact commits.
     * After its save has committed, a writer takes the live set: the shapes
     * whose inverses it runs and the generation of each of their instances
     * (`work`). It runs the inverses after that, and writes each tuple
     * only into the generation it took.
     *
     * - If that save committed before the snapshot was taken, the snapshot
     *   sees the tuple, and the backfill appends it.
     * - If it committed after the snapshot was taken, then the writer took
     *   the live set after that commit, so after the snapshot, so after step
     *   1 was recorded. The set is this process's memory, and this process
     *   runs one turn at a time, so the writer finds the instance in this
     *   generation and appends the tuple to it.
     *
     * A writer that took the set before step 1 was recorded holds no entry
     * for the instance, or an earlier generation, which the calls refuse; its
     * save committed before it took the set, so before the snapshot, which
     * sees the tuple. That is also why a tuple queried against an earlier
     * generation must not land in this one (jinaga-spec's
     * `stale-generation`): this backfill read a later graph, which may hold a
     * witness that excludes it. An instance leaves the live set only once
     * the eviction that ends it has committed. This rests on the server's
     * assumption of one process per database: an instance another process
     * initialized would not be in this set.
     *
     * Saves take their fact ids under the save lock, in commit order, but the
     * argument does not lean on that: it reads only the order of commits and
     * statements. Both cases can hold at once, when a save commits before the
     * snapshot but takes the live set after step 1. Then the backfill and the writer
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
    private async initialize(instance: InstanceState, cost: FeedLogInitCost): Promise<boolean | "adopted"> {
        const s = this.host.schema;
        await this.ensureStarted();
        if (this.liveInstance(instance)?.state === "ready") {
            return "adopted";
        }
        // Every checkout below goes through `connections`, which adds the
        // time each holds its connection to the cost.
        const factory = this.host.connectionFactory;
        const connections: Connections = {
            with: callback => factory.with(async connection => {
                const t = performance.now();
                try {
                    return await callback(connection);
                }
                finally {
                    cost.connectionMs += performance.now() - t;
                }
            })
        };
        const { feed } = instance.shape;
        const factTypes = await this.host.loadFactTypesFromFeed(feed);
        const roleMap = await this.host.loadRolesFromFeed(feed, factTypes);
        const idOrderValidated = await this.host.idOrderValidated();
        // The order the fallback returns a tuple's facts in. A feed that
        // names a type or role the store has never seen has no statement, and
        // no tuples either, until a fact brings that type in; its log starts
        // empty, with the facts in the order the matches declare them.
        const probe = sqlFromFeed(feed, instance.start, s, "", unlimited, factTypes, roleMap, idOrderValidated);
        const labels: LogLabel[] = probe
            ? probe.labels.map((l, i) => ({ name: probe.labelNames[i], type: l.type }))
            : feed.matches.map(m => ({ name: m.unknown.name, type: m.unknown.type }));
        const givens = instance.start.map(r => ({ type: r.type, hash: r.hash }));

        // Step 1: the instance row, visible to writers once this process
        // records it below. One statement outside a transaction block, so
        // the row lock it takes on an evicted row it reuses is held only
        // while PostgreSQL works.
        const created = await connections.with(async connection => {
            const { rows } = await connection.query(
                `INSERT INTO ${s}.feed_log_instance` +
                ` (instance_key, shape_key, specification, givens, labels, fact_types, generation, state, watermark)` +
                ` VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::text[], 1, 'initializing', 0)` +
                ` ON CONFLICT (instance_key) DO UPDATE SET` +
                `   generation = ${s}.feed_log_instance.generation + 1,` +
                `   state = 'initializing', watermark = 0,` +
                `   specification = EXCLUDED.specification, givens = EXCLUDED.givens,` +
                `   labels = EXCLUDED.labels, fact_types = EXCLUDED.fact_types` +
                ` WHERE ${s}.feed_log_instance.state = 'evicted'` +
                ` RETURNING instance_id, generation`,
                [instance.key, instance.shape.shapeKey, instance.shape.text, JSON.stringify(givens),
                    JSON.stringify(labels), instance.shape.factTypes]);
            return rows.length === 0 ? undefined : rows[0] as { instance_id: number; generation: number };
        });
        if (!created) {
            // Live in the database, and not ready in this process's view:
            // left initializing by a step 1 of this process whose outcome
            // it never learned. No reader is served from it; evict it so the
            // next read can build it.
            await this.evictKey(instance.key);
            return false;
        }
        const instanceId = created.instance_id;
        const generation = created.generation;
        // Before the snapshot: a writer that notes the instance's generation
        // from here on writes into this one.
        this.setLive({
            id: instanceId, key: instance.key, specification: instance.shape.text,
            labels, start: instance.start, generation, state: "initializing"
        });

        try {
            // Step 2: the backfill, in one snapshot taken after step 1 committed.
            const snapshotBegan = cost.connectionMs;
            const tuples = await connections.with(async connection => {
                await connection.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
                try {
                    if (!await givensStored(connection, s, instance.start, factTypes)) {
                        return null;
                    }
                    if (probe === null) {
                        return [];
                    }
                    // One statement, so the snapshot walks the feed once.
                    // Paging it would bound nothing: every tuple is held
                    // here until the append. And a statement after the
                    // first re-walks every row a bookmark bound placed past
                    // its first join cannot cut (the completions feed's).
                    await connection.query(BACKFILL_SETTINGS);
                    const { rows } = await connection.query(probe.backfill.sql, probe.backfill.parameters);
                    cost.pages++;
                    return rows.map((row): LogTuple => ({
                        hashes: probe.labels.map(l => row[`hash${l.index}`]),
                        factBookmark: row.bookmark
                    }));
                }
                finally {
                    await connection.query('COMMIT');
                }
            });
            cost.snapshotMs = cost.connectionMs - snapshotBegan;
            if (tuples === null) {
                await this.evictRow(instanceId, connections);
                return false;
            }

            // Step 3: append the backfill through the same append writers use.
            const appendBegan = cost.connectionMs;
            await this.append([{ instanceId, generation, tuples }], connections);
            cost.appendMs = cost.connectionMs - appendBegan;
            cost.tuples = tuples.length;
            this.counters.backfilledTuples += tuples.length;

            // Step 4: open it to readers.
            const { rowCount } = await connections.with(connection => connection.query(
                `UPDATE ${s}.feed_log_instance SET state = 'ready'` +
                ` WHERE instance_id = $1 AND generation = $2 AND state = 'initializing'`,
                [instanceId, generation]));
            this.watermarks.invalidate([instanceId]);
            if (rowCount === 1) {
                this.setLive({
                    id: instanceId, key: instance.key, specification: instance.shape.text,
                    labels, start: instance.start, generation, state: "ready"
                });
            }
            return rowCount === 1;
        }
        catch (error) {
            await this.evictRow(instanceId, connections).catch(e => Trace.error(e));
            throw error;
        }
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
        await this.evictWhere({ instanceIds: [instanceId] }, connections, [instanceId]);
    }

    /**
     * Mark the live instances the selection names evicted and drop their
     * rows, then, once that has committed, uncount them from their shapes.
     * The rows of `alsoIds` are dropped even when they were evicted already.
     *
     * One call, `jinaga_feed_log_evict` (`setup.sql`), which is its own
     * transaction. It takes the instance rows first, in `instance_id` order,
     * before it changes any row, so that it waits for an append or a removal
     * holding one of them rather than holding a tuple that one waits for; and
     * it holds them only while PostgreSQL works. The update and the delete
     * run in a query after the lock, whose snapshot sees every tuple an
     * append that held the lock before it committed.
     */
    private async evictWhere(selection: EvictionSelection, connections: Connections, alsoIds: number[] = []): Promise<void> {
        // Started first, so that the live set it changes below is loaded.
        await this.ensureStarted();
        this.evicted(await this.evictRows(selection, connections, alsoIds));
    }

    /** The eviction's call alone, which changes nothing in this process. */
    private async evictRows(selection: EvictionSelection, connections: Connections, alsoIds: number[] = []): Promise<Evicted> {
        const { rows } = await connections.with(connection => connection.query(
            `SELECT instance_id, specification` +
            ` FROM public.jinaga_feed_log_evict($1::text, $2::integer[], $3::text[], $4::integer[])`,
            [this.host.schema, selection.instanceIds ?? null, selection.factTypes ?? null, alsoIds]));
        return {
            ids: rows.map(r => r.instance_id as number),
            specifications: rows.map(r => r.specification as string)
        };
    }

    /** After an eviction commits: drop the cached watermarks and the instances from the live set. */
    private evicted(evicted: Evicted): void {
        this.watermarks.invalidate(evicted.ids);
        this.dropLive(evicted.ids);
    }

    // ---- Purge ----

    /**
     * Run a purge's deletes, and evict every live log in the same
     * transaction, so that no committed state holds a live log with a tuple
     * of a purged fact: not after the purge, and not after a crash, whose
     * recovery reruns only the facts above the mark and cannot see a
     * deletion. Logs are built again from a snapshot taken after the purge.
     *
     * From its start until the eviction is recorded, no log is served and
     * none is initialized (`heldBack`, `startInitialize`), and before it
     * deletes it waits for the log reads and the initializations already
     * running: a backfill whose snapshot came before the deletes would build
     * a log of facts the purge removed. Saves' log work needs no waiting: it
     * writes an instance only in the generation it noted, and an evicted one
     * in none.
     *
     * This rests on the purge running in the process that keeps the logs
     * (one process per database). A store with the log turned off keeps no
     * live set to evict from, so it clears the mark instead, in the same
     * transaction ({@link clearFeedLogMark}).
     */
    async purge(deletes: (connection: PoolClient) => Promise<number>): Promise<number> {
        await this.ensureStarted();
        this.purges++;
        try {
            await this.quiesce();
            const { count, evicted } = await this.host.connectionFactory.withTransaction(async connection => {
                const count = await deletes(connection);
                if (count === 0) {
                    return { count, evicted: null };
                }
                const { rows } = await connection.query(
                    `SELECT instance_id, specification` +
                    ` FROM public.jinaga_feed_log_evict($1::text, NULL, NULL, '{}'::integer[])`,
                    [this.host.schema]);
                const evicted: Evicted = {
                    ids: rows.map(r => r.instance_id as number),
                    specifications: rows.map(r => r.specification as string)
                };
                return { count, evicted };
            });
            if (evicted !== null) {
                for (const instance of this.instances.values()) {
                    instance.status = "none";
                }
                this.evicted(evicted);
                this.counters.evictions += evicted.ids.length;
            }
            return count;
        }
        finally {
            this.purges--;
        }
    }

    /** Wait for the log reads and the instances' work (initializations, evictions) running now. */
    private async quiesce(): Promise<void> {
        for (;;) {
            const running = [
                ...this.logReads,
                ...[...this.instances.values()].map(i => i.work).filter((w): w is Promise<unknown> => w !== null)
            ];
            if (running.length === 0) {
                return;
            }
            await Promise.allSettled(running);
        }
    }

    // ---- Crash recovery ----

    /**
     * Recover, once, before this process issues its first save: the store's
     * `ready` awaits it (jinaga-spec's `FeedLogRecovery.lean`, `recover`).
     *
     * 1. Under the save lock, bump the epoch and read the largest fact id,
     *    so `known` counts every fact committed before this process, and a
     *    save of an earlier process still waiting at the lock in its backend
     *    is refused when it gets the lock (`jinaga_insert_under_save_lock`).
     * 2. With no mark yet (the first run with this table), or with more than
     *    `recoveryLimit` facts above it, evict every log and set the mark to
     *    that largest id: a re-initialization of every log, which the
     *    theorems cover (`evict-at-startup`). Otherwise evict the instances
     *    an earlier process left initializing, which nothing would finish,
     *    and make every fact above the mark pending, its work rerun in the
     *    background through the same calls as a save's (`work`).
     * 3. Load the live instances.
     */
    start(): Promise<void> {
        if (this.started === null) {
            this.started = this.recover(true).catch(error => {
                this.started = null;
                throw error;
            });
        }
        return this.started;
    }

    private ensureStarted(): Promise<void> {
        return this.start();
    }

    /** This process's epoch, which its saves pass to the save lock's fence. */
    get epoch(): number | null {
        return this.epochValue;
    }

    /**
     * After a save of this process was fenced at epoch `seen`: a later
     * process started on this schema, so this one is no longer the only
     * one. Recover again, taking a new epoch, as a process starting would,
     * except that it evicts no initialization (the other process's may be
     * running). A deployment runs one process per database, so this happens
     * only to a process whose successor has started; tests that open two
     * stores on one schema rely on it.
     */
    restart(seen: number | null): Promise<void> {
        if (seen !== this.epochValue) {
            return this.start();
        }
        if (this.restarting === null) {
            this.recovery.restarts++;
            this.restarting = this.recover(false).finally(() => {
                this.restarting = null;
            });
        }
        return this.restarting;
    }

    private async recover(startup: boolean): Promise<void> {
        const s = this.host.schema;
        const factory = this.host.connectionFactory;
        this.recoveryBegan = performance.now();
        const { high, epoch, maxId } = await factory.with(async connection => {
            await connection.query('BEGIN');
            try {
                await connection.query('SELECT pg_advisory_xact_lock($1, hashtext(lower($2)))', [this.host.saveLockKey, s]);
                const { rows: [mark] } = await connection.query(
                    `INSERT INTO ${s}.feed_log_mark AS m (id, high, epoch) VALUES (true, NULL, 1)` +
                    ` ON CONFLICT (id) DO UPDATE SET epoch = m.epoch + 1 RETURNING high, epoch`);
                // Every earlier token is fenced by the epoch now.
                await connection.query(`DELETE FROM ${s}.feed_log_revoked`);
                // After the lock: every save that held it has committed.
                const { rows: [max] } = await connection.query(`SELECT coalesce(max(fact_id), 0) AS max FROM ${s}.fact`);
                await connection.query('COMMIT');
                return {
                    high: mark.high === null ? null : Number(mark.high),
                    epoch: Number(mark.epoch),
                    maxId: Number(max.max)
                };
            }
            catch (error) {
                await connection.query('ROLLBACK').catch(() => undefined);
                throw error;
            }
        });
        this.epochValue = epoch;
        this.known = Math.max(this.known, maxId);
        let found: LoggedFact[] = [];
        if (high === null || maxId - high > recoveryLimit) {
            const evicted = await this.evictRows({}, factory);
            this.watermarks.invalidate(evicted.ids);
            await factory.with(connection => connection.query(
                `UPDATE ${s}.feed_log_mark SET high = GREATEST(coalesce(high, 0), $1)`, [maxId]));
            this.high = Math.max(this.high, maxId);
            this.recovery.evictedAtStartup = true;
        }
        else {
            this.high = Math.max(this.high, high);
            if (startup) {
                const { rows } = await factory.with(connection => connection.query(
                    `SELECT instance_id FROM ${s}.feed_log_instance WHERE state = 'initializing'`));
                if (rows.length > 0) {
                    const ids = rows.map(r => r.instance_id as number);
                    const evicted = await this.evictRows({ instanceIds: ids }, factory, ids);
                    this.watermarks.invalidate(evicted.ids);
                    this.recovery.abandonedInitializations += evicted.ids.length;
                }
            }
            const { rows } = await factory.with(connection => connection.query(
                `SELECT f.fact_id, t.name, f.hash FROM ${s}.fact f` +
                ` JOIN ${s}.fact_type t ON t.fact_type_id = f.fact_type_id` +
                ` WHERE f.fact_id > $1 ORDER BY f.fact_id`, [high]));
            found = rows.map(r => ({ id: Number(r.fact_id), type: r.name as string, hash: r.hash as string }));
        }
        const { rows: instances } = await factory.with(connection => connection.query(
            `SELECT instance_id, instance_key, specification, givens, labels, generation, state` +
            ` FROM ${s}.feed_log_instance WHERE state <> 'evicted'`));
        this.live = new Map();
        this.liveById.clear();
        for (const row of instances) {
            this.setLive({
                id: row.instance_id, key: row.instance_key, specification: row.specification,
                labels: row.labels, start: row.givens, generation: row.generation, state: row.state
            });
        }
        for (const fact of found) {
            this.pending.set(fact.id, fact);
            this.rerun.add(fact.id);
            this.recoveryIds.add(fact.id);
        }
        this.recovery.recoveredFacts += found.length;
        this.checkRecovered();
        this.scheduleDrain();
    }

    private checkRecovered(): void {
        if (this.recovery.recoveryMs === null && [...this.recoveryIds].every(id => !this.pending.has(id))) {
            this.recovery.recoveryMs = performance.now() - this.recoveryBegan;
            this.recoveryIds.clear();
        }
    }

    // ---- Saves: outstanding, returned, failed ----

    /**
     * A save is about to send its insert: record it outstanding, with the
     * largest fact id this process knows committed as its floor. Every id the
     * save is given is above it, whatever order saves come back in.
     */
    issue(): SaveTicket {
        const ticket = { floor: this.known, token: randomUUID() };
        this.outstanding.add(ticket);
        return ticket;
    }

    /** The save's insert committed with these facts: they are pending until their log work commits. */
    async returned(ticket: SaveTicket, facts: LoggedFact[]): Promise<void> {
        await this.step("ret", facts.map(f => f.id));
        for (const fact of facts) {
            this.pending.set(fact.id, fact);
            this.known = Math.max(this.known, fact.id);
        }
        this.outstanding.delete(ticket);
    }

    /**
     * The save's insert failed, perhaps after it committed: a reset
     * connection can lose the reply of a call that committed. The floor stays
     * outstanding until the facts are looked up by hash; every one found
     * above the floor was committed by this save or one that ran beside it,
     * and becomes pending, its work run in the background. Only then is the
     * floor dropped. A lookup that fails is retried; the floor holds the
     * mark back meanwhile.
     */
    failed(ticket: SaveTicket, facts: FactReference[]): void {
        if (facts.length === 0) {
            this.outstanding.delete(ticket);
            return;
        }
        this.recovery.lostReplies++;
        const settle = async () => {
            for (let attempt = 0; !this.closed; attempt++) {
                try {
                    const found = await this.host.connectionFactory.with(connection => this.revoke(ticket, facts, connection));
                    for (const fact of found) {
                        if (fact.id > ticket.floor && !this.pending.has(fact.id)) {
                            this.pending.set(fact.id, fact);
                            this.rerun.add(fact.id);
                            this.known = Math.max(this.known, fact.id);
                            this.recovery.lostReplyFacts++;
                        }
                    }
                    this.outstanding.delete(ticket);
                    this.scheduleDrain();
                    await this.step("lost", found.map(f => f.id)).catch(() => undefined);
                    return;
                }
                catch (error) {
                    Trace.error(error);
                    await this.pause(Math.min(5000, 50 * 2 ** attempt));
                }
            }
        };
        this.trackBackground(settle());
    }

    /**
     * Settle a failed save and look its facts up, in one call under the save
     * lock (`jinaga_revoke_save`): its token is revoked, so an insert of it
     * that has not taken the lock yet is refused, and one that took it
     * before has committed, and its facts are found (assumption 9).
     */
    private async revoke(ticket: SaveTicket, facts: FactReference[], connection: PoolClient): Promise<LoggedFact[]> {
        const { rows } = await connection.query(
            `SELECT fact_id, name, hash FROM public.jinaga_revoke_save($1, $2, $3, $4::text[], $5::text[])`,
            [this.host.saveLockKey, this.host.schema, ticket.token, facts.map(f => f.type), facts.map(f => f.hash)]);
        return rows.map(r => ({ id: Number(r.fact_id), type: r.name as string, hash: r.hash as string }));
    }

    // ---- The mark ----

    /**
     * How far the mark may advance (`Proc.bound`): below every pending fact
     * and the floor of every outstanding save, and no further than the
     * facts known committed.
     */
    private bound(): number {
        let bound = this.known;
        for (const ticket of this.outstanding) {
            bound = Math.min(bound, ticket.floor);
        }
        for (const id of this.pending.keys()) {
            bound = Math.min(bound, id - 1);
        }
        return bound;
    }

    /**
     * Write `m := GREATEST(m, bound)` in a transaction of its own. A fact
     * leaves `pending` only once its calls have committed, so the bound never
     * passes a fact whose work might be lost (`high_safe`). A lower mark is
     * always safe, so concurrent writes need only `GREATEST`.
     */
    async advanceMark(): Promise<number> {
        await this.ensureStarted();
        const bound = this.bound();
        if (bound > this.high) {
            await this.host.connectionFactory.with(connection => connection.query(
                `UPDATE ${this.host.schema}.feed_log_mark SET high = GREATEST(high, $1)`, [bound]));
            this.high = Math.max(this.high, bound);
            this.recovery.advances++;
        }
        return this.high;
    }

    /** Write the mark soon: at most once per `markIntervalMs`, never two at once. */
    private considerAdvance(): void {
        if (this.advancing) {
            this.advanceAgain = true;
            return;
        }
        if (this.closed || this.markTimer || !Number.isFinite(this.markIntervalMs)) {
            return;
        }
        const wait = this.lastAdvance + this.markIntervalMs - this.now();
        if (wait > 0) {
            this.markTimer = setTimeout(() => {
                this.markTimer = null;
                this.considerAdvance();
            }, wait);
            this.markTimer.unref();
            return;
        }
        this.lastAdvance = this.now();
        this.advancing = this.trackBackground(this.advanceMark()
            .catch(error => Trace.error(error))
            .finally(() => {
                this.advancing = null;
                if (this.advanceAgain) {
                    this.advanceAgain = false;
                    this.considerAdvance();
                }
            }));
    }

    // ---- Write path ----

    /**
     * Append the tuples that newly saved facts complete, and remove those they
     * exclude, in every log. Called after the save commits, on the save's
     * connection: every statement runs on it, so a logged save checks out no
     * connection beyond the save's own. A removal and an append are one call
     * each, and each call is its own transaction.
     *
     * A failure here does not fail the save, whose facts are already
     * committed. The facts stay pending and their work is rerun in the
     * background until it commits (`fail` in jinaga-spec's model): a log may
     * lack their tuples meanwhile, which then land above its watermark,
     * behind no bookmark (`replay_above`).
     */
    async afterSave(facts: LoggedFact[], connection: PoolClient): Promise<void> {
        if (facts.length === 0) {
            return;
        }
        const began = performance.now();
        this.write.saves++;
        this.demand.recordSave([...new Set(facts.map(f => f.type))]);
        try {
            await this.work(facts, heldConnection(connection));
            for (const fact of facts) {
                this.pending.delete(fact.id);
            }
            this.considerAdvance();
            await this.step("done", facts.map(f => f.id));
        }
        catch (error) {
            Trace.error(error);
            for (const fact of facts) {
                this.rerun.add(fact.id);
                this.unsettled.set(fact.id, fact.type);
            }
            this.scheduleDrain();
        }
        finally {
            this.write.totalMs += performance.now() - began;
        }
    }

    /** Run the pending facts in `rerun` in batches, in fact-id order, until none is left. */
    private scheduleDrain(): void {
        if (this.closed || this.draining || this.rerun.size === 0) {
            return;
        }
        this.draining = this.trackBackground(this.drain().finally(() => {
            this.draining = null;
            this.scheduleDrain();
        }));
    }

    private async drain(): Promise<void> {
        let failures = 0;
        while (!this.closed && this.rerun.size > 0) {
            const batch = [...this.rerun].sort((a, b) => a - b).slice(0, rerunBatch)
                .map(id => this.pending.get(id))
                .filter((f): f is LoggedFact => f !== undefined);
            if (batch.length === 0) {
                this.rerun.clear();
                break;
            }
            this.recovery.rerunBatches++;
            try {
                await this.host.connectionFactory.with(connection => this.work(batch, heldConnection(connection)));
                for (const fact of batch) {
                    this.pending.delete(fact.id);
                    this.rerun.delete(fact.id);
                    this.unsettled.delete(fact.id);
                }
                failures = 0;
                this.checkRecovered();
                this.considerAdvance();
                await this.step("done", batch.map(f => f.id));
            }
            catch (error) {
                Trace.error(error);
                this.recovery.rerunFailures++;
                failures++;
                if (failures >= evictAfterFailures) {
                    // Allowed, and the facts stay pending: a log that keeps
                    // failing is not served with their tuples missing.
                    await this.evictWhere({ factTypes: [...new Set(batch.map(f => f.type))] }, this.host.connectionFactory)
                        .catch(e => Trace.error(e));
                }
                await this.pause(Math.min(5000, 50 * 2 ** (failures - 1)));
            }
        }
    }

    private async step(step: FeedLogStep, facts: number[]): Promise<void> {
        if (this.onStep) {
            await this.onStep(step, facts);
        }
    }

    /**
     * One batch of committed facts' log work (jinaga-spec's `query`, `remove`
     * and `append`): take the live instances of the shapes a fact's type
     * pins, with their generations, before any inverse query; run the
     * inverses; then the removal call, then the append call, each writing an
     * instance only in the generation taken. It throws when a call fails,
     * and the caller leaves the facts pending. Rerun, it writes nothing twice:
     * the append skips a tuple already positioned and the removal marks again.
     */
    private async work(facts: LoggedFact[], held: Connections): Promise<void> {
        const ids = facts.map(f => f.id);
        try {
            await this.workSteps(facts, ids, held);
        }
        catch (error) {
            await this.step("failed", ids).catch(() => undefined);
            throw error;
        }
    }

    private async workSteps(facts: LoggedFact[], ids: number[], held: Connections): Promise<void> {
        const w = this.write;
        const s = this.host.schema;
        const types = [...new Set(facts.map(f => f.type))];
        const candidates: Candidate[] = [];
        const adds = new Map<number, RemoveBatch>();
        const removes = new Map<number, RemoveBatch>();
        const affected = new Set<number>();

        await this.step("generation", ids);
        // The shapes with an instance initializing or ready that pin a saved
        // type, and their instances' generations, taken before any inverse
        // query. See `initialize` for why a save that commits after a
        // backfill snapshot finds its instance here.
        let t = performance.now();
        const noted: LiveShapes = new Map();
        for (const [text, instances] of this.live) {
            if (instances.size > 0) {
                noted.set(text, instances);
            }
        }
        const shapes = [...noted.keys()]
            .map(text => this.shapeOfText(text))
            .filter(shape => shape.refusal === null && shape.factTypes.some(type => types.includes(type)));
        w.shapesMs += performance.now() - t;
        if (shapes.length === 0) {
            w.savesSkipped++;
            return;
        }
        await this.step("query", ids);

        await held.with(async connection => {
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
        });

        for (const candidate of candidates) {
            // Only the instances live when the generations were taken, in
            // the generation taken. One that is not there was initialized
            // after, and its backfill sees the fact.
            const target = noted.get(candidate.shape.text)?.get(candidate.key);
            if (!target) {
                continue;
            }
            if (!affected.has(target.id)) {
                // One landing write per save and instance, as one append
                // or removal serves it.
                this.demand.recordWrites(candidate.key);
            }
            affected.add(target.id);
            const tuple = candidate.tupleOf(target.labels, candidate.fact.id);
            w.inverses[candidate.shape.shapeKey].matched++;
            const into = candidate.operation === "add" ? adds : removes;
            const batch = into.get(target.id) ?? { generation: target.generation, tuples: new Map<string, LogTuple>() };
            batch.tuples.set(tuple.hashes.join(","), tuple);
            into.set(target.id, batch);
        }
        if (affected.size > 0) {
            w.savesWithLogged++;
        }

        if (removes.size > 0) {
            await this.step("remove", ids);
            t = performance.now();
            await this.remove(removes, held);
            w.removeMs += performance.now() - t;
            w.removeStatements++;
        }
        if (adds.size > 0) {
            await this.step("append", ids);
            await this.append([...adds.entries()].map(([instanceId, batch]) => ({
                instanceId,
                generation: batch.generation,
                tuples: [...batch.tuples.values()]
            })), held);
        }
    }

    /**
     * Send one of the write path's repeated statements: named, so that a
     * connection plans it once, unless the store sends feed statements
     * unnamed. The name is derived from the text, as the read path's are,
     * so there is one per inverse of each logged shape.
     */
    private statement(connection: PoolClient, text: string, values: any[]) {
        return this.host.feedStatements === "unnamed"
            ? connection.query(text, values)
            : connection.query({ name: logStatementName(text), text, values });
    }

    /**
     * Mark tuples removed. A tuple not yet appended gets a tombstone row with
     * no position, which the append that meets it later positions and leaves
     * removed. The instance rows are locked first, in `instance_id` order, as
     * every writer of a log locks them; the removal then waits for an append
     * or an eviction of the same instance rather than racing it on a tuple.
     *
     * One call, `jinaga_feed_log_remove` (`setup.sql`), which is its own
     * transaction, as `append` is, so the locks are held only while
     * PostgreSQL works.
     */
    private async remove(removes: Map<number, RemoveBatch>, connections: Connections): Promise<void> {
        const ids = [...removes.keys()].sort((a, b) => a - b);
        const tuples = ids.flatMap(instanceId => [...removes.get(instanceId)!.tuples.values()].map(t => ({
            instance_id: instanceId,
            hashes: t.hashes,
            fact_bookmark: t.factBookmark
        })));
        const { rows } = await connections.with(connection => this.statement(connection,
            `SELECT public.jinaga_feed_log_remove($1::text, $2::integer[], $3::integer[], $4::jsonb) AS removed`,
            [this.host.schema, ids, ids.map(id => removes.get(id)!.generation), JSON.stringify(tuples)]));
        this.counters.removedTuples += Number(rows[0].removed);
    }

    /**
     * Append tuples to several instances' logs, in one transaction
     * (jinaga-spec's `FeedLog.lean`):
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
     * skipped. The caller leaves the facts pending, and their work reruns.
     *
     * The transaction is one call, `jinaga_feed_log_append` (`setup.sql`),
     * sent outside a transaction block on the connection given, so it
     * commits as it completes. The locks are held only while PostgreSQL
     * works, never while the backend waits for this process: an append that
     * sent its lock, its insert and its COMMIT as statements of their own
     * held the locks idle for every turn of this process's event loop, and
     * every other writer of those logs waited that long. The function takes
     * the locks in a query of its own; the insert is a second query, whose
     * snapshot is taken after the locks are granted, so it sees the rows and
     * the watermark of every append that held a lock before. The inserted
     * count is checked inside the call, which raises, and so rolls back,
     * when it falls short.
     *
     * The function's queries are static SQL, which PostgreSQL prepares once
     * per connection and keeps, as the named statements it replaced were:
     * planning them on every call cost an append 0.77 ms of a 0.83 ms call.
     * They run with sequential scans, hash joins and merge joins off. A
     * connection keeps the generic plan it first makes, and one made while
     * the log tables are nearly empty scans them whole: measured, an
     * append's insert took 2–6 ms instead of 0.15 once a hot log had grown,
     * until autovacuum's ANALYZE replaced the plan. With those settings the
     * plan probes the unique indexes whatever the tables' size.
     *
     * `ux_feed_log_tuple_position`, unique on `(instance_id, position)`,
     * makes any route to a duplicate position other than this one an error,
     * and so an eviction, rather than a skipped tuple.
     */
    private async append(batches: AppendBatch[], connections: Connections): Promise<void> {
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
            // Fresh tuples take the next positions in the order given
            // (fact-id order for a backfill).
            const tuples = nonEmpty.flatMap(b => b.tuples.map((tuple, ordinal) => ({
                instance_id: b.instanceId,
                ordinal,
                hashes: tuple.hashes,
                fact_bookmark: tuple.factBookmark
            })));
            const { rows } = await connections.with(connection => this.statement(connection,
                `SELECT public.jinaga_feed_log_append($1::text, $2::integer[], $3::integer[], $4::jsonb) AS fresh`,
                [this.host.schema, nonEmpty.map(b => b.instanceId), nonEmpty.map(b => b.generation), JSON.stringify(tuples)]));
            w.appendStatements++;
            this.counters.appendedTuples += Number(rows[0].fresh);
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
            instance = { key, shape, start, mode: "auto", status: "none", work: null, probing: false };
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

    /** The live instance of the key, as this process knows it. */
    private liveInstance(instance: InstanceState): LiveInstance | undefined {
        return this.live.get(instance.shape.text)?.get(instance.key);
    }

    /** Record an instance's generation and state, replacing its shape's map. */
    private setLive(instance: LiveInstance): void {
        const previous = this.liveById.get(instance.id);
        if (previous && previous.specification !== instance.specification) {
            this.dropLive([instance.id]);
        }
        const map = new Map(this.live.get(instance.specification) ?? []);
        map.set(instance.key, instance);
        this.live.set(instance.specification, map);
        this.liveById.set(instance.id, instance);
    }

    /** Forget instances whose eviction has committed. */
    private dropLive(ids: number[]): void {
        for (const id of ids) {
            const instance = this.liveById.get(id);
            if (!instance) {
                continue;
            }
            this.liveById.delete(id);
            const map = new Map(this.live.get(instance.specification) ?? []);
            map.delete(instance.key);
            if (map.size > 0) {
                this.live.set(instance.specification, map);
            }
            else {
                this.live.delete(instance.specification);
            }
        }
    }

    /** Sweep at most once per `sweepMs`, from the read path, so that no timer is needed. */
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

    /** Work that `idle` waits for and that belongs to no instance. */
    private trackBackground<T>(work: Promise<T>): Promise<T> {
        const tracked = work.finally(() => {
            this.background.delete(tracked);
        });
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

/** One connection already checked out, offered as the factory's `with`. */
function heldConnection(connection: PoolClient): Connections {
    return {
        with: callback => callback(connection)
    };
}

/** The SQLSTATE PostgreSQL raises for a statement the role has no privilege for. */
const insufficientPrivilege = "42501";

/**
 * Clear the mark (`feed_log_mark.high`), in the transaction of a purge by a
 * store that keeps no feed log.
 *
 * Such a store has no live set to evict, and a log does not follow a purge,
 * so the logs an earlier store left can still hold tuples of the facts it
 * deletes. Recovery reruns only the facts above the mark, and a deletion is
 * not one of them. A feed given a purge root, or one of its descendants,
 * carries no condition on the purge's trigger, so every one of its tuples is
 * a fact the purge deletes. With no mark the next store that keeps logs
 * evicts every log and sets the mark to the largest fact id
 * (`PostgresFeedLog.recover`, jinaga-spec's `evict-at-startup`), so no log
 * outlives the purge. Clearing the column, not deleting the row, keeps the
 * epoch that fences saves increasing.
 *
 * With no mark table there are no logs, so there is nothing to clear. A
 * table the role may not update fails the purge, which rolls back: purging
 * without clearing would leave the logs serving purged tuples. A store's
 * `ready` refuses that database for the same reason (`schemaErrors`).
 */
export async function clearFeedLogMark(connection: PoolClient, schema: string): Promise<void> {
    const qualified = `${schema}.feed_log_mark`;
    const { rows: [{ present }] } = await connection.query(
        `SELECT to_regclass($1) IS NOT NULL AS present`, [qualified]);
    if (!present) {
        return;
    }
    try {
        await connection.query(`UPDATE ${qualified} SET high = NULL`);
    }
    catch (error: any) {
        if (error?.code === insufficientPrivilege) {
            throw new Error(`The purge was rolled back: it must clear the feed log mark in ${qualified}, ` +
                `so that no feed log keeps a purged fact, and the role may not UPDATE that table. Run grant.sql for the server's role.`);
        }
        throw error;
    }
}
