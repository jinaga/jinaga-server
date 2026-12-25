import { Stream } from "../../src/http/stream";

// Issue #237. The queue exists so that a handler attached after the stream is
// returned still receives the items fed in between: `streamFeed` starts the
// session before `getOrStream` attaches its handler. It used to keep every item
// for the stream's whole life, so a busy feed stream held every message it had
// sent until it closed, and each open stream held its own copy. The buffer is
// now derived from whether the stream has a handler, which is the only thing it
// is for.
describe("Stream replay buffer", () => {
    // Criterion 1.
    it("delivers the items fed before the first handler to that handler, in order", () => {
        const stream = new Stream<number>();
        stream.feed(1);
        stream.feed(2);
        stream.feed(3);

        const received: number[] = [];
        stream.next(data => received.push(data));

        expect(received).toEqual([1, 2, 3]);
    });

    // Criterion 2. The count is what the defect was: it used to equal the
    // number of items the stream had ever carried.
    it("retains nothing once a handler is attached", () => {
        const stream = new Stream<number>();

        const received: number[] = [];
        stream.next(data => received.push(data));

        for (let i = 0; i < 100; i++) {
            stream.feed(i);
        }

        expect(received).toHaveLength(100);
        expect(stream.bufferedCount).toBe(0);
    });

    // Criterion 2, for the items the buffer did legitimately hold: replaying
    // them is what they were kept for, so they are not kept past the replay.
    it("retains nothing after replaying the items fed before the first handler", () => {
        const stream = new Stream<number>();
        stream.feed(1);
        stream.feed(2);

        expect(stream.bufferedCount).toBe(2);

        stream.next(() => { });

        expect(stream.bufferedCount).toBe(0);
    });

    it("delivers each item exactly once to a handler attached before it was fed", () => {
        const stream = new Stream<number>();

        const received: number[] = [];
        stream.next(data => received.push(data));

        stream.feed(1);
        stream.feed(2);
        stream.feed(3);

        expect(received).toEqual([1, 2, 3]);
    });

    // The Build section's stated consequence of deriving the buffer from the
    // handlers: there is nothing left to replay to a second handler. The only
    // consumer attaches one, so nothing relies on the old behavior.
    it("gives a handler attached later only the items fed after it was attached", () => {
        const stream = new Stream<number>();

        const first: number[] = [];
        stream.next(data => first.push(data));

        stream.feed(1);

        const second: number[] = [];
        stream.next(data => second.push(data));

        stream.feed(2);

        expect(first).toEqual([1, 2]);
        expect(second).toEqual([2]);
    });

    // Criterion 3.
    it("drops an item fed after close", () => {
        const stream = new Stream<number>();

        const received: number[] = [];
        stream.next(data => received.push(data));
        stream.close();

        stream.feed(1);

        expect(received).toEqual([]);
        expect(stream.bufferedCount).toBe(0);
    });

    it("drops an item fed after close when no handler was ever attached", () => {
        const stream = new Stream<number>();
        stream.feed(1);
        stream.close();
        stream.feed(2);

        const received: number[] = [];
        stream.next(data => received.push(data));

        expect(received).toEqual([]);
        expect(stream.bufferedCount).toBe(0);
    });
});
