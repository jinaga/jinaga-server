import { FactEnvelope, FactReference, MemoryStore, PredecessorCollection, Specification, computeHash } from "jinaga";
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
// What still drives `confirms` is `test/content/contentVectorsSpec.ts`: its
// `VectorPolicy.distributes` calls it for every read of every content vector
// that file decides. What is lost is the per-read answer, which named the step
// a disagreement was at.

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
