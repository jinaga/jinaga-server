import { FactEnvelope, FactReference, MemoryStore, PredecessorCollection, Specification, computeHash } from "jinaga";
import { confirms } from "../../src/content/proof-confirms";
import { replayVector } from "./replay";
import { ReadStep, isReadStep, loadContentVectors } from "./vectors";

// `confirms` answers RR-4: does the proof a read carries yield the content
// fact? jinaga-spec proves it equal to `Proof.yields` on every bound proof
// (`confirms_eq_yields`), and every content vector's read step carries that
// oracle's answer in `yields`. So the vectors decide this implementation.
//
// A step whose expected code is `bad_request` is refused by RR-1 before a read
// reaches `confirms`, and `yields` is not defined for it (`vectors/README.md`,
// "content").

describe("confirms over Storage", () => {
    const vectors = loadContentVectors();

    it("loads the content vectors the oracle answers for", () => {
        // Guards the loop below against silently checking nothing, which is
        // what a mis-joined vector path would otherwise do.
        expect(vectors.length).toBeGreaterThan(0);
        expect(vectors.some(vector => vector.name === "pinned-match-keeps-conditions")).toBe(true);
    });

    vectors.forEach(vector => {
        it(`agrees with the oracle on every read of ${vector.name}`, async () => {
            const store = new MemoryStore();
            const checked: { index: number; expected: boolean; actual: boolean }[] = [];
            await replayVector(vector, envelopes => store.save(envelopes), async ({ index, step, replay }) => {
                if (!isReadStep(step) || step.expected.code === "bad_request") {
                    return;
                }
                const read = (step as ReadStep).read;
                const key = replay.reference(read.key);
                const givens = read.givens.map(id => replay.reference(id));
                // A read may name a key or a given the store does not hold, as
                // `fact-missing` and `given-not-in-store` do. Nothing the
                // specification can bind is that fact, so the proof does not
                // yield it.
                const actual = key === undefined || givens.some(given => given === undefined)
                    ? false
                    : await confirms(store, vector.specification, givens as FactReference[], key);
                checked.push({ index, expected: step.yields, actual });
            });
            expect(checked.map(({ index, actual }) => ({ index, yields: actual })))
                .toEqual(checked.map(({ index, expected }) => ({ index, yields: expected })));
        });
    });
});

// Two properties the vectors leave undetermined. Each was found by removing the
// code it covers and watching all 35 vectors stay green.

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
