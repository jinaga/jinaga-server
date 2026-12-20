import {
    FactEnvelope,
    FactFeed,
    FactReference,
    MemoryStore,
    PredecessorCollection,
    ProjectedResult,
    Specification,
    Storage,
    computeHash,
    validateGiven
} from "jinaga";
import { confirms } from "../../src/content/proof-confirms";
import { loadContentVectors } from "./vectors";

// `confirms` answers RR-4: does the proof a read carries yield the content
// fact? jinaga-spec proved it equal to `Proof.yields` on every bound proof
// (`confirms_eq_yields`), and every content vector's read step used to carry
// that oracle's answer in a `yields` field, which is what decided this
// implementation vector by vector.
//
// jinaga-spec#88 replaced the criterion. A rule returns a key when the rule's
// own matches, run with the givens they use, bind one of their unknowns to it
// (`Specification.keyProof`), not when the read's proof does, and `yields`
// went with it: no read step at the pin `test/content/jinaga-spec.ref` names
// carries one. So there is no per-read oracle to decide this implementation
// against, and the loop that read it is gone rather than left comparing
// against a field that is not there. #334 reports that as a finding; #323 is
// where `ContentService` comes to ask the new question.
//
// What still drives `confirms` is `test/content/contentVectorsSpec.ts`: the
// read rule its `VectorPolicy` asks calls `confirms` for every read of every
// content vector that file decides, once for a rule's user query and once for
// the rule's own specification over the content key. What is lost is the
// per-read answer, which named the step a disagreement was at.

describe("the oracle confirms was decided against", () => {
    it("is not published by the vectors at this pin", () => {
        // Derived from the vendored files, so a pin that brings `yields` back
        // turns this red and the loop it fed is written again, rather than
        // leaving the check quietly absent.
        const vectors = loadContentVectors();
        expect(vectors.length).toBeGreaterThan(0);
        for (const vector of vectors) {
            for (const step of vector.steps) {
                expect(step).not.toHaveProperty("yields");
            }
        }
    });
});

// Two properties the vectors leave undetermined. Each was found by removing the
// code it covers and watching every vector stay green.

describe("confirms beyond the vectors", () => {
    const group: FactReference = reference("Group", { id: 1 }, {});
    const otherGroup: FactReference = reference("Group", { id: 2 }, {});

    // `(g: Group) { d: Document [ d->group = g ] } => g` projects the given
    // itself. The given is bound to the key already, so what decides the proof
    // is whether the matches have a solution at all.
    const projectsTheGiven: Specification = {
        given: [{ label: { name: "g", type: "Group" }, conditions: [] }],
        matches: [{
            unknown: { name: "d", type: "Document" },
            conditions: [{
                type: "path",
                rolesLeft: [{ name: "group", predecessorType: "Group" }],
                labelRight: "g",
                rolesRight: []
            }]
        }],
        projection: { type: "fact", label: "g" }
    };

    it("does not confirm a projected given whose matches have no solution", async () => {
        const store = new MemoryStore();
        await store.save([envelope("Group", { id: 1 }, {})]);

        expect(await confirms(store, projectsTheGiven, [group], group)).toBe(false);
    });

    it("confirms a projected given once the matches have a solution", async () => {
        const store = new MemoryStore();
        await store.save([
            envelope("Group", { id: 1 }, {}),
            envelope("Document", { id: 10 }, { group: [group] })
        ]);

        expect(await confirms(store, projectsTheGiven, [group], group)).toBe(true);
    });

    it("does not confirm a key the specification binds to a different given", async () => {
        const store = new MemoryStore();
        await store.save([
            envelope("Group", { id: 1 }, {}),
            envelope("Group", { id: 2 }, {}),
            envelope("Document", { id: 10 }, { group: [group] })
        ]);

        expect(await confirms(store, projectsTheGiven, [group], otherGroup)).toBe(false);
    });

    it("refuses a given of the wrong type rather than throwing", async () => {
        // `Storage.read` throws when a start fact's type does not match the
        // given's. `confirms` reports the givens as not held first, so a caller
        // that has not run the RR-1 check gets `false` rather than an error.
        const store = new MemoryStore();
        const user = reference("Jinaga.User", { id: 100, publicKey: "---PUBLIC KEY 100---" }, {});
        await store.save([
            envelope("Jinaga.User", { id: 100, publicKey: "---PUBLIC KEY 100---" }, {}),
            envelope("Group", { id: 1 }, {}),
            envelope("Document", { id: 10 }, { group: [group] })
        ]);

        expect(await confirms(store, projectsTheGiven, [user], group)).toBe(false);
    });
});

function reference(type: string, fields: {}, predecessors: PredecessorCollection): FactReference {
    return { type, hash: computeHash(fields, predecessors) };
}

function envelope(type: string, fields: {}, predecessors: PredecessorCollection): FactEnvelope {
    return {
        fact: { type, hash: computeHash(fields, predecessors), predecessors, fields },
        signatures: []
    };
}

// A read that `confirms` runs goes to `Storage.read`, and the two stores this
// server ships hold that call to different standards. `MemoryStore` reads what
// the start facts give it and answers the empty set when they give nothing.
// `PostgresStore` builds SQL, and both of its builders call jinaga's
// `validateGiven` first (`src/postgres/specification-result-sql.ts`,
// `src/postgres/specification-sql.ts`), which throws when a start fact's type
// differs from the given it binds. So a `confirms` that pins a key under a
// label of another type answers false on one store and throws on the other,
// and only a store that validates shows the difference.
describe("confirms over a store that validates its givens", () => {
    const group: FactReference = reference("Group", { id: 1 }, {});
    const document: FactReference = reference("Document", { id: 10 }, { group: [group] });
    const comment: FactReference = reference("Comment", { id: 21 }, { doc: [document] });
    const note: FactReference = reference("Note", { id: 30 }, { doc: [document] });

    // `(g: Group) { d: Document [ d->group = g ] } => { doc = d, comments = { c: Comment [ c->doc = d ] } => c }`,
    // the shape of the `feeds-covered-by-different-rules` vector: one
    // descendant projects a `Document` and the other a `Comment`, so a key of
    // either type is held by one projected label and not by the other.
    const projectsTwoTypes: Specification = {
        given: [{ label: { name: "g", type: "Group" }, conditions: [] }],
        matches: [{
            unknown: { name: "d", type: "Document" },
            conditions: [{
                type: "path",
                rolesLeft: [{ name: "group", predecessorType: "Group" }],
                labelRight: "g",
                rolesRight: []
            }]
        }],
        projection: {
            type: "composite",
            components: [
                { type: "fact", name: "doc", label: "d" },
                {
                    type: "specification",
                    name: "comments",
                    matches: [{
                        unknown: { name: "c", type: "Comment" },
                        conditions: [{
                            type: "path",
                            rolesLeft: [{ name: "doc", predecessorType: "Document" }],
                            labelRight: "d",
                            rolesRight: []
                        }]
                    }],
                    projection: { type: "fact", label: "c" }
                }
            ]
        }
    };

    async function store(): Promise<Storage> {
        const memory = new MemoryStore();
        await memory.save([
            envelope("Group", { id: 1 }, {}),
            envelope("Document", { id: 10 }, { group: [group] }),
            envelope("Comment", { id: 21 }, { doc: [document] }),
            envelope("Note", { id: 30 }, { doc: [document] })
        ]);
        return new ValidatingStore(memory);
    }

    it("confirms a key under the projected label of its own type", async () => {
        // The `Comment` is bound by the child descendant's `c`. Reaching that
        // descendant means passing the root's `d`, which is a `Document`, so a
        // `confirms` that pins the key under `d` throws here before it ever
        // asks the question the `Comment` answers.
        expect(await confirms(await store(), projectsTwoTypes, [group], comment)).toBe(true);
    });

    it("confirms a key of the other projected type too", async () => {
        // The same read from the other side: the `Document` is bound by `d`,
        // and `c` is a `Comment`, so whichever label the key does not match is
        // the one that must not be read.
        expect(await confirms(await store(), projectsTwoTypes, [group], document)).toBe(true);
    });

    it("answers false for a key no projected label can hold", async () => {
        // `Note` is neither `d` nor `c`, so no solution binds it and the
        // answer is false. Reaching it must not take a read of the key under
        // either label.
        expect(await confirms(await store(), projectsTwoTypes, [group], note)).toBe(false);
    });
});

/**
 * `MemoryStore`, held to the standard `PostgresStore` holds a read to.
 *
 * Only `read` differs: it calls jinaga's `validateGiven` as both of the
 * Postgres query builders do, so a start fact whose type differs from the
 * given it binds throws here exactly as it would there. Everything else
 * delegates, so the rows are the in-memory store's own.
 */
class ValidatingStore implements Storage {
    constructor(private readonly inner: MemoryStore) { }

    read(start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
        validateGiven(start, specification);
        return this.inner.read(start, specification);
    }

    close(): Promise<void> {
        return this.inner.close();
    }

    save(envelopes: FactEnvelope[]): Promise<FactEnvelope[]> {
        return this.inner.save(envelopes);
    }

    feed(feed: Specification, start: FactReference[], bookmark: string): Promise<FactFeed> {
        return this.inner.feed(feed, start, bookmark);
    }

    whichExist(references: FactReference[]): Promise<FactReference[]> {
        return this.inner.whichExist(references);
    }

    load(references: FactReference[]): Promise<FactEnvelope[]> {
        return this.inner.load(references);
    }

    purge(purgeConditions: Specification[]): Promise<number> {
        return this.inner.purge(purgeConditions);
    }

    purgeDescendants(purgeRoot: FactReference, triggers: FactReference[]): Promise<number> {
        return this.inner.purgeDescendants(purgeRoot, triggers);
    }

    loadBookmark(feed: string): Promise<string> {
        return this.inner.loadBookmark(feed);
    }

    saveBookmark(feed: string, bookmark: string): Promise<void> {
        return this.inner.saveBookmark(feed, bookmark);
    }

    getMruDate(specificationHash: string): Promise<Date | null> {
        return this.inner.getMruDate(specificationHash);
    }

    setMruDate(specificationHash: string, mruDate: Date): Promise<void> {
        return this.inner.setMruDate(specificationHash, mruDate);
    }
}
