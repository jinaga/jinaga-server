/**
 * One page of a feed log read (jinaga-spec#158 §5.5), from rows already
 * limited to positions above the reader's bookmark and at or below the
 * watermark, ordered by position, with at most `limit + 1` of them.
 *
 * A full page moves the bookmark to its last position, because more rows
 * remain. A short page has exhausted the readable interval, so the bookmark
 * moves to the watermark even when no tuple sits there: every position up to
 * it is settled, and a removed tuple keeps its position without being served.
 */
export function pageOf<T extends { position: number }>(rows: T[], watermark: number, limit: number): { page: T[]; next: number } {
    if (rows.length > limit) {
        const page = rows.slice(0, limit);
        return { page, next: page[page.length - 1].position };
    }
    return { page: rows, next: watermark };
}
