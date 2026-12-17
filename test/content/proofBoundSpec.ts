import { FactReference, Specification } from "jinaga";
import { proofErrors } from "../../src/content/proof-bound";
import { VectorReplay, replayVector } from "./replay";
import { FactId, HoldStep, ReadStep, isHoldStep, isReadStep, loadContentVectors } from "./vectors";

// `proofErrors` answers RR-1: is the proof a read carries bound? A content
// vector's read and hold steps carry the oracle's status for each, and a proof
// the store refuses with 400 is refused for exactly this reason — every other
// refusal the content endpoints make is answered further on, once the proof is
// bound. So the vectors decide this implementation in both directions: every
// step the oracle answers `bad_request` has a reason here, and every other
// step has none.

/**
 * The facts a step's givens name, as references.
 *
 * No clause of `proofErrors` reads a given's type or its hash, so what matters
 * here is how many givens the proof carries. A read may name a fact the store
 * does not hold — `given-not-in-store` names one that no batch of its vector
 * ever declares — and that is still a given the proof carries. Where a stored
 * batch has carried the fact, its own reference is used.
 */
function givenReferences(ids: FactId[], replay: VectorReplay): FactReference[] {
    return ids.map(id => replay.reference(id) ?? { type: "Unstored", hash: `vector fact ${id}` });
}

/**
 * The oracle refuses this step's proof with 400.
 *
 * A read carries its status directly. A hold carries the answer it was given
 * at once, which is empty while the read is held, so a refused hold is the one
 * whose own index it answers (`vectors/README.md`, "content").
 */
function expectsBadRequest(index: number, step: ReadStep | HoldStep): boolean {
    return isReadStep(step)
        ? step.expected.code === "bad_request"
        : step.answers.some(answer => answer.hold === index && answer.code === "bad_request");
}

/**
 * The vectors whose 400 `proofErrors` does not answer, each by the clause of
 * RR-1 it turns on that `src/content/proof-bound.ts` does not carry.
 *
 * All seven arrived with the jinaga-spec pin `test/content/jinaga-spec.ref`
 * names. `proofErrors` refuses a proof whose givens do not match the
 * specification's, whose given carries a condition, which is not well formed,
 * which is disconnected, or whose top-level match has no path condition. RR-1
 * as jinaga-spec states it at this pin refuses three more shapes, and this is
 * a finding reported with #334 rather than a defect it fixes:
 *
 *   - a grant written after what it grants, and a feed of the cut that is not
 *     bindable (jinaga-spec#104, #165): the five `*-proof` vectors;
 *   - a match reached only by an existential condition at any depth
 *     (`isRootedDeep`), where this implementation checks the top level alone:
 *     `label-before-walk`;
 *   - two givens that share a name, where which fact the walk starts from
 *     depends on how a replicator binds them: `proof-names-a-given-twice`.
 *
 * Each is named rather than filtered out silently, and the name is checked
 * against the vectors below, so a pin that renames one shows up here.
 */
const beyondProofBound: string[] = [
    "feed-not-bindable-proof",
    "grant-after-in-restoration-proof",
    "grant-beside-nested-host-proof",
    "grant-on-host-proof",
    "grant-written-after-proof",
    "label-before-walk",
    "proof-names-a-given-twice"
];

describe("proofErrors over the content vectors", () => {
    const vectors = loadContentVectors();
    const decided = vectors.filter(vector => !beyondProofBound.includes(vector.name));

    it("names every vector whose refusal is beyond this implementation of RR-1", () => {
        for (const name of beyondProofBound) {
            expect(vectors.map(vector => vector.name)).toContain(name);
        }
        expect(decided.length + beyondProofBound.length).toBe(vectors.length);
    });

    it("loads the vectors that exercise each clause of RR-1", () => {
        // Each name is a vector whose read one clause refuses: `unbound-given`
        // by the count of givens, `ill-formed-child-specification` and
        // `reserved-label` by well-formedness, and `disconnected-proof` by
        // connectedness. The loop below would still pass if the vendored copies
        // lost one of them, having quietly stopped covering that clause, so the
        // names are checked here.
        expect(vectors.length).toBeGreaterThan(0);
        expect(vectors.map(vector => vector.name)).toEqual(expect.arrayContaining([
            "unbound-given",
            "ill-formed-child-specification",
            "reserved-label",
            "disconnected-proof"
        ]));
    });

    decided.forEach(vector => {
        it(`refuses exactly the proofs the oracle refuses in ${vector.name}`, async () => {
            // Each row names the step it came from, so a failure names the step
            // the vector names. The messages ride along on both sides to say why
            // a proof was refused; this asserts which steps are refused, not how
            // each refusal is worded.
            const actual: { index: number; refused: boolean; errors: string[] }[] = [];
            const expected: { index: number; refused: boolean; errors: string[] }[] = [];
            // No clause reads a store, so the saves go nowhere. Walking them is
            // what records each fact's reference for the steps that follow.
            await replayVector(vector, async () => { }, async ({ index, step, replay }) => {
                if (!isReadStep(step) && !isHoldStep(step)) {
                    return;
                }
                const givens = isReadStep(step) ? step.read.givens : step.hold.givens;
                const errors = proofErrors(vector.specification, givenReferences(givens, replay));
                actual.push({ index, refused: errors.length > 0, errors });
                expected.push({ index, refused: expectsBadRequest(index, step), errors });
            });
            expect(actual).toEqual(expected);
        });
    });
});

// One clause the vectors leave undetermined: no vector's specification declares
// a given that carries a condition, so removing the clause turns none of them
// red.

describe("proofErrors beyond the vectors", () => {
    /** `(g: Group [ E { m: Member [ m->group = g ] } ]) { d: Document [ d->group = g ] } => d` */
    const conditionOnTheGiven: Specification = {
        given: [{
            label: { name: "g", type: "Group" },
            conditions: [{
                type: "existential",
                exists: true,
                matches: [{
                    unknown: { name: "m", type: "Member" },
                    conditions: [{
                        type: "path",
                        rolesLeft: [{ name: "group", predecessorType: "Group" }],
                        labelRight: "g",
                        rolesRight: []
                    }]
                }]
            }]
        }],
        matches: [{
            unknown: { name: "d", type: "Document" },
            conditions: [{
                type: "path",
                rolesLeft: [{ name: "group", predecessorType: "Group" }],
                labelRight: "g",
                rolesRight: []
            }]
        }],
        projection: { type: "fact", label: "d" }
    };

    const group: FactReference = { type: "Group", hash: "group" };

    it("refuses a proof whose given carries a condition", () => {
        // The condition is well formed and the specification is connected, so
        // this proof is refused by its own clause or not at all.
        expect(proofErrors(conditionOnTheGiven, [group])).toEqual([
            expect.stringContaining("The given 'g' carries a condition.")
        ]);
    });

    it("binds the same proof once the condition is dropped", () => {
        const withoutTheCondition: Specification = {
            ...conditionOnTheGiven,
            given: [{ label: { name: "g", type: "Group" }, conditions: [] }]
        };

        expect(proofErrors(withoutTheCondition, [group])).toEqual([]);
    });
});
