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
 * Liveness. The server assumes one process per database (the replicator's
 * image wraps the Postgres image), so every change to a log's watermark,
 * generation or state is committed by this process. An entry is dropped by
 * each append or eviction after its commit and before the save that caused
 * it returns, so before this process's observers wake any reader. A tuple
 * committed past a reader's position is therefore served by the reader's
 * first read after the commit, as it is without the cache.
 *
 * A removal changes neither: it marks a row at or below the watermark, or
 * leaves a tombstone with no position, so nothing appears past a position
 * the cache answers for. Marking a log ready invalidates too, though no
 * entry is taken from a log that is not ready.
 *
 * A read that raced an invalidation does not refill the cache. Reads and
 * commits run concurrently on different pooled connections, so a read whose
 * snapshot was taken before an append committed can finish after the
 * append's invalidation and offer the old watermark. Each read therefore
 * takes a token before its statement and offers what it read with that
 * token, and the offer is refused if the instance was invalidated after the
 * token was taken.
 */
export type WatermarkToken = number;

interface Entry {
    id: number;
    generation: number;
    watermark: number;
}

export class WatermarkCache {
    private seq = 0;
    private floor = 0;
    private enabled = true;
    private readonly entries = new Map<string, Entry>();
    private readonly keysById = new Map<number, string>();
    private readonly invalidated = new Map<number, number>();

    /** Taken before a read's statement; passed back with what it read. */
    begin(): WatermarkToken {
        return this.seq;
    }

    /** What a read of the instance found, from a snapshot taken after `token`. */
    offer(token: WatermarkToken, key: string, id: number, generation: number, watermark: number): void {
        if (!this.enabled || token < this.floor) {
            return;
        }
        const invalidatedAt = this.invalidated.get(id);
        if (invalidatedAt !== undefined && invalidatedAt > token) {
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
        if (!this.enabled) {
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
        this.entries.clear();
        this.keysById.clear();
        this.seq++;
        this.prune();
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

    stats(): { enabled: boolean; entries: number } {
        return { enabled: this.enabled, entries: this.entries.size };
    }
}
