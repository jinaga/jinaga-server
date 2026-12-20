import { FactReference, Specification, boundErrors } from "jinaga";

// The replicator's check that a content read's proof is bound (RR-1).
//
// A read carries a proof: a specification and the givens to run it with. A
// proof the replicator cannot reason about is refused with 400 before anything
// is read from the store, because the theorems the later checks rest on —
// `confirms_eq_yields` for RR-4 among them — are stated for a bound proof.
//
// Which proofs those are is jinaga-spec's `Proof.bound`
// (`JinagaSpec/Content.lean`), and jinaga decides it in `boundErrors`, which
// jinaga-spec's own content vectors hold that library to. This module calls it rather than restating any
// of its clauses, so the question is answered once (Constitution, Article 4)
// and this replicator cannot lag the rule as the spec grows. An earlier port
// of four of those clauses did lag it: the clauses jinaga-spec added after
// c71a0686555e49437b8e2fab110070e16574b52e left seven content vectors expecting
// 400 and getting 403 (#352).
//
// This answers for a specification from any source. The read endpoint parses
// its proof's text with `SpecificationParser`, which already refuses a
// duplicate name and a disconnected specification as it reads; the conformance
// vectors carry specifications as JSON that no parser has seen.

/**
 * Why this proof is not bound, one message per clause that fails, or an empty
 * array when it is bound (`Proof.bound`).
 *
 * The read endpoint answers 400 (`read_badRequest`) for a non-empty result. No
 * clause reads a given's type or its hash, and none reads the store: an
 * unbound proof is refused for its own shape, before the question of which
 * facts exist arises. So only the count of the givens is passed on.
 *
 * @param specification The specification the proof proves with.
 * @param givens The facts the proof binds its specification's givens to, positionally.
 */
export function proofErrors(specification: Specification, givens: FactReference[]): string[] {
    return boundErrors(specification, givens.length);
}
