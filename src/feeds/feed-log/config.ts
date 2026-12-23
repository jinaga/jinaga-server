import { defaultTrigger, FeedLogTrigger, validateTrigger } from "./demand";

/**
 * `JinagaServerConfig.feedLog`. Off unless `enabled` is true, and with it off
 * the store runs exactly the statements it ran before the log existed.
 *
 * The rest are the cost-based trigger's constants (`demand.ts`), each
 * defaulting to the value measured in `integration-test/load/RESULTS.md`.
 * Costs are milliseconds of database connection time.
 */
export interface FeedLogConfig {
    enabled: boolean;
    /** Time constant of the decay, and the time a log must repay its init in. Default 21 600 000 (six hours). */
    horizonMs?: number;
    /** What an init costs besides its tuples and its walk, and the least it can cost. Default 4. */
    initCostMs?: number;
    /** What an init costs per tuple it backfills. Default 0.021. */
    initTupleMs?: number;
    /** What an init's walk of the feed costs, as a multiple of what the init probe's count of it took. Default 1.1. */
    initScanRatio?: number;
    /** The longest the init probe's count may run. Default 5 000. */
    probeTimeoutMs?: number;
    /** Saved per read before the instance's reads have been observed. Default 0.5. */
    readSavingMs?: number;
    /** Cost of a log read before one has been observed. Default 0.8. */
    logReadMs?: number;
    /** Cost of one write landing in a logged instance. Default 1. */
    hitCostMs?: number;
    /** Cost per save of a type a logged shape pins. Default 0.3. */
    shapeCostMs?: number;
    /** Logs this process keeps at most, evicting the least recently read beyond it. Default 10 000. */
    maxLogs?: number;
    /** How often eviction is considered. Default 60 000. */
    sweepMs?: number;
}

/** The read-rate window this trigger replaced. */
const replaced = ["initReads", "windowMs", "evictReads"];

/** The trigger a configuration asks for, or null when the log is off. */
export function feedLogTrigger(config: FeedLogConfig | undefined): FeedLogTrigger | null {
    if (config === undefined || config.enabled !== true) {
        return null;
    }
    const old = replaced.filter(k => k in config);
    if (old.length > 0) {
        throw new RangeError(`feedLog.${old.join(", feedLog.")} configured the read-rate window, which the cost-based trigger replaced: set horizonMs and the cost constants instead.`);
    }
    if ("initReadRatio" in config) {
        throw new RangeError("feedLog.initReadRatio priced an init as a multiple of a fallback read, which the init probe replaced: set initTupleMs and initScanRatio instead.");
    }
    const trigger: FeedLogTrigger = { ...defaultTrigger };
    for (const k of Object.keys(defaultTrigger) as (keyof FeedLogTrigger)[]) {
        if (config[k] !== undefined) {
            trigger[k] = config[k]!;
        }
    }
    validateTrigger(trigger);
    return trigger;
}
