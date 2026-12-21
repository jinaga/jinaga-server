import { defaultEvictReads, FeedLogThresholds, validateThresholds } from "./demand";

/**
 * `JinagaServerConfig.feedLog`. Off unless `enabled` is true, and with it off
 * the store runs exactly the statements it ran before the log existed.
 */
export interface FeedLogConfig {
    enabled: boolean;
    /** Reads of one feed instance within `windowMs` that earn it a log. Default 100. */
    initReads?: number;
    /** The sliding window, in milliseconds. Default 10 000. */
    windowMs?: number;
    /** Reads within the window below which a logged instance is evicted. Default `floor(initReads / 2)`. */
    evictReads?: number;
}

export const defaultInitReads = 100;
export const defaultWindowMs = 10_000;

/** The thresholds a configuration asks for, or null when the log is off. */
export function feedLogThresholds(config: FeedLogConfig | undefined): FeedLogThresholds | null {
    if (config === undefined || config.enabled !== true) {
        return null;
    }
    const initReads = config.initReads ?? defaultInitReads;
    const thresholds: FeedLogThresholds = {
        initReads,
        windowMs: config.windowMs ?? defaultWindowMs,
        evictReads: config.evictReads ?? defaultEvictReads(initReads)
    };
    validateThresholds(thresholds);
    return thresholds;
}
