/**
 * This process's copy of each logged instance's published watermark, so that
 * a caught-up reader of a log, whose bookmark is at or past the watermark,
 * is answered with an empty page without a database connection.
 *
 * A worker that long-polls a queue reads it every few minutes and nearly
 * always finds nothing. On the fallback each of those reads checks out a
 * connection twice; on a log, once. With this cache, not at all.
 *
 * Safety. An entry is only ever a watermark read from a committed snapshot
 * of the instance row, and within a generation the watermark only grows. So
 * an entry is never above the true watermark. The cache answers only a
 * bookmark at or past its entry, with no tuples and the bookmark unchanged.
 * The reader's next read starts from the same position, so a stale entry can
 * delay a tuple but never skip one: whatever lies past the position is read
 * once the entry is gone.
 *
 * Liveness. An entry is dropped whenever the instance's watermark,
 * generation or state may have changed:
 *
 * - by an append or eviction in this process, after its commit and before
 *   the save that caused it returns, so before this process's observers
 *   wake any reader;
 * - by one in another process, when the notification its transaction sends
 *   on commit arrives on this process's listening connection.
 *
 * A removal changes neither: it marks a row at or below the watermark, or
 * leaves a tombstone with no position, so nothing appears past a position
 * the cache answers for. Marking a log ready needs no notification either:
 * it follows the eviction that notified and an initialization that reset
 * the watermark under a new generation, and no entry is taken from a log
 * that is not ready.
 *
 * A read that raced an invalidation does not refill the cache: each read
 * takes a token before its statement and offers what it read with that
 * token, and the offer is refused if the instance was invalidated after the
 * token was taken. Entries are kept only while the listening connection is
 * up; when it drops, every entry is dropped and none is accepted until it is
 * listening again, from a token taken after that. Postgres delivers to a
 * listening session every notification committed after its LISTEN, so while
 * it is up none is missed.
 *
 * A connection can also die without closing: a NAT or load balancer that
 * drops an idle connection leaves both ends open, and nothing more arrives.
 * So the listener sends a heartbeat query every `heartbeatMs`, and an
 * answer confirms that every notification committed before it was sent has
 * been delivered, since Postgres sends a pending notification before the
 * result of a later query on the same connection. The cache answers only
 * while its last confirmation was sent at most `maxSilenceMs` ago; a
 * heartbeat unanswered for that long drops the connection, which makes the
 * cache deaf until it listens again.
 *
 * A tuple committed at time t past a reader's position is therefore served
 * by the reader's first read after t (this process's write) or after t + δ,
 * δ the notification's delivery delay (another process's write), and δ is
 * at most about `maxSilenceMs`. Without the cache, the bound is t either way.
 */
export interface WatermarkToken {
    seq: number;
    epoch: number;
}

interface Entry {
    id: number;
    generation: number;
    watermark: number;
}

export interface WatermarkCacheTiming {
    /** How often the listener proves it is still connected. Default 1000. */
    heartbeatMs: number;
    /** How long the cache answers after the last proof. Default 5000. */
    maxSilenceMs: number;
}

export const defaultWatermarkCacheTiming: WatermarkCacheTiming = { heartbeatMs: 1000, maxSilenceMs: 5000 };

export function validateWatermarkCacheTiming(timing: WatermarkCacheTiming): void {
    if (!(timing.heartbeatMs > 0) || !(timing.maxSilenceMs > timing.heartbeatMs)) {
        throw new RangeError(`The watermark cache needs heartbeatMs > 0 and maxSilenceMs > heartbeatMs, not ${JSON.stringify(timing)}.`);
    }
}

export class WatermarkCache {
    private seq = 0;
    private confirmedAt = -Infinity;
    timing: WatermarkCacheTiming = { ...defaultWatermarkCacheTiming };
    private floor = 0;
    private epoch = 0;
    private live = false;
    private enabled = true;
    private readonly entries = new Map<string, Entry>();
    private readonly keysById = new Map<number, string>();
    private readonly invalidated = new Map<number, number>();

    constructor(private readonly now: () => number = Date.now) { }

    /** Taken before a read's statement; passed back with what it read. */
    begin(): WatermarkToken {
        return { seq: this.seq, epoch: this.epoch };
    }

    /** What a read of the instance found, from a snapshot taken after `token`. */
    offer(token: WatermarkToken, key: string, id: number, generation: number, watermark: number): void {
        if (!this.enabled || !this.live || token.epoch !== this.epoch || token.seq < this.floor) {
            return;
        }
        const invalidatedAt = this.invalidated.get(id);
        if (invalidatedAt !== undefined && invalidatedAt > token.seq) {
            return;
        }
        const prior = this.entries.get(key);
        if (prior && prior.id === id && prior.generation === generation && prior.watermark >= watermark) {
            return;
        }
        if (prior && prior.id !== id) {
            this.keysById.delete(prior.id);
        }
        this.entries.set(key, { id, generation, watermark });
        this.keysById.set(id, key);
    }

    /** Whether a read of the instance from this log position is known to be empty. */
    answersEmpty(key: string, generation: number, position: number): boolean {
        if (!this.enabled || !this.live || this.now() - this.confirmedAt > this.timing.maxSilenceMs) {
            return false;
        }
        const entry = this.entries.get(key);
        return entry !== undefined && entry.generation === generation && position >= entry.watermark;
    }

    /** The instances' watermark, generation or state may have changed. */
    invalidate(ids: Iterable<number>): void {
        this.seq++;
        for (const id of ids) {
            this.invalidated.set(id, this.seq);
            const key = this.keysById.get(id);
            if (key !== undefined) {
                this.entries.delete(key);
                this.keysById.delete(id);
            }
        }
    }

    /** Drop every entry, and refuse offers from reads begun before now. */
    clear(): void {
        this.epoch++;
        this.entries.clear();
        this.keysById.clear();
        this.invalidated.clear();
    }

    /** The listening connection is up: entries may be kept from reads begun after now. */
    listening(): void {
        this.clear();
        this.live = true;
        this.confirmedAt = this.now();
    }

    /**
     * A heartbeat sent at `sentAt` was answered: every notification
     * committed before then has been delivered.
     */
    confirm(sentAt: number): void {
        this.confirmedAt = Math.max(this.confirmedAt, sentAt);
    }

    /** The listening connection is down: no entry can be trusted. */
    deaf(): void {
        this.clear();
        this.live = false;
        this.confirmedAt = -Infinity;
    }

    setEnabled(enabled: boolean): void {
        this.enabled = enabled;
        if (!enabled) {
            this.clear();
        }
    }

    /**
     * Forget invalidations older than now. A read begun before now can no
     * longer offer, which only costs it a database read next time.
     */
    prune(): void {
        this.floor = this.seq;
        this.invalidated.clear();
    }

    stats(): { enabled: boolean; live: boolean; entries: number } {
        return { enabled: this.enabled, live: this.live, entries: this.entries.size };
    }
}
