import { mkdtemp, rm } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";

import { MemoryStore } from "jinaga";

import { ContentReadRule } from "../../src/content/content-read-rule";
import { ContentService, statusOf } from "../../src/content/content-service";
import { MemoryContentIndex } from "../../src/content/memory-content-index";
import { FileSystemObjectStore, contentHash } from "../../src/content/object-store";
import {
    VectorRunner,
    asciiBytes,
    declaredBytes,
    declaredReferences
} from "./vector-run";
import {
    cutShortVectors,
    firstHeldStep,
    isWriteStep,
    loadContentVectors,
    vectorsCutShort
} from "./vectors";

// jinaga-spec's content vectors decide `ContentService`. Each one replays a
// sequence of saves, writes and reads against a store, and carries the
// oracle's answer for every write and read, so the vectors say what the
// endpoints must answer and in what order they must decide it.
//
// The policy is the vector's own `policy`, as data: the content declarations
// give the hash and the size limit, the writer rules give `mayCreate`, and the
// distribution rules are what the read rule asks. That is the whole point of
// parameterizing the service over a policy — the vectors and production run
// the same code, with the policy derived from different places, and since #323
// the read rule itself is one implementation both of them ask.
//
// Each vector fails a specific wrong order, which is what makes this a test of
// the order rather than of the outcomes alone. `writer-not-authorized` and
// `repeat-by-refused-writer` go red if 403 comes after 422 or 200,
// `too-large-and-mismatched` goes red if the hash is checked before the size,
// and `no-existence-leak` goes red if the index is read before 403.
//
// Everything that reads a vector is in `vector-run.ts`, and the Postgres run
// under `integration-test` asks it too, so a fix to how a vector is read
// reaches both runs (#308). What this file keeps is its own: the memory stack
// it builds, and the source modules it hands the runner.

// No vector is left out. Two sets that once were are gone: #323 brought
// `ContentService.read` to decide by jinaga-spec's rule, and #352 brought RR-1
// to jinaga's `boundErrors`. The third was the vectors with a hold step, which
// were left out whole; since #353 each of those is cut short at its first
// `hold` or `tick` instead, so the saves, writes and reads it states before
// that one are replayed here like any other vector's. Nothing after the cut is
// replayed, because answering a held read is RR-6, which is #261 Phase 3.

describe("content service over jinaga-spec's content vectors", () => {
    const vectors = loadContentVectors();

    // The source modules, as this run reaches them. The Postgres run hands the
    // same runner the compiled ones its image carries.
    const runner = new VectorRunner({ ContentReadRule, contentHash, statusOf });

    it("loads the vectors the oracle answers for", () => {
        // Guards the loop below against silently checking nothing, which is
        // what a mis-joined vector path would otherwise do.
        expect(vectors.length).toBeGreaterThan(0);
        expect(vectors.some(vector => vector.name === "no-existence-leak")).toBe(true);
    });

    it("cuts each vector that asks for a read to be held short at that step", () => {
        // The pin is `vectorsCutShort` in `vectors.ts`, which the Postgres run
        // reads as well, so one run cannot agree with its own filter while
        // disagreeing with the other's. What it guards is in its own comment.
        expect(cutShortVectors(vectors)).toEqual(vectorsCutShort);
    });

    it("names its objects in ASCII, so a character count is a byte count", () => {
        // `maxLength` counts characters and a size limit bounds bytes. The two
        // agree only while every character is one byte, and the whole mapping
        // of `maxLength` onto `maxBytes` rests on that.
        for (const vector of vectors) {
            for (const declaration of vector.policy.content) {
                expect(declaredBytes(declaration).length).toBe(declaration.hash.length - 1);
            }
            for (const step of vector.steps.slice(0, firstHeldStep(vector))) {
                if (isWriteStep(step)) {
                    expect(asciiBytes(step.write.bytes).length).toBe(step.write.bytes.length);
                }
            }
        }
    });

    vectors.forEach(vector => {
        const until = firstHeldStep(vector);
        const whole = until === vector.steps.length;
        it(`answers every step of ${vector.name}${whole ? "" : ` before step ${until}`} as the spec does`, async () => {
            const root = await mkdtemp(join(tmpdir(), "content-vectors-"));
            try {
                const storage = new MemoryStore();
                const objects = new FileSystemObjectStore(root);
                const index = new MemoryContentIndex();
                const declared = declaredReferences(vector);
                // The service keeps no state of its own — the storage, the
                // object store and the index hold all of it — so one instance
                // serves every step of the vector.
                const service = new ContentService(
                    storage, objects, index, runner.policy(vector, declared, storage));

                const steps = await runner.run(vector, storage, service, declared);
                expect(steps.observed).toEqual(steps.expected);

                if (whole) {
                    // A vector's expected objects describe its last step, so
                    // they say nothing about the store as a cut-short replay
                    // leaves it.
                    const stored = await runner.storedObjects(vector, declared, objects, index, root);
                    expect(stored.observed).toEqual(stored.expected);
                    expect(stored.objectCount).toBe(stored.distinctObjects);
                    expect(stored.stagingCount).toBe(0);
                }
            } finally {
                await rm(root, { recursive: true, force: true });
            }
        });
    });
});
