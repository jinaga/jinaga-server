import { pageOf } from "../../src/feeds/feed-log/log-page";
import { resumePosition } from "../../src/postgres/feed-log";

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
