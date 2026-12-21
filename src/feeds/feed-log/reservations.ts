/**
 * The publication rule of a concurrent sparse feed log (jinaga/jinaga-spec#158).
 *
 * A log hands out positions in two steps. A writer first *reserves* a
 * contiguous range of positions, which moves the next unallocated position
 * `N` past it and records the range as pending. It then inserts its tuples at
 * those positions in a transaction of its own, and finally *resolves* the
 * reservation: as committed when the insert committed, as aborted when it did
 * not. Readers see only positions at or below the published watermark `W`,
 * the largest position below which nothing is pending:
 *
 *     W = min(P) - 1   when some reservation is pending
 *     W = N - 1        when none is
 *
 * Every position at or below `W` is resolved, so no tuple can ever appear at
 * or below a bookmark a reader has been handed (#158 §10).
 *
 * This module holds the rule and nothing else. The Postgres log keeps `N`,
 * `W` and the pending ranges in tables and computes each new watermark with
 * {@link ReservationBook}, so the rule is written once, here, and the unit
 * tests exercise the same code the durable log runs.
 */

/** A contiguous range of reserved positions, inclusive at both ends. */
export interface Reservation {
    first: number;
    last: number;
}

/** The watermark the pending reservations allow, given the next unallocated position. */
export function publishedWatermark(next: number, pending: Reservation[]): number {
    if (pending.length === 0) {
        return next - 1;
    }
    return Math.min(...pending.map(r => r.first)) - 1;
}

export type ReservationStatus = "pending" | "committed";

/**
 * The reservation metadata of one log: the next position, the pending
 * ranges, and the watermark they allow.
 *
 * A reservation moves `pending → committed` when its tuples commit, and
 * leaves the book when it is resolved, whether it committed or is aborted.
 * Resolving one that never committed is the abort of #158 §5.4: its positions
 * become a permanent gap, and the durable log fences its writer by deleting
 * the row the writer's insert must update to commit.
 *
 * The watermark never decreases. A new reservation starts at `N`, which is
 * above every published position, and resolving one can only raise the
 * smallest pending position.
 */
export class ReservationBook {
    private readonly reservations = new Map<number, { range: Reservation; status: ReservationStatus }>();

    constructor(
        private next: number = 1,
        private watermark: number = 0
    ) { }

    /**
     * Load the book as stored: the next position, the published watermark,
     * and every unresolved reservation.
     */
    static load(next: number, watermark: number, reservations: { first: number; last: number; status: ReservationStatus }[]): ReservationBook {
        const book = new ReservationBook(next, watermark);
        for (const r of reservations) {
            book.reservations.set(r.first, { range: { first: r.first, last: r.last }, status: r.status });
        }
        return book;
    }

    get nextPosition(): number {
        return this.next;
    }

    get publishedWatermark(): number {
        return this.watermark;
    }

    get pending(): Reservation[] {
        return [...this.reservations.values()].map(r => r.range);
    }

    reserve(count: number): Reservation {
        if (!Number.isInteger(count) || count < 1) {
            throw new RangeError(`A reservation holds at least one position, so it cannot hold ${count}.`);
        }
        const range = { first: this.next, last: this.next + count - 1 };
        this.reservations.set(range.first, { range, status: "pending" });
        this.next = range.last + 1;
        return range;
    }

    /** Record that the reservation's tuples committed. Refused once it has been resolved. */
    commit(reservation: Reservation): void {
        const entry = this.reservations.get(reservation.first);
        if (!entry) {
            throw new Error(`The reservation at ${reservation.first} has been resolved, so its writer is fenced.`);
        }
        entry.status = "committed";
    }

    /**
     * Resolve reservations, committed or not, and advance the watermark as
     * far as the remaining ones allow. Returns the new watermark.
     */
    resolve(reservations: Reservation[]): number {
        for (const r of reservations) {
            this.reservations.delete(r.first);
        }
        this.watermark = Math.max(this.watermark, publishedWatermark(this.next, this.pending));
        return this.watermark;
    }

    /** Resolve a reservation whose writer committed. */
    complete(reservation: Reservation): number {
        const entry = this.reservations.get(reservation.first);
        if (!entry || entry.status !== "committed") {
            throw new Error(`The reservation at ${reservation.first} has no committed outcome to complete.`);
        }
        return this.resolve([reservation]);
    }

    /** Resolve a reservation whose writer did not commit, fencing it. */
    abort(reservation: Reservation): number {
        const entry = this.reservations.get(reservation.first);
        if (entry && entry.status === "committed") {
            throw new Error(`The reservation at ${reservation.first} committed, so it completes rather than aborts.`);
        }
        return this.resolve([reservation]);
    }
}

/**
 * One page of a log read (#158 §5.5), from rows already limited to positions
 * above the reader's bookmark and at or below the watermark, ordered by
 * position, with at most `limit + 1` of them.
 *
 * A full page moves the bookmark to its last position, because more rows
 * remain. A short page has exhausted the readable interval, so the bookmark
 * moves to the watermark even when no tuple sits there: every position up to
 * it is resolved.
 */
export function pageOf<T extends { position: number }>(rows: T[], watermark: number, limit: number): { page: T[]; next: number } {
    if (rows.length > limit) {
        const page = rows.slice(0, limit);
        return { page, next: page[page.length - 1].position };
    }
    return { page: rows, next: watermark };
}
