import { createHash, randomBytes } from "crypto";
import { once } from "events";
import { createReadStream, createWriteStream, WriteStream } from "fs";
import { link, mkdir, stat, unlink } from "fs/promises";
import { dirname, join } from "path";
import { Readable } from "stream";

/**
 * The replicator keeps object bytes outside Postgres, behind this interface
 * (ST-2). An upload is streamed: the server hashes it as the bytes arrive and
 * stops at the declared limit, so an oversized upload can answer 413 before
 * its hash is known (RW-6, jinaga-spec#63). A partially uploaded object is
 * never readable (RW-9), which is why staging and committing are separate
 * operations rather than one write.
 *
 * An object is addressed by its content hash alone. The location is a
 * function of that hash, so no caller and no index row ever stores a locator
 * beside it (Constitution, Article 2). That is also what makes ST-3's
 * physical dedup fall out: two uploads of the same bytes name the same
 * object. It is safe only because the content index maps a content key to an
 * object solely after a verified upload (#276).
 */
export interface ObjectStore {
    /**
     * Read `stream` to its end, hashing as the bytes arrive, and hold the
     * result where nothing can read it yet.
     *
     * Reading stops as soon as more than `maxBytes` bytes have arrived: the
     * result is {@link TooLarge}, no temp file is left behind, and the source
     * is not drained. A stream of exactly `maxBytes` bytes stages.
     */
    stageTemp(stream: Readable, maxBytes: number): Promise<StageResult>;

    /**
     * Make the staged object readable by `hash`. Idempotent: committing a
     * hash that is already readable succeeds and changes nothing.
     */
    commit(tempId: string, hash: string): Promise<void>;

    /** Drop a staged object that will not be committed. Idempotent. */
    discard(tempId: string): Promise<void>;

    /**
     * Open the committed object named by `hash`, or `undefined` if no object
     * is readable by that name. With a `range`, the stream carries bytes
     * `start` through `end` inclusive.
     */
    get(hash: string, range?: ByteRange): Promise<Readable | undefined>;

    /**
     * The number of bytes in the committed object named by `hash`, or
     * `undefined` if no object is readable by that name.
     *
     * Derived from the object, never recorded beside it (Constitution,
     * Article 2): the bytes are what they are, and a stored length could
     * disagree with them. A reader needs it to answer a `Range` request,
     * because the range a client asks for is bounded by the object and only
     * the object says where it ends.
     */
    size(hash: string): Promise<number | undefined>;

    /** Remove the committed object named by `hash`. Idempotent. */
    delete(hash: string): Promise<void>;
}

/** A half-open-free byte range: both ends are inclusive, as HTTP's are. */
export interface ByteRange {
    readonly start: number;
    readonly end: number;
}

/** An upload that arrived within its limit and is waiting to be committed. */
export interface Staged {
    readonly outcome: "staged";
    /** Names the staged bytes until they are committed or discarded. */
    readonly tempId: string;
    /** The content hash of the bytes, as {@link contentHash} defines it. */
    readonly hash: string;
    /** The number of bytes staged. */
    readonly size: number;
}

/**
 * An upload that passed its limit. It carries no hash, because reading
 * stopped before the end of the stream and the digest of a prefix is not the
 * digest of the object (RW-6).
 */
export interface TooLarge {
    readonly outcome: "tooLarge";
}

export type StageResult = Staged | TooLarge;

/**
 * The number of bytes in a SHA-512 digest, and so the number of bytes a
 * content hash must decode to.
 */
const DigestBytes = 64;

/**
 * The number of characters in the padded base64 encoding of
 * {@link DigestBytes} bytes. Checked before decoding so that a very long
 * string is never decoded just to be rejected.
 */
const ContentHashCharacters = 88;

/** A temp id as {@link FileSystemObjectStore.stageTemp} mints them. */
const TempIdPattern = /^[0-9a-f]{32}$/;

/**
 * jinaga-spec's content hash: the standard base64 encoding, with padding, of
 * the SHA-512 digest of the raw bytes (jinaga-spec `vectors/README.md`,
 * "content-hash").
 *
 * The digest is taken over bytes. Decoding the bytes to a string first and
 * hashing that is a different function on any input that is not valid UTF-8,
 * which is what the `not-utf8` vector exists to catch.
 */
export function contentHash(bytes: Buffer): string {
    return createHash("sha512").update(bytes).digest("base64");
}

/**
 * Whether `hash` is a content hash at all, as opposed to some other string.
 *
 * Two distinct jobs ride on this one check. The first is Article 4: Node's
 * base64 decoder is lenient, so many spellings decode to the same 64 bytes,
 * and without a canonicity check one object would be reachable by several
 * names. Re-encoding the decoded digest and comparing admits exactly one
 * spelling per object. The second is that a hash reaches
 * {@link FileSystemObjectStore} from a client-supplied path and is turned
 * into a filesystem location. Deriving that location from the decoded digest,
 * re-encoded as hex, means no character of the caller's string reaches the
 * path; this check is what guarantees the decode happened at all.
 */
export function isContentHash(hash: string): boolean {
    if (hash.length !== ContentHashCharacters) {
        return false;
    }
    const digest = Buffer.from(hash, "base64");
    if (digest.length !== DigestBytes) {
        return false;
    }
    return digest.toString("base64") === hash;
}

/**
 * Resolve a configured upload limit to the number `stageTemp` compares
 * against, refusing a value that would denote no usable bound.
 *
 * The type `number` admits several values that disable the limit rather than
 * setting it. `NaN` and `Infinity` make every `>` comparison false, so an
 * upload would be read without end — the very thing the limit exists to
 * prevent, reintroduced by a caller's typo. A negative refuses every upload
 * including the empty one. `??` screens none of them out, because only
 * `null` and `undefined` fall through to a default.
 *
 * Zero is admitted, unlike the line reader's limit in `validateMaxLineBytes`,
 * and the difference is not an oversight. A line limit of zero refuses every
 * line, so it bounds nothing usefully. An upload limit of zero admits exactly
 * one object, the empty one, which has a content hash like any other.
 */
export function validateMaxBytes(maxBytes: number): number {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
        throw new RangeError(
            "An upload limit must be a non-negative integer no greater than " +
            `${Number.MAX_SAFE_INTEGER}, so it cannot be ${maxBytes}.`);
    }
    return maxBytes;
}

/**
 * An {@link ObjectStore} that keeps objects in a directory tree.
 *
 * Staged uploads live under `staging`, named by their temp id. A commit
 * publishes the staged file atomically under `objects`, at a path derived
 * from the hash, which is what makes an object invisible until the whole of
 * it has arrived (RW-9): a reader either finds the complete object at that
 * path or finds nothing. Publication is exclusive, so the first commit of an
 * object is the one that stands; `commit` says why that matters.
 */
export class FileSystemObjectStore implements ObjectStore {
    constructor(private readonly root: string) {
    }

    async stageTemp(stream: Readable, maxBytes: number): Promise<StageResult> {
        // Refuse an unusable limit before taking a single byte from the
        // stream, so a misconfigured limit is a startup-shaped failure rather
        // than an unbounded read.
        const limit = validateMaxBytes(maxBytes);
        const stagingDirectory = this.stagingDirectory();
        await mkdir(stagingDirectory, { recursive: true });
        const tempId = randomBytes(16).toString("hex");
        const tempPath = join(stagingDirectory, tempId);
        const digest = createHash("sha512");
        const file = createWriteStream(tempPath);
        // A write stream reports a failure — a full disk, a staging directory
        // that vanished — by emitting `error`, and `write` returns a bare
        // boolean that says nothing about it. With no listener attached that
        // event is an uncaught exception, so hold the first one and carry it
        // to the caller rather than letting a failed upload take the process
        // down.
        let writeError: Error | undefined;
        file.on("error", error => {
            writeError = writeError ?? error;
        });
        let size = 0;
        try {
            for await (const chunk of stream) {
                if (!Buffer.isBuffer(chunk)) {
                    // Converting here would decide an encoding on the
                    // caller's behalf, and the hash is defined over raw
                    // bytes. Say so instead of hashing the wrong thing.
                    throw new TypeError(
                        "An object store stages raw bytes, so the upload " +
                        "stream must deliver Buffers, not " +
                        `${typeof chunk}.`);
                }
                size += chunk.length;
                if (size > limit) {
                    // Stop the source before hashing or writing this chunk,
                    // and before awaiting anything. A `Readable` refills its
                    // buffer whenever its consumer yields, so an upload that
                    // is merely abandoned keeps being accepted while the
                    // temp file is cleaned up — on a request stream that
                    // means taking more of a body already known to be
                    // refused. Destroying here is what bounds what is read.
                    stream.destroy();
                    await abandonWrite(file);
                    await removeIfPresent(tempPath);
                    return { outcome: "tooLarge" };
                }
                if (writeError !== undefined) {
                    throw writeError;
                }
                digest.update(chunk);
                if (!file.write(chunk)) {
                    await once(file, "drain");
                }
            }
        } catch (error) {
            stream.destroy();
            await abandonWrite(file);
            await removeIfPresent(tempPath);
            throw error;
        }
        // Flush inside the same cleanup path as the loop above. `end` flushes
        // whatever is still buffered, so it can fail on bytes none of the
        // checks above ever saw, and an upload that reports a failure must
        // not leave a staged file behind: the caller never receives a temp id
        // for it, so nothing would ever discard it.
        //
        // The error in hand is checked before flushing rather than after. A
        // stream that has already failed may never call back from `end`, so
        // asking it to would hang instead of reporting the failure.
        try {
            if (writeError !== undefined) {
                throw writeError;
            }
            await finishWrite(file);
        } catch (error) {
            await abandonWrite(file);
            await removeIfPresent(tempPath);
            throw error;
        }
        return {
            outcome: "staged",
            tempId,
            hash: digest.digest("base64"),
            size
        };
    }

    async commit(tempId: string, hash: string): Promise<void> {
        // A caller reaches `commit` holding a `Staged` this store minted, so
        // neither argument can be malformed unless the server itself is
        // wrong. Say so rather than deriving a path from it.
        const temp = this.tempPath(tempId, "commit");
        const target = this.objectPath(hash, "commit");
        await mkdir(dirname(target), { recursive: true });
        try {
            // Publish with `link` rather than `rename`. `rename` replaces an
            // existing target and reports nothing, so it would overwrite an
            // object another commit had already published — and an existence
            // check beforehand cannot close that window, it only narrows it.
            // `link` refuses with EEXIST instead, which is what makes a
            // second commit the no-op this promises rather than a silent
            // replacement. Both paths are under the store's own root, so they
            // are always on one filesystem.
            await link(temp, target);
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            // EEXIST: this object is published already, by an earlier commit
            // or by one that arrived while this one was working. ENOENT with
            // the target present: the staged file is gone because this very
            // object was committed before, which is a second commit of one
            // `Staged`. Both are the no-op, and in both the object stands.
            if (code === "EEXIST" ||
                (code === "ENOENT" && await exists(target))) {
                await removeIfPresent(temp);
                return;
            }
            throw error;
        }
        // The object is published under its hash. The staging name is the
        // only thing left to drop, and dropping it cannot unpublish the
        // object, because both names were the same file.
        await removeIfPresent(temp);
    }

    async discard(tempId: string): Promise<void> {
        await removeIfPresent(this.tempPath(tempId, "discard"));
    }

    async get(hash: string, range?: ByteRange): Promise<Readable | undefined> {
        // A hash reaches `get` from whatever a client asked for, so a string
        // that is not a content hash is not a bad request: no object is
        // readable by that name, which is exactly what `undefined` says, and
        // what the read endpoint answers 404 for.
        if (!isContentHash(hash)) {
            return undefined;
        }
        if (range !== undefined) {
            validateRange(range);
        }
        const path = objectPath(this.root, hash);
        if (!await exists(path)) {
            return undefined;
        }
        // `createReadStream`'s `end` is inclusive, which is the same
        // convention a byte range carries.
        return range === undefined
            ? createReadStream(path)
            : createReadStream(path, { start: range.start, end: range.end });
    }

    async size(hash: string): Promise<number | undefined> {
        // As in `get`, a string that is not a content hash names no object,
        // so its length is absent rather than an error.
        if (!isContentHash(hash)) {
            return undefined;
        }
        try {
            return (await stat(objectPath(this.root, hash))).size;
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return undefined;
            }
            throw error;
        }
    }

    async delete(hash: string): Promise<void> {
        // As in `get`, a string that is not a content hash names no object,
        // so there is nothing to remove and nothing to report.
        if (!isContentHash(hash)) {
            return;
        }
        await removeIfPresent(objectPath(this.root, hash));
    }

    private stagingDirectory(): string {
        return join(this.root, "staging");
    }

    private tempPath(tempId: string, operation: string): string {
        if (!TempIdPattern.test(tempId)) {
            throw new RangeError(
                `A temp id is 32 hexadecimal characters, so ${operation} ` +
                `cannot name ${JSON.stringify(tempId)}.`);
        }
        return join(this.stagingDirectory(), tempId);
    }

    private objectPath(hash: string, operation: string): string {
        if (!isContentHash(hash)) {
            throw new RangeError(
                "A content hash is the padded base64 encoding of a SHA-512 " +
                `digest, so ${operation} cannot name ` +
                `${JSON.stringify(hash)}.`);
        }
        return objectPath(this.root, hash);
    }
}

/**
 * The location of an object, as a function of its hash and nothing else
 * (Constitution, Article 2). Nothing stores this path: every caller that
 * needs it computes it, so it cannot drift from the hash it belongs to.
 *
 * The path is built from the decoded digest re-encoded as hex, rather than
 * from the hash itself, because base64 spells bytes with `/` and `+`. Hex
 * cannot name a directory other than the one intended, whatever the caller
 * supplied. The two leading byte pairs fan the tree out so that no single
 * directory holds every object.
 */
function objectPath(root: string, hash: string): string {
    const hex = Buffer.from(hash, "base64").toString("hex");
    return join(root, "objects", hex.slice(0, 2), hex.slice(2, 4), hex);
}

/**
 * Refuse a range that denotes no run of bytes. Unlike a hash that names no
 * object, a backwards or fractional range is not a question with an answer,
 * so it cannot be reported as absence without conflating the two.
 */
function validateRange(range: ByteRange): void {
    if (!Number.isSafeInteger(range.start) || range.start < 0 ||
        !Number.isSafeInteger(range.end) || range.end < range.start) {
        throw new RangeError(
            "A byte range runs from a non-negative integer to one no " +
            `smaller, so it cannot run from ${range.start} to ${range.end}.`);
    }
}

async function exists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            return false;
        }
        throw error;
    }
}

async function removeIfPresent(path: string): Promise<void> {
    try {
        await unlink(path);
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            throw error;
        }
    }
}

/** Close the file and wait, ignoring the error of a write already failing. */
function abandonWrite(file: WriteStream): Promise<void> {
    return new Promise<void>(resolve => file.close(() => resolve()));
}

/** Flush the file and wait for the bytes to reach the filesystem. */
function finishWrite(file: WriteStream): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        file.once("error", reject);
        file.end(() => resolve());
    });
}
