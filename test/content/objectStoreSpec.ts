import { mkdtemp, readdir, rm, stat } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { Readable } from "stream";

import {
    contentHash,
    FileSystemObjectStore,
    Staged,
    validateMaxBytes
} from "../../src/content/object-store";
import { contentHashVectorBytes, loadContentHashVectors } from "./vectors";

/**
 * A source that hands `bytes` over in chunks of `chunkSize`, counting what
 * was pulled out of it.
 *
 * Its high-water mark is the chunk size on purpose. A `Readable` left to its
 * default reads a whole buffer ahead of its consumer and hands all of it over
 * as one coalesced chunk, which would make both the count and the number of
 * chunks a fact about the stream's buffering rather than about the store.
 * Holding one chunk at a time is what lets a test below say that the store
 * stopped reading, and what lets the `larger-than-chunk` vector reach the
 * store as more than one chunk.
 */
class ChunkedSource extends Readable {
    pulledBytes = 0;
    private offset = 0;

    constructor(
        private readonly bytes: Buffer,
        private readonly chunkSize: number
    ) {
        super({ highWaterMark: chunkSize });
    }

    _read(): void {
        if (this.offset >= this.bytes.length) {
            this.push(null);
            return;
        }
        const end = Math.min(this.offset + this.chunkSize, this.bytes.length);
        const chunk = this.bytes.subarray(this.offset, end);
        this.offset = end;
        this.pulledBytes += chunk.length;
        this.push(chunk);
    }
}

/** The whole object in a single chunk, as a small upload arrives. */
function sourceOf(bytes: Buffer): Readable {
    return Readable.from([bytes]);
}

async function drain(stream: Readable): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
        chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks);
}

async function stage(
    store: FileSystemObjectStore,
    bytes: Buffer
): Promise<Staged> {
    return expectStaged(await store.stageTemp(sourceOf(bytes), bytes.length));
}

function expectStaged(result: { outcome: string }): Staged {
    if (result.outcome !== "staged") {
        throw new Error(
            `The object did not stage: the store answered ${result.outcome}.`);
    }
    return result as Staged;
}

// Every published object, found by walking the tree rather than by deriving
// the path from the hash. Recomputing the derivation here would make the test
// a second copy of it, and the two would agree however wrong both were.
async function objectFiles(root: string): Promise<string[]> {
    const found: string[] = [];
    async function walk(directory: string): Promise<void> {
        let entries;
        try {
            entries = await readdir(directory, { withFileTypes: true });
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return;
            }
            throw error;
        }
        for (const entry of entries) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) {
                await walk(path);
            } else {
                found.push(path);
            }
        }
    }
    await walk(join(root, "objects"));
    return found.sort();
}

async function stagedFileNames(root: string): Promise<string[]> {
    try {
        return (await readdir(join(root, "staging"))).sort();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return [];
        }
        throw error;
    }
}

// A spelling that is not the content hash, but that Node's lenient base64
// decoder turns into the same digest. The last group of a 64-byte digest
// carries one byte in two characters, so the character at index 85 holds two
// significant bits and four the digest does not use. Several characters
// therefore decode alike, and only one of them is the object's name.
function nonCanonicalSpelling(hash: string): string {
    const digest = Buffer.from(hash, "base64");
    const alphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (const candidate of alphabet) {
        const altered = hash.slice(0, 85) + candidate + hash.slice(86);
        if (altered !== hash &&
            Buffer.from(altered, "base64").equals(digest)) {
            return altered;
        }
    }
    throw new Error(
        `No non-canonical spelling of ${hash} was found, so this test cannot ` +
        "tell whether the store admits one.");
}

describe("file system object store", () => {
    let root: string;
    let store: FileSystemObjectStore;

    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "jinaga-object-store-"));
        store = new FileSystemObjectStore(root);
    });

    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    describe("content hash", () => {
        const vectors = loadContentHashVectors();

        it("should load jinaga-spec's content hash vectors", () => {
            // The cases below are generated from this list, so a list missing
            // the two shapes the issue names would silently skip them.
            expect(vectors.map(vector => vector.name)).toEqual(expect.arrayContaining([
                "larger-than-chunk",
                "not-utf8"
            ]));
        });

        for (const vector of vectors) {
            it(`should hash ${vector.name} as jinaga-spec does, in one chunk`, async () => {
                const bytes = contentHashVectorBytes(vector);

                const staged = expectStaged(
                    await store.stageTemp(sourceOf(bytes), bytes.length));

                expect(staged.hash).toBe(vector.hash);
                expect(staged.size).toBe(bytes.length);
            });

            it(`should hash ${vector.name} as jinaga-spec does, in 64 KiB chunks`, async () => {
                // The same object delivered the way a request stream delivers
                // one. `larger-than-chunk` is 131073 bytes, so it arrives here
                // as three chunks: an implementation that hashed only the
                // chunk it ended on would answer the digest of one byte.
                const bytes = contentHashVectorBytes(vector);

                const staged = expectStaged(await store.stageTemp(
                    new ChunkedSource(bytes, 64 * 1024), bytes.length));

                expect(staged.hash).toBe(vector.hash);
                expect(staged.size).toBe(bytes.length);
            });
        }
    });

    describe("size limit", () => {
        it("should stage a stream of exactly the limit", async () => {
            const bytes = Buffer.alloc(8, 1);

            const result = await store.stageTemp(sourceOf(bytes), 8);

            expect(result.outcome).toBe("staged");
            expect((result as Staged).size).toBe(8);
            expect((result as Staged).hash).toBe(contentHash(bytes));
        });

        it("should refuse a stream one byte over the limit", async () => {
            const result =
                await store.stageTemp(sourceOf(Buffer.alloc(9, 1)), 8);

            expect(result.outcome).toBe("tooLarge");
        });

        it("should leave no file behind when a stream exceeds the limit", async () => {
            await store.stageTemp(sourceOf(Buffer.alloc(9, 1)), 8);

            expect(await stagedFileNames(root)).toEqual([]);
        });

        it("should stop one chunk past the limit instead of draining the source", async () => {
            // Four-byte chunks against a limit of eight: the third chunk is
            // the one that carries the total past the limit, so twelve bytes
            // is everything a correct implementation needs to see. The source
            // holds far more, so an implementation that reads to the end
            // before weighing what it read pulls 1024 and fails here.
            const source = new ChunkedSource(Buffer.alloc(1024, 1), 4);

            const result = await store.stageTemp(source, 8);

            expect(result.outcome).toBe("tooLarge");
            expect(source.pulledBytes).toBeLessThanOrEqual(8 + 4);
        });

        it("should leave no file behind when the upload stream fails", async () => {
            // An upload that drops partway through is the ordinary case of a
            // client going away, and it must not leave a staged object for a
            // later commit to find.
            const source = new Readable({
                read() {
                    this.destroy(new Error("the connection dropped"));
                }
            });

            await expect(store.stageTemp(source, 1024))
                .rejects.toThrow("the connection dropped");

            expect(await stagedFileNames(root)).toEqual([]);
        });

        it("should refuse a limit that would bound nothing", () => {
            // `NaN` and `Infinity` make every comparison against the limit
            // false, which is an unbounded read rather than a large one.
            expect(() => validateMaxBytes(Number.NaN)).toThrow(RangeError);
            expect(() => validateMaxBytes(Number.POSITIVE_INFINITY))
                .toThrow(RangeError);
            expect(() => validateMaxBytes(-1)).toThrow(RangeError);
            expect(() => validateMaxBytes(1.5)).toThrow(RangeError);
        });

        it("should stage the empty object under a limit of zero", async () => {
            const result = await store.stageTemp(sourceOf(Buffer.alloc(0)), 0);

            expect(result.outcome).toBe("staged");
            expect((result as Staged).hash).toBe(contentHash(Buffer.alloc(0)));
        });
    });

    describe("invisible until commit", () => {
        it("should not read a staged object before it is committed", async () => {
            const staged =
                await stage(store, Buffer.from("the object", "utf8"));

            expect(await store.get(staged.hash)).toBeUndefined();
        });

        it("should read the object once it is committed", async () => {
            const bytes = Buffer.from("the object", "utf8");
            const staged = await stage(store, bytes);

            await store.commit(staged.tempId, staged.hash);

            const stream = await store.get(staged.hash);
            expect(stream).toBeDefined();
            expect(await drain(stream!)).toEqual(bytes);
        });

        it("should change nothing when the same hash is committed twice", async () => {
            const bytes = Buffer.from("the object", "utf8");
            const staged = await stage(store, bytes);
            await store.commit(staged.tempId, staged.hash);

            await store.commit(staged.tempId, staged.hash);

            const stream = await store.get(staged.hash);
            expect(await drain(stream!)).toEqual(bytes);
            expect(await stagedFileNames(root)).toEqual([]);
        });

        it("should not read a discarded object", async () => {
            const staged =
                await stage(store, Buffer.from("the object", "utf8"));

            await store.discard(staged.tempId);

            expect(await store.get(staged.hash)).toBeUndefined();
            expect(await stagedFileNames(root)).toEqual([]);
        });

        it("should not read a deleted object", async () => {
            const staged =
                await stage(store, Buffer.from("the object", "utf8"));
            await store.commit(staged.tempId, staged.hash);

            await store.delete(staged.hash);

            expect(await store.get(staged.hash)).toBeUndefined();
        });
    });

    describe("addressing", () => {
        it("should read a range inclusive of both ends", async () => {
            const bytes = Buffer.from([0, 1, 2, 3, 4, 5, 6]);
            const staged = await stage(store, bytes);
            await store.commit(staged.tempId, staged.hash);

            const stream = await store.get(staged.hash, { start: 2, end: 4 });

            expect(await drain(stream!)).toEqual(Buffer.from([2, 3, 4]));
        });

        it("should answer the number of bytes in a committed object", async () => {
            // A reader resolves the range it asked for against the object, so
            // its length has to come from the object rather than from anything
            // recorded beside it. Derived from the bytes staged here, not
            // written down, so the expectation moves when the bytes do.
            const bytes = Buffer.from("the quick brown fox", "utf8");
            const staged = await stage(store, bytes);
            await store.commit(staged.tempId, staged.hash);

            expect(await store.size(staged.hash)).toBe(bytes.length);
        });

        it("should answer no length for an object that is not committed", async () => {
            const bytes = Buffer.from("the object", "utf8");
            const staged = await stage(store, bytes);

            // Staged and not published, so nothing is readable by this name
            // and it has no length either (RW-9).
            expect(await store.size(staged.hash)).toBeUndefined();

            await store.commit(staged.tempId, staged.hash);

            expect(await store.size(staged.hash)).toBe(bytes.length);
        });

        it("should answer no length for a string that is not a content hash", async () => {
            // As `get` does, and for the same reason: a hash arrives from
            // whatever a client asked for, and none of these names an object.
            expect(await store.size("../../../etc/passwd")).toBeUndefined();
            expect(await store.size("")).toBeUndefined();
            expect(await store.size("not a hash")).toBeUndefined();
        });

        it("should answer the length of the empty object", async () => {
            // Zero is a length, not an absence: an object of no bytes is
            // readable, so it has to be told apart from one that is not there.
            const staged = await stage(store, Buffer.alloc(0));
            await store.commit(staged.tempId, staged.hash);

            expect(await store.size(staged.hash)).toBe(0);
            expect(await store.get(staged.hash)).toBeDefined();
        });

        it("should answer that nothing is readable by a string that is not a content hash", async () => {
            // A hash arrives from whatever a client asked for. None of these
            // names an object, and none of them may reach the filesystem.
            expect(await store.get("../../../etc/passwd")).toBeUndefined();
            expect(await store.get("")).toBeUndefined();
            expect(await store.get("not a hash")).toBeUndefined();
        });

        it("should not read an object under a non-canonical spelling of its hash", async () => {
            const bytes = Buffer.from("the object", "utf8");
            const staged = await stage(store, bytes);
            await store.commit(staged.tempId, staged.hash);
            const altered = nonCanonicalSpelling(staged.hash);

            // The altered spelling decodes to the same digest, so a store
            // that derived a location without checking canonicity would
            // serve one object under two names.
            expect(await store.get(altered)).toBeUndefined();
            expect(await store.get(staged.hash)).toBeDefined();
        });

        it("should keep the first commit's object when the same hash is committed again", async () => {
            const bytes = Buffer.from("the object", "utf8");
            const first = await stage(store, bytes);
            const second = await stage(store, bytes);
            await store.commit(first.tempId, first.hash);
            const [path] = await objectFiles(root);
            const published = await stat(path);

            await store.commit(second.tempId, second.hash);

            // Publication is exclusive, so the object the first commit
            // published is the one that remains: committing the same bytes
            // again neither replaces that file nor adds a second one.
            expect((await stat(path)).ino).toBe(published.ino);
            expect(await objectFiles(root)).toEqual([path]);
            expect(await stagedFileNames(root)).toEqual([]);
            expect(await drain((await store.get(first.hash))!)).toEqual(bytes);
        });

        it("should give two uploads of the same bytes the same object", async () => {
            const bytes = Buffer.from("the object", "utf8");
            const first = await stage(store, bytes);
            const second = await stage(store, bytes);
            expect(second.tempId).not.toBe(first.tempId);

            await store.commit(first.tempId, first.hash);
            await store.commit(second.tempId, second.hash);

            expect(second.hash).toBe(first.hash);
            expect(await stagedFileNames(root)).toEqual([]);
        });
    });
});
