import { FactReference } from "jinaga";

/**
 * The record of which content keys hold a verified object (ST-1).
 *
 * A content key is a content-bearing fact. An object is looked up only by
 * content key, never by content hash: a key maps to an object because that
 * key's own upload was verified, so uploading the same bytes for one fact
 * never makes them readable through another fact whose content hash field
 * names the same hash. That is the `hash-shortcut` vector.
 *
 * The only independent fact about a key is that its upload was verified, so
 * that is all this index holds. Everything else about the object is
 * determined elsewhere and is derived rather than stored:
 *
 * - the content hash, by the content fact's own hash field, which RW-5
 *   verified the bytes against;
 * - the object's location, by the content hash, through the object store's
 *   own derivation;
 * - its size, by the object;
 * - its media type, by the content fact's declared metadata (MD-6).
 */
export interface ContentIndex {
    /**
     * Whether this content key holds a verified object.
     */
    has(fact: FactReference): Promise<boolean>;

    /**
     * Record that this content key's upload was verified. Call it only after
     * the upload has been verified and committed to the object store (RW-9).
     *
     * Answers `inserted` when this call recorded the key, and `existing` when
     * it was already recorded. It is therefore idempotent, as the commit it
     * follows is.
     *
     * The ordering against the object store's commit belongs to the write
     * path, and this interface does not hide it.
     */
    insert(fact: FactReference): Promise<"inserted" | "existing">;
}
