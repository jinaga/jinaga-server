import { FactReference, Label } from "jinaga";

/**
 * Whether `reference` can be the fact bound to `label`: a label holds facts of
 * its declared type and of no other (`Graph.has`).
 *
 * One statement of that rule, for every party that binds a fact to a label.
 * The content read asks it of each given a proof holds and of the key before
 * it pins the key under a label (`givensHeld` and `bindsResult` in
 * `src/content/proof-confirms.ts`), and the router asks it of the start facts a
 * request's declaration supplies (`selectStart` in `src/http/router.ts`). Each
 * of those compared the two types itself before, and a reader had no way to
 * tell whether the copies still agreed: the stored dependent the
 * constitution's Article 2 names.
 *
 * Stating it twice is what let a mistyped reference through. `Storage.read` is
 * entitled to refuse a start fact whose type differs from the given it binds,
 * which `PostgresStore` does (`validateGiven`, from both of its query builders)
 * and `MemoryStore` does not, so an unchecked reference answered on one store
 * and threw on the other, and the route that held no check of its own reported
 * the throw as a server error.
 *
 * A `FactReference` carries its own type, so this needs no store.
 */
export function holdsLabel(reference: FactReference, label: Label): boolean {
    return reference.type === label.type;
}
