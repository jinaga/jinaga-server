import {
    computeTupleSubsetHash,
    FactManager,
    FactReference,
    FeedObject,
    FeedResponse,
    invertSpecification,
    ProjectedResult,
    Specification,
    SpecificationListener,
    Trace
} from "jinaga";
import { FeedResult } from "../authorization/authorization-keystore";
import { Stream } from "../http/stream";
import { FeedKeys, feedKeys } from "./feed-identity";
import { FeedAccounting } from "./feed-usage";

/**
 * A function that queries the feed for the next page of tuples, starting
 * from the supplied bookmark. Returns a {@link FeedResult} so the session
 * can keep the stream alive when distribution is denied at query time.
 */
export type FeedQuery = (bookmark: string) => Promise<FeedResult>;

export interface FeedStreamSessionConfig {
    /** Maximum number of pages to stream before giving up (infinite-loop guard). */
    maxInitialPages: number;
    /** Maximum number of references the waitlist may hold before the stream is dropped. */
    waitlistCap: number;
    /** Insert a small delay every N pages to avoid overwhelming the database. */
    pageDelayEvery: number;
    /** Length of the delay inserted by {@link pageDelayEvery}, in milliseconds. */
    pageDelayMs: number;
    /**
     * How long a streaming response may stay open before the server ends it,
     * in milliseconds. It is the bound that holds however the deployment's
     * ingress behaves: behind one that does not pass the client's disconnect
     * upstream, this timer is the only thing that notices the reader has gone
     * (issue #85). An operator behind such an ingress sets it shorter than the
     * default.
     */
    streamTimeoutMs: number;
    /**
     * How often a streaming response writes a blank line to a reader that the
     * feed itself has nothing to tell, in milliseconds. A write is the only
     * thing that discovers a socket whose far end has gone, and an idle feed
     * supplies none, so the heartbeat supplies them instead (issue #85). Zero
     * writes no heartbeat at all, leaving {@link streamTimeoutMs} as the only
     * bound.
     */
    heartbeatIntervalMs: number;
}

export const defaultFeedStreamSessionConfig: FeedStreamSessionConfig = {
    maxInitialPages: 1000,
    waitlistCap: 50000,
    pageDelayEvery: 10,
    pageDelayMs: 10,
    // Five minutes, the value the stream handler held as a literal before this
    // was configurable, so a deployment that sets neither behaves as it did.
    streamTimeoutMs: 5 * 60 * 1000,
    heartbeatIntervalMs: 30 * 1000
};

interface FeedStreamSessionTelemetry {
    initialPages: number;
    referencesStreamed: number;
    cycles: number;
    syncFrames: number;
    waitlistRestarts: number;
    waitlistHighWater: number;
}

function referenceKey(reference: FactReference): string {
    return `${reference.type}:${reference.hash}`;
}

function dedupeReferences(references: FactReference[]): FactReference[] {
    const seen = new Set<string>();
    const result: FactReference[] = [];
    for (const reference of references) {
        const key = referenceKey(reference);
        if (!seen.has(key)) {
            seen.add(key);
            result.push(reference);
        }
    }
    return result;
}

/**
 * Per-connection proxy for a streaming feed subscription.
 *
 * The session funnels every fetch and stream operation through a single
 * "query cycle" driven by the current bookmark. Inverse observers never
 * fetch or stream directly; they only enqueue fact references onto a
 * waitlist and wake the cycle. This serialization removes the race between
 * listener callbacks and bookmark mutation, guarantees tuple completeness,
 * and ensures no update is lost when facts arrive between pages.
 *
 * See docs/design/feeds-persistent-proxy-plan.md for the full design.
 */
export class FeedStreamSession {
    private bookmark: string;
    private readonly config: FeedStreamSessionConfig;
    private readonly keys: FeedKeys | null;

    // Waitlist of fact references surfaced by inverse observers, keyed by
    // "{type}:{hash}" so duplicates collapse. A reference stays on the
    // waitlist until the tuple that contains it is streamed, preserving
    // tuple completeness.
    private readonly waitlist = new Map<string, FactReference>();

    // Single-cycle execution guard. Only one runCycle() executes at a time;
    // wake-ups that arrive while a cycle runs set needsCycle so the loop
    // re-evaluates before returning.
    private activeCycle = false;
    private needsCycle = false;
    private shuttingDown = false;

    // Whether the last page this session asked for was served. A session that
    // was not served is the only one a save of a user-specification fact type
    // has anything to tell, so this is what the wake listeners below read
    // (issue #333).
    //
    // It starts false, before any query has run, and that is not a guess about
    // the first one: a save that lands while the first query is in flight is
    // invisible to that query, and gating it on a refusal this session has not
    // recorded yet would drop the only wake-up it was going to get.
    private lastQueryServed = false;

    private listeners: SpecificationListener[] = [];
    private readonly telemetry: FeedStreamSessionTelemetry = {
        initialPages: 0,
        referencesStreamed: 0,
        cycles: 0,
        syncFrames: 0,
        waitlistRestarts: 0,
        waitlistHighWater: 0
    };

    constructor(
        private readonly query: FeedQuery,
        private readonly factManager: FactManager,
        private readonly feedDefinition: FeedObject,
        private readonly startReferences: FactReference[],
        private readonly givenHash: string,
        private readonly stream: Stream<FeedResponse>,
        initialBookmark: string,
        private readonly connectionId: string = Math.random().toString(36).substring(2, 10),
        config: Partial<FeedStreamSessionConfig> = {},
        // Accounting for what this feed instance costs. A session reports
        // the streaming reads its cycle runs, the time it is open, and the
        // inverse matches its listeners are handed.
        private readonly feedUsage: FeedAccounting | null = null,
        // The fact types a distribution rule's user specification reads. A
        // save of one of them can change which rules name this reader, so it
        // is what wakes this session when its last page was refused. Empty
        // where no rule has a user specification, and so nothing can change a
        // refusal.
        private readonly wakeFactTypes: string[] = []
    ) {
        this.bookmark = initialBookmark;
        this.config = { ...defaultFeedStreamSessionConfig, ...config };
        // The keys are derived from the feed this session serves, so a
        // session accounts against the same instance the polling handler
        // does. Derived only when there is somewhere to report them.
        this.keys = feedUsage ? feedKeys(feedDefinition) : null;
    }

    /** Current number of references on the waitlist (observability/testing). */
    get waitlistSize(): number {
        return this.waitlist.size;
    }

    /**
     * Register inverse and anchor observers, then kick off the initial
     * paginated backfill. Resolves once the observers are registered; the
     * cycle continues to run asynchronously, feeding the stream.
     */
    start(): void {
        if (this.feedUsage && this.keys) {
            this.feedUsage.openStreamingSession(this.keys);
        }
        this.registerInverseListeners();
        this.registerAnchorListeners();
        this.registerDenialWakeListeners();
        // Kick off the initial backfill. Errors are isolated so a failed
        // cycle never rejects the caller's setup path.
        this.wake();
    }

    /**
     * Tear down all observers and prevent any further cycles. Idempotent.
     */
    dispose(): void {
        if (this.shuttingDown) {
            return;
        }
        this.shuttingDown = true;
        if (this.feedUsage && this.keys) {
            this.feedUsage.closeStreamingSession(this.keys);
        }
        for (const listener of this.listeners) {
            try {
                this.factManager.removeSpecificationListener(listener);
            } catch (error) {
                Trace.error(error);
            }
        }
        this.listeners = [];
        // Use a stable metric name so a metrics backend does not see
        // unbounded cardinality from per-connection IDs. The connection ID
        // is logged separately for correlation.
        Trace.info(`Feed stream session ${this.connectionId} closed`);
        Trace.metric("Feed stream session closed", {
            initialPages: this.telemetry.initialPages,
            referencesStreamed: this.telemetry.referencesStreamed,
            cycles: this.telemetry.cycles,
            syncFrames: this.telemetry.syncFrames,
            waitlistRestarts: this.telemetry.waitlistRestarts,
            waitlistHighWater: this.telemetry.waitlistHighWater
        });
    }

    /**
     * Add fact references to the waitlist and wake the cycle. Called by the
     * inverse observers; never fetches or streams directly.
     */
    onInverseMatch(references: FactReference[]): void {
        if (this.shuttingDown) {
            return;
        }
        for (const reference of references) {
            this.waitlist.set(referenceKey(reference), reference);
        }
        if (this.waitlist.size > this.telemetry.waitlistHighWater) {
            this.telemetry.waitlistHighWater = this.waitlist.size;
        }
        if (this.waitlist.size > this.config.waitlistCap) {
            Trace.warn(`Feed stream session ${this.connectionId} waitlist exceeded cap ` +
                `(${this.waitlist.size} > ${this.config.waitlistCap}); closing stream.`);
            this.dispose();
            this.stream.close();
            return;
        }
        this.wake();
    }

    /**
     * Start a cycle if one is not already running. If a cycle is active,
     * mark that another pass is needed once it completes.
     */
    private wake(): void {
        if (this.shuttingDown) {
            return;
        }
        if (this.activeCycle) {
            this.needsCycle = true;
            return;
        }
        // Run the cycle without awaiting; isolate failures.
        void this.runCycle().catch(error => Trace.error(error));
    }

    /**
     * The single serialized query cycle. Pages through the feed until both
     * the query returns no tuples and the waitlist is empty, then emits a
     * SYNC frame. Guarded by activeCycle so no two cycles run concurrently.
     */
    private async runCycle(): Promise<void> {
        if (this.activeCycle) {
            this.needsCycle = true;
            return;
        }
        this.activeCycle = true;
        this.telemetry.cycles++;
        try {
            let pagesThisCycle = 0;
            let keepGoing = true;
            while (keepGoing && !this.shuttingDown) {
                this.needsCycle = false;

                const result = await this.query(this.bookmark);
                if (this.shuttingDown) {
                    break;
                }
                if (result.type === "denied") {
                    // Distribution denied at query time. Keep the stream
                    // alive (a save may later bring this reader within a
                    // rule and wake a new cycle) but stop the loop without
                    // emitting SYNC, since we are not actually caught up.
                    this.lastQueryServed = false;
                    Trace.info(`Feed stream session ${this.connectionId} query denied: ${result.reason}`);
                    break;
                }
                this.lastQueryServed = true;

                const feed = result.feed;
                if (feed.tuples.length > 0) {
                    const references = dedupeReferences(feed.tuples.flatMap(t => t.facts));
                    this.streamPage(references, feed.bookmark);
                    this.removeFromWaitlist(references);
                    pagesThisCycle++;
                    this.telemetry.initialPages++;

                    if (feed.bookmark === this.bookmark) {
                        // The store returned results but the bookmark did not
                        // advance, meaning it cannot paginate further (e.g.
                        // MemoryStore returns the full result set on every
                        // call). Everything available has been delivered, so
                        // treat this as caught-up: drop any waitlist entries
                        // that the full page did not satisfy and emit SYNC.
                        // Re-querying with the same bookmark would loop
                        // forever re-delivering identical tuples.
                        this.waitlist.clear();
                        this.streamSync();
                        keepGoing = false;
                    }
                    else {
                        this.bookmark = feed.bookmark;
                        if (pagesThisCycle >= this.config.maxInitialPages) {
                            Trace.warn(`Feed stream session ${this.connectionId} hit max page limit ` +
                                `(${this.config.maxInitialPages}); ending cycle.`);
                            break;
                        }
                        if (this.config.pageDelayEvery > 0 &&
                            pagesThisCycle % this.config.pageDelayEvery === 0) {
                            await this.delay(this.config.pageDelayMs);
                        }
                        // Continue paging.
                    }
                }
                else {
                    // No tuples this query. The store may still have moved the
                    // bookmark forward: a page with nothing on it answers at
                    // the store's high-water mark, which bounds the next read
                    // of a feed that matches nothing. Adopt it before the SYNC
                    // frame, so the frame carries it and the next cycle queries
                    // from it.
                    this.bookmark = feed.bookmark;
                    if (this.waitlist.size === 0) {
                        this.streamSync();
                        keepGoing = false;
                    }
                    else if (this.needsCycle) {
                        // A wake arrived during this query; re-run so the
                        // just-arrived facts get a chance to produce tuples.
                        this.telemetry.waitlistRestarts++;
                    }
                    else {
                        // The waitlist holds references whose tuples are not
                        // completable at the current bookmark (e.g. a missing
                        // predecessor). They cannot produce a tuple now, so
                        // drop them to avoid spinning and emit SYNC. A later
                        // trigger will re-add them once they are completable.
                        this.waitlist.clear();
                        this.streamSync();
                        keepGoing = false;
                    }
                }
            }
        } finally {
            this.activeCycle = false;
            // A wake that arrived as the loop exited must start a fresh
            // cycle, since this one already cleared activeCycle.
            if (this.needsCycle && !this.shuttingDown) {
                this.needsCycle = false;
                this.wake();
            }
        }
    }

    private streamPage(references: FactReference[], bookmark: string): void {
        const response: FeedResponse = { references, bookmark };
        this.telemetry.referencesStreamed += references.length;
        this.stream.feed(response);
    }

    private streamSync(): void {
        const response: FeedResponse = { references: [], bookmark: this.bookmark };
        this.telemetry.syncFrames++;
        this.stream.feed(response);
    }

    private removeFromWaitlist(references: FactReference[]): void {
        for (const reference of references) {
            this.waitlist.delete(referenceKey(reference));
        }
    }

    private delay(ms: number): Promise<void> {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    private registerInverseListeners(): void {
        const inverses = invertSpecification(this.feedDefinition.feed);
        for (const inverse of inverses) {
            const listener = this.factManager.addSpecificationListener(
                inverse.inverseSpecification,
                async (results: ProjectedResult[]) => {
                    if (this.shuttingDown) {
                        return;
                    }
                    // The shape is what an inverse belongs to, so the rows it
                    // produced are accounted for before the given subset
                    // narrows them to this one instance.
                    if (this.feedUsage && this.keys) {
                        this.feedUsage.recordInverseMatches(this.keys.shapeKey, results.length);
                    }
                    // Only enqueue results whose given subset matches this
                    // subscription's given.
                    const matching = results.filter(pr =>
                        this.givenHash === computeTupleSubsetHash(pr.tuple, inverse.givenSubset));
                    if (matching.length === 0) {
                        return;
                    }
                    const references = dedupeReferences(
                        matching.flatMap(pr => Object.values(pr.tuple)));
                    this.onInverseMatch(references);
                });
            this.listeners.push(listener);
        }
    }

    /**
     * Wake a refused session when a fact arrives that can change which rules
     * name its reader.
     *
     * A session whose page was denied hears nothing from the listeners above:
     * the feed's own inverses fire for a descendant of its given, and the
     * anchor listeners fire for the given itself. Neither fires when the fact
     * that admits the reader — a membership, a role, a restore — is saved,
     * because that fact is in no feed of the subscription.
     *
     * So listen where every save lands, for the fact types a rule's user
     * specification reads, and let a session that was not served query again.
     * A save that reaches a session whose last page was served tells it
     * nothing, because the feed's own inverses already carry what it reads.
     * One that reaches a session which was not served loses nothing by
     * querying: the query it then runs is the checked one, so waking more
     * often than strictly needed costs a query and leaks nothing.
     *
     * `wake` is what decides when the cycle runs, so a save that arrives while
     * a query is in flight goes to it rather than being dropped here: it marks
     * `needsCycle`, and the cycle that then returns refused starts a fresh one
     * from its own `finally`. Deciding here that an in-flight query will serve
     * the page would be a second answer to a question only that query answers.
     *
     * The types over-approximate `Policy.wakesFeed`, which reads canonical-
     * form correspondences that jinaga.js does not export yet. Replacing this
     * with the proven rule is a later issue.
     */
    private registerDenialWakeListeners(): void {
        for (const type of this.wakeFactTypes) {
            const wakeSpec: Specification = {
                given: [{ label: { name: "x", type }, conditions: [] }],
                matches: [],
                projection: { type: "fact", label: "x" }
            };
            const listener = this.factManager.addSpecificationListener(wakeSpec, async () => {
                if (this.shuttingDown || this.lastQueryServed) {
                    return;
                }
                this.wake();
            });
            this.listeners.push(listener);
        }
    }

    private registerAnchorListeners(): void {
        // Anchor listeners (jinaga.js#129): the inverse-listener path only
        // fires when a descendant of the given arrives. If the given fact
        // itself isn't yet in the store when the client subscribes, no
        // inverse can deliver results until the given is recorded. Register
        // a listener per unique anchor that wakes the cycle the moment a
        // saved fact matches the anchor's (type, hash). The anchor itself is
        // not added to the waitlist; the query will surface its descendants.
        const uniqueAnchors = this.startReferences.filter((s, i, arr) =>
            arr.findIndex(other => other.type === s.type && other.hash === s.hash) === i);
        for (const anchor of uniqueAnchors) {
            const anchorSpec: Specification = {
                given: [{ label: { name: "x", type: anchor.type }, conditions: [] }],
                matches: [],
                projection: { type: "fact", label: "x" }
            };
            const listener = this.factManager.addSpecificationListener(anchorSpec, async (results: ProjectedResult[]) => {
                if (this.shuttingDown) {
                    return;
                }
                const matched = results.some(pr => {
                    const ref = pr.tuple && (pr.tuple as any).x;
                    return ref && ref.type === anchor.type && ref.hash === anchor.hash;
                });
                if (matched) {
                    this.wake();
                }
            });
            this.listeners.push(listener);
        }
    }
}
