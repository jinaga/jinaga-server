/**
 * The bookmark a reader holds while a feed instance is served from its log.
 *
 * It is opaque to the client, which only stores it and sends it back. It
 * names the log's generation and a position in it, `L<generation>:<position>`.
 * Positions are never reused within a generation, and a generation changes
 * whenever a log is rebuilt after eviction, so a position read against the
 * wrong generation means nothing and is not trusted.
 *
 * Every other bookmark is the fact-id bookmark the fallback query reads
 * (`src/util/bookmark.ts`). The two spellings cannot be confused: a fact-id
 * bookmark is empty or a dotted list of integers, and never starts with `L`.
 */
export interface LogBookmark {
    generation: number;
    position: number;
}

const pattern = /^L(\d+):(\d+)$/;

export function formatLogBookmark(bookmark: LogBookmark): string {
    return `L${bookmark.generation}:${bookmark.position}`;
}

/** The log position a bookmark names, or null when it is not a log bookmark. */
export function parseLogBookmark(bookmark: string): LogBookmark | null {
    const match = pattern.exec(bookmark);
    if (!match) {
        return null;
    }
    return {
        generation: parseInt(match[1]),
        position: parseInt(match[2])
    };
}

export function isLogBookmark(bookmark: string): boolean {
    return bookmark.startsWith("L");
}
