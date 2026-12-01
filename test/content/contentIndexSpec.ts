import { createHash } from "crypto";
import { dehydrateFact, FactReference } from "jinaga";

import { ContentIndex } from "../../src/content/content-index";
import { MemoryContentIndex } from "../../src/content/memory-content-index";

// Issue #276, ST-1. The index records which content keys hold a verified
// object, and a content key is a content-bearing fact.
//
// The property behind the `hash-shortcut` vector is that a key maps to an
// object only because that key's own upload was verified. Two facts can carry
// the same content hash field, and uploading the bytes for one of them must
// not make them readable through the other. An index keyed by content hash
// rather than by fact would pass every other test here and fail that one.

// The same bytes, so the same content hash, named by two different facts. The
// hash is computed rather than written out, so it is the hash of these bytes
// and not a literal that happens to look like one. Verifying bytes against it
// belongs to the object store, not here: to this index it is only a field.
const bytes = Buffer.from("the bytes both facts name", "utf8");
const contentHash = createHash("sha512").update(bytes).digest("base64");

function contentFact(name: string): FactReference {
    const records = dehydrateFact({
        type: "Blog.Image",
        name,
        contentHash
    });
    const record = records[records.length - 1];
    return { type: record.type, hash: record.hash };
}

const first = contentFact("first.png");
const second = contentFact("second.png");

describe("MemoryContentIndex", () => {
    let index: ContentIndex;

    beforeEach(() => {
        index = new MemoryContentIndex();
    });

    it("should not hold a key that was never inserted", async () => {
        expect(await index.has(first)).toBe(false);
    });

    it("should hold a key after its verified upload is inserted", async () => {
        expect(await index.insert(first)).toEqual("inserted");

        expect(await index.has(first)).toBe(true);
    });

    it("should answer existing when a key is inserted twice", async () => {
        await index.insert(first);

        expect(await index.insert(first)).toEqual("existing");
        expect(await index.has(first)).toBe(true);
    });

    it("should not hold a key whose own upload was never verified, even when another key names the same content hash", async () => {
        // The two facts carry one content hash between them, so an index that
        // recorded the hash would answer this question wrongly.
        expect(first.hash).not.toEqual(second.hash);

        await index.insert(first);

        expect(await index.has(second)).toBe(false);
    });

    it("should hold each key of two that name the same content hash separately", async () => {
        await index.insert(first);

        expect(await index.insert(second)).toEqual("inserted");
        expect(await index.has(first)).toBe(true);
        expect(await index.has(second)).toBe(true);
    });

    it("should distinguish two keys of different types that share a fact hash", async () => {
        // A fact reference is a type and a hash together, so neither alone
        // identifies a key.
        const sameHashOtherType: FactReference = {
            type: "Blog.Attachment",
            hash: first.hash
        };

        await index.insert(first);

        expect(await index.has(sameHashOtherType)).toBe(false);
    });
});
