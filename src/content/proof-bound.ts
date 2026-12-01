import {
    DisconnectedSpecificationError,
    FactReference,
    Specification,
    detectDisconnectedSpecification,
    wellFormedErrors
} from "jinaga";

// The replicator's check that a content read's proof is bound (RR-1), from
// jinaga-spec's `Proof.bound` (`JinagaSpec/Content.lean`; reference port
// `ports/typescript/content-store.ts`) at jinaga-spec
// c71a0686555e49437b8e2fab110070e16574b52e.
//
// A read carries a proof: a specification and the givens to run it with. A
// proof the replicator cannot reason about is refused with 400 before anything
// is read from the store, because the theorems the later checks rest on —
// `confirms_eq_yields` for RR-4 among them — are stated for a bound proof.
// Four conditions make one:
//
// 1. the proof carries as many givens as the specification declares, so every
//    given label is bound;
// 2. no given carries a condition, because no theorem covers one;
// 3. the specification and every child specification are well formed;
// 4. the specification is connected.
//
// Clause 4 was decided on jinaga/jinaga-server#261 on 2026-11-30 and adopted
// by jinaga-spec in jinaga/jinaga-spec#76, which made `Proof.bound` require
// `isConnectedDeep` and set the vector `disconnected-proof` to expect 400.
//
// "Well formed" and "connected" are each decided once, in jinaga:
// `wellFormedErrors` is the function jinaga.js holds to jinaga-spec's
// well-formedness vectors, and `detectDisconnectedSpecification` decides
// `ConnectedDescendants`. This module calls them rather than restating either
// decision, so neither can drift from the one that governs `buildFeeds` and
// the parser.
//
// This answers for a specification from any source. The read endpoint parses
// its proof's text with `SpecificationParser`, which already refuses a
// duplicate name and a disconnected specification as it reads; the conformance
// vectors carry specifications as JSON that no parser has seen.

/** The proof carries as many givens as the specification declares. */
function givenCountErrors(specification: Specification, givens: FactReference[]): string[] {
    if (givens.length === specification.given.length) {
        return [];
    }
    return [
        `The proof carries ${givens.length} given${givens.length === 1 ? "" : "s"}, ` +
        `but the specification declares ${specification.given.length}.`
    ];
}

/**
 * A condition on a given, named for a message.
 *
 * `wellFormedErrors` reads the matches nested in a given's condition, so an
 * ill-formed one is reported by clause 3. This clause refuses the condition
 * itself, however well formed it is.
 */
function givenConditionErrors(specification: Specification): string[] {
    return specification.given
        .filter(given => given.conditions.length > 0)
        .map(given =>
            `The given '${given.label.name}' carries a condition. ` +
            `A proof's givens are facts, so a condition on one is not covered.`);
}

/** The message `detectDisconnectedSpecification` refuses with, or none. */
function connectednessErrors(specification: Specification): string[] {
    try {
        detectDisconnectedSpecification(specification);
        return [];
    }
    catch (error) {
        if (error instanceof DisconnectedSpecificationError) {
            return [error.message];
        }
        // Not a refusal of the specification. Report it as what it is rather
        // than as a 400 that names the wrong cause.
        throw error;
    }
}

/**
 * Why this proof is not bound, one message per clause that fails, or an empty
 * array when it is bound (`Proof.bound`).
 *
 * The read endpoint answers 400 (`read_badRequest`) for a non-empty result. No
 * clause reads a given's type or its hash, and none reads the store: an
 * unbound proof is refused for its own shape, before the question of which
 * facts exist arises.
 *
 * @param specification The specification the proof proves with.
 * @param givens The facts the proof binds its specification's givens to, positionally.
 */
export function proofErrors(specification: Specification, givens: FactReference[]): string[] {
    return [
        ...givenCountErrors(specification, givens),
        ...givenConditionErrors(specification),
        ...wellFormedErrors(specification),
        ...connectednessErrors(specification)
    ];
}
