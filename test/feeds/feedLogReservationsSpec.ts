import { pageOf, publishedWatermark, Reservation, ReservationBook } from "../../src/feeds/feed-log/reservations";
import { resumePosition } from "../../src/postgres/feed-log";

describe("feed log watermark", () => {
    it("publishes everything allocated when nothing is pending", () => {
        expect(publishedWatermark(1, [])).toBe(0);
        expect(publishedWatermark(104, [])).toBe(103);
    });

    it("stops below the smallest pending reservation", () => {
        expect(publishedWatermark(104, [{ first: 102, last: 102 }, { first: 101, last: 101 }])).toBe(100);
        expect(publishedWatermark(110, [{ first: 105, last: 109 }])).toBe(104);
    });
});

describe("feed log reservations", () => {
    // jinaga-spec#158 §6: three writers reserve 101, 102 and 103 over a
    // watermark of 100, and complete in reverse order.
    function threeWriters() {
        const book = new ReservationBook(101, 100);
        const a = book.reserve(1);
        const b = book.reserve(1);
        const c = book.reserve(1);
        return { book, a, b, c };
    }

    it("allocates contiguous, increasing ranges", () => {
        const book = new ReservationBook();
        expect(book.reserve(3)).toEqual({ first: 1, last: 3 });
        expect(book.reserve(1)).toEqual({ first: 4, last: 4 });
        expect(book.nextPosition).toBe(5);
        expect(book.publishedWatermark).toBe(0);
    });

    it("holds later completions behind an earlier pending reservation", () => {
        const { book, a, b, c } = threeWriters();
        book.commit(b);
        expect(book.complete(b)).toBe(100);
        book.commit(c);
        expect(book.complete(c)).toBe(100);
        book.commit(a);
        expect(book.complete(a)).toBe(103);
    });

    it("advances past an aborted reservation, leaving a resolved gap", () => {
        const { book, a, b, c } = threeWriters();
        book.commit(b);
        book.complete(b);
        book.commit(c);
        book.complete(c);
        expect(book.abort(a)).toBe(103);
    });

    it("fences the writer of an aborted reservation", () => {
        const { book, a } = threeWriters();
        book.abort(a);
        expect(() => book.commit(a)).toThrow(/fenced/);
    });

    it("completes rather than aborts a reservation that committed", () => {
        const { book, a } = threeWriters();
        book.commit(a);
        expect(() => book.abort(a)).toThrow(/committed/);
        expect(() => book.complete({ first: 102, last: 102 })).toThrow(/no committed outcome/);
    });

    it("refuses an empty reservation", () => {
        expect(() => new ReservationBook().reserve(0)).toThrow(RangeError);
    });

    it("loads a stored book and resolves it as the durable log does", () => {
        const book = ReservationBook.load(11, 4, [
            { first: 5, last: 7, status: "committed" },
            { first: 8, last: 10, status: "pending" }
        ]);
        expect(book.resolve([{ first: 5, last: 7 }])).toBe(7);
        expect(book.resolve([{ first: 8, last: 10 }])).toBe(10);
    });

    it("never lowers the watermark, and never publishes an unresolved position", () => {
        // A seeded walk over random interleavings of reserve, commit,
        // complete and abort.
        let seed = 12345;
        const random = () => {
            seed = (seed * 1103515245 + 12345) & 0x7fffffff;
            return seed / 0x7fffffff;
        };
        for (let run = 0; run < 50; run++) {
            const book = new ReservationBook();
            const open: { r: Reservation; committed: boolean }[] = [];
            let last = book.publishedWatermark;
            for (let step = 0; step < 200; step++) {
                const choice = random();
                if (choice < 0.4 || open.length === 0) {
                    open.push({ r: book.reserve(1 + Math.floor(random() * 3)), committed: false });
                }
                else {
                    const index = Math.floor(random() * open.length);
                    const entry = open[index];
                    if (!entry.committed && random() < 0.7) {
                        book.commit(entry.r);
                        entry.committed = true;
                        continue;
                    }
                    open.splice(index, 1);
                    if (entry.committed) {
                        book.complete(entry.r);
                    }
                    else {
                        book.abort(entry.r);
                    }
                }
                const watermark = book.publishedWatermark;
                expect(watermark).toBeGreaterThanOrEqual(last);
                for (const { r } of open) {
                    expect(r.first).toBeGreaterThan(watermark);
                }
                last = watermark;
            }
        }
    });
});

describe("feed log page", () => {
    const rows = (...positions: number[]) => positions.map(position => ({ position }));

    it("moves a full page's bookmark to its last position", () => {
        const { page, next } = pageOf(rows(3, 5, 9), 20, 2);
        expect(page.map(r => r.position)).toEqual([3, 5]);
        expect(next).toBe(5);
    });

    it("moves a short page's bookmark to the watermark, past any gap", () => {
        const { page, next } = pageOf(rows(3, 5), 20, 2);
        expect(page.map(r => r.position)).toEqual([3, 5]);
        expect(next).toBe(20);
    });

    it("moves an empty page's bookmark to the watermark", () => {
        expect(pageOf(rows(), 7, 100)).toEqual({ page: [], next: 7 });
    });
});

describe("feed log resume position", () => {
    it("resumes just before the first tuple past the fact-id bookmark", () => {
        expect(resumePosition(20, 7)).toBe(6);
    });

    it("resumes at the watermark when no logged tuple is past it", () => {
        expect(resumePosition(20, null)).toBe(20);
    });

    it("never resumes beyond the watermark", () => {
        expect(resumePosition(20, 30)).toBe(20);
    });
});
