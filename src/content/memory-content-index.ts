import { FactReference } from "jinaga";

import { ContentIndex } from "./content-index";

/**
 * A `ContentIndex` held in memory, for `MemoryStore` deployments and tests.
 *
 * The keys are held by fact type and then by fact hash, which is how a fact
 * reference is spelled. Nothing is keyed by content hash, so two facts whose
 * content hash fields name the same object remain two separate keys.
 */
export class MemoryContentIndex implements ContentIndex {
    private readonly hashesByType = new Map<string, Set<string>>();

    has(fact: FactReference): Promise<boolean> {
        const hashes = this.hashesByType.get(fact.type);
        return Promise.resolve(hashes !== undefined && hashes.has(fact.hash));
    }

    insert(fact: FactReference): Promise<"inserted" | "existing"> {
        let hashes = this.hashesByType.get(fact.type);
        if (hashes === undefined) {
            hashes = new Set<string>();
            this.hashesByType.set(fact.type, hashes);
        }
        if (hashes.has(fact.hash)) {
            return Promise.resolve("existing");
        }
        hashes.add(fact.hash);
        return Promise.resolve("inserted");
    }
}
