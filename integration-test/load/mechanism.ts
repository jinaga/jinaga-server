// ============================================================================
// ADAPTER: the only file that knows how the feed-log API is spelled.
//
// The feed log (jinaga-spec#158 design, jinaga-server#208 series) is being
// added to src/ concurrently. This adapter targets the control surface that
// work declares in src/postgres/feed-log.ts (`FeedLogController`) and
// src/feeds/feed-log/config.ts (`FeedLogConfig`). Two points were not wired
// when this was written and are guessed; they are marked `LOG-API`:
//
//   1. How the config reaches the store: the fourth constructor argument,
//      `new PostgresStore(pool, schema, feedStatements, thresholds)`, where
//      thresholds = feedLogThresholds(FeedLogConfig) exactly as
//      JinagaServer.create derives them.
//   2. Where the controller hangs off the store: the `feedLogController`
//      getter (a method or a `feedLog` property are also accepted).
//
// If the controller cannot be found, a log mechanism REFUSES to run (exit 3
// from run.ts), so a result row is never labelled "log" while the fallback ran.
// ============================================================================
import { FactReference, ReferencesByName, Specification } from "jinaga";
import { performance } from "perf_hooks";
import { Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { instanceKey } from "../../src/feeds/feed-identity";
import { feedLogThresholds } from "../../src/feeds/feed-log/config";
import { SCHEMA } from "./common";

/**
 * fallback   – today's PostgresStore.feed, feedLog disabled.
 * log        – feedLog enabled, default mode "auto": an instance gets a log
 *              once its reads within windowMs reach initReads.
 * log-forced – feedLog enabled, default mode "log", and every instance the
 *              harness reads is pinned to "log" before warm-up (timed), so
 *              every instance is served from a log (the rate sweep).
 */
export type MechanismName = "fallback" | "log" | "log-forced";
export type Mode = "auto" | "log" | "fallback";

export interface LogStats {
    initializations: number;
    failedInitializations: number;
    evictions: number;
    readyInstances: number;
    logReads: number;
    fallbackReads: number;
    appendedTuples: number;
    removedTuples: number;
    /** Init time measured by the adapter around force(…, "log"), plus any the API reports. */
    initMsTotal: number;
    initMsMax: number;
    backfilledTuples: number;
    /** afterSave: calls, wall ms, pooled connections checked out and wall ms waiting for them. */
    afterSaves: number;
    afterSaveMs: number;
    afterSaveAcquisitions: number;
    afterSavePoolWaitMs: number;
}

export interface Mechanism {
    name: MechanismName;
    store: PostgresStore;
    /** Pin one feed instance to a mode (no-op for fallback). Resolves when it is in effect. */
    force(feed: Specification, start: FactReference[], mode: Mode): Promise<void>;
    /** Cumulative log statistics, or null when the mechanism keeps none. */
    stats(): LogStats | null;
    /** LIKE patterns of the tables the log keeps, for relation sizes. */
    logTablePatterns: string[];
}

export class MechanismUnavailable extends Error { }

export interface MechanismOptions {
    initReads?: number;   // reads of an instance within windowMs that earn it a log
    windowMs?: number;    // sliding window
    evictReads?: number;  // reads within the window below which a log is evicted
}

export function namedStart(feed: Specification, start: FactReference[]): ReferencesByName {
    return feed.given.reduce((m, g, i) => ({ ...m, [g.label.name]: start[i] }), {} as ReferencesByName);
}

export function keyOf(feed: Specification, start: FactReference[]): string {
    return instanceKey(feed, namedStart(feed, start));
}

export function createMechanism(pool: Pool, name: MechanismName, options: MechanismOptions = {}): Mechanism {
    const logTablePatterns = ["feed\\_%"];
    if (name === "fallback") {
        return {
            name,
            store: new PostgresStore(pool, SCHEMA),
            force: async () => { },
            stats: () => null,
            logTablePatterns,
        };
    }

    const thresholds = Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined));
    // LOG-API (1): the FeedLogConfig as the constructor's fourth argument.
    const StoreCtor = PostgresStore as any;
    const store: PostgresStore = new StoreCtor(pool, SCHEMA, undefined, feedLogThresholds({ enabled: true, ...thresholds }));

    // LOG-API (2): where the FeedLogController lives.
    const s = store as any;
    const candidate = s.feedLogController ?? s.feedLog;
    const api: any = typeof candidate === "function" ? candidate.call(s) : candidate;
    const has = (m: string) => typeof api?.[m] === "function";
    if (!has("force") || !has("stats") || !has("setDefaultMode")) {
        throw new MechanismUnavailable(
            `mechanism "${name}" needs the feed-log controller (force, stats, setDefaultMode) on PostgresStore; ` +
            `it is not reachable yet. Edit the LOG-API lines in integration-test/load/mechanism.ts once it is.`);
    }
    if (Object.keys(thresholds).length > 0) api.setThresholds(thresholds);
    api.setDefaultMode(name === "log-forced" ? "log" : "auto");

    let forcedInitMsTotal = 0;
    let forcedInitMsMax = 0;
    return {
        name,
        store,
        force: async (feed, start, mode) => {
            const t0 = performance.now();
            const ok = await api.force(feed, start, mode);
            const dt = performance.now() - t0;
            if (mode === "log") {
                forcedInitMsTotal += dt;
                forcedInitMsMax = Math.max(forcedInitMsMax, dt);
                if (ok === false) console.error(`[mechanism] instance refused a log: ${keyOf(feed, start).slice(0, 40)}`);
            }
        },
        stats: () => {
            const st = api.stats();
            return {
                initializations: st.initializations ?? 0,
                failedInitializations: st.failedInitializations ?? 0,
                evictions: st.evictions ?? 0,
                readyInstances: st.readyInstances ?? 0,
                logReads: st.logReads ?? 0,
                fallbackReads: st.fallbackReads ?? 0,
                appendedTuples: st.appendedTuples ?? 0,
                removedTuples: st.removedTuples ?? 0,
                // The controller times every successful init (forced or demand),
                // from start to ready; the adapter's timing of force() is the
                // fallback when an older controller does not report it.
                initMsTotal: st.initMsTotal ?? forcedInitMsTotal,
                initMsMax: st.initMsMax ?? forcedInitMsMax,
                backfilledTuples: st.backfilledTuples ?? 0,
                afterSaves: st.write?.saves ?? 0,
                afterSaveMs: st.write?.totalMs ?? 0,
                afterSaveAcquisitions: st.write?.acquisitions ?? 0,
                afterSavePoolWaitMs: st.write?.poolWaitMs ?? 0,
            };
        },
        logTablePatterns,
    };
}
