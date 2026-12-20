import {
    CompositeProjection,
    FactReference,
    Label,
    Match,
    PathCondition,
    Projection,
    Specification,
    Storage,
    factReferenceEquals,
    pinLabel,
    reorderInverse
} from "jinaga";

// The replicator's check that a read's proof yields the content fact (RR-4),
// ported from jinaga-spec's `Proof.confirms` (`JinagaSpec/Content.lean`;
// reference port `ports/typescript/content-proof.ts`) at jinaga-spec
// c71a0686555e49437b8e2fab110070e16574b52e.
//
// For each specification and child specification of the proof, with every
// given held, and each label it projects: bind the label to the content fact
// and ask whether a solution exists. A label that is a given is bound already,
// so the given must be the fact, and any solution of the matches will do. A
// label that is an unknown is pinned to the fact (`l = __f`, keeping its
// match's own conditions) and the matches are reordered to start at the pin, so
// the read walks from the content fact to the givens rather than from the
// givens to every result.
//
// jinaga-spec proves this equal to `Proof.yields` — whether some result of the
// specification names the fact — on every bound proof (`confirms_eq_yields`).
// A caller establishes boundedness first (RR-1); `confirms`, like Lean's
// `Specification`, does not read conditions on a given.
//
// The reference port evaluates against an in-memory graph. This one evaluates
// through `Storage.read`, so `MemoryStore` and `PostgresStore` answer with the
// same code, and on Postgres the pinned specification goes through
// `specification-sql.ts`.

/** `l = __f`: the pinned label is the new fact itself. */
const pinCondition: PathCondition = {
    type: "path",
    rolesLeft: [],
    labelRight: pinLabel,
    rolesRight: []
};

/**
 * A specification and its child specifications at every depth, each as a
 * specification of its own: the same givens, and the parent's matches followed
 * by its own (`Specification.descendants`).
 */
export function descendants(specification: Specification): Specification[] {
    const components = specification.projection.type === "composite"
        ? (specification.projection as CompositeProjection).components
        : [];
    return [
        specification,
        ...components.flatMap(component => component.type !== "specification" ? [] :
            descendants({
                given: specification.given,
                matches: [...specification.matches, ...component.matches],
                projection: component.projection
            }))
    ];
}

/**
 * The labels the projection names directly. A child specification projects its
 * own labels, and `descendants` reaches it as a specification of its own, so it
 * contributes none here.
 */
export function projectedLabels(projection: Projection): string[] {
    return projection.type === "composite"
        ? projection.components.flatMap(c => c.type === "specification" ? [] : [c.label])
        : [projection.label];
}

/** `matches`, with the match whose unknown is `l` pinned to the new fact; it keeps its own conditions. */
function pinUnknown(l: string, matches: Match[]): Match[] {
    return matches.map(match => match.unknown.name === l
        ? { unknown: match.unknown, conditions: [pinCondition, ...match.conditions] }
        : match);
}

/** `d`, with the unknown `u` pinned to the new fact, given as `pinLabel`, and projected. */
function pinResult(d: Specification, u: Label): Specification {
    return {
        given: [...d.given, { label: { name: pinLabel, type: u.type }, conditions: [] }],
        matches: pinUnknown(u.name, d.matches),
        projection: { type: "fact", label: u.name }
    };
}

/**
 * The specification a read runs to ask whether some solution of `d` binds the
 * unknown `u` to the new fact: `u` pinned to the fact, and the matches
 * reordered to start at the pin so the read walks up from it.
 *
 * Its givens are `d`'s followed by `pinLabel`, so it is read from
 * `[...givens, key]`. The pin label starts with the prefix the parser reserves,
 * so no declared label collides with it, and for the same reason this
 * specification is not one to pass through the parser or
 * `validateSpecification`.
 */
export function pinnedSpecification(d: Specification, u: Label): Specification {
    return reorderInverse(pinResult(d, u));
}

/**
 * Whether `reference` can be the fact a solution binds `label` to: a label
 * holds facts of its declared type and of no other (`Graph.has`).
 *
 * Both of the places a reference meets a label go through this. `givensHeld`
 * asks it of each given, and `bindsResult` asks it of the key before it pins
 * the key under a label, so a mistyped reference answers false by the same
 * rule wherever it arrives. Stating it twice is what let the key through
 * unchecked: `Storage.read` is entitled to refuse a start fact whose type
 * differs from the given it binds, which `PostgresStore` does
 * (`validateGiven`, from both of its query builders) and `MemoryStore` does
 * not, so an unchecked key answered false on one store and threw on the other.
 */
function holdsLabel(reference: FactReference, label: Label): boolean {
    return reference.type === label.type;
}

/**
 * Every given of `d` is bound to a fact the store holds, of the label's
 * declared type (`Graph.has`).
 *
 * The reference port reads the type out of the graph. A `FactReference`
 * carries its own type, so the type is compared here and `whichExist` answers
 * for the hash. A proof with fewer givens than the specification declares
 * leaves a label unbound, and that is false rather than an error, so a caller
 * that has not run the RR-1 check gets no exception out of this.
 */
async function givensHeld(storage: Storage, d: Specification, givens: FactReference[]): Promise<boolean> {
    if (d.given.length > givens.length) {
        return false;
    }
    const references = d.given.map((g, i) => ({ label: g.label, reference: givens[i] }));
    if (references.some(({ label, reference }) => !holdsLabel(reference, label))) {
        return false;
    }
    if (references.length === 0) {
        return true;
    }
    const existing = await storage.whichExist(references.map(r => r.reference));
    return references.every(({ reference }) => existing.some(factReferenceEquals(reference)));
}

/**
 * Some solution of `d`'s matches, from the givens, binds the label `l` to
 * `key` (`Specification.bindsResult`).
 *
 * A label of another type than the key holds no solution that binds it, so the
 * answer is false and no read is taken. The reference port reads the type out
 * of the graph, where a fact under a label of the wrong type simply yields
 * nothing; here the key would be pinned as a given of the label's type, and
 * `Storage.read` may refuse that start rather than answer it.
 */
async function bindsResult(
    storage: Storage,
    d: Specification,
    givens: FactReference[],
    key: FactReference,
    l: string
): Promise<boolean> {
    const start = givens.slice(0, d.given.length);
    const match = d.matches.find(m => m.unknown.name === l);
    if (match !== undefined) {
        if (!holdsLabel(key, match.unknown)) {
            return false;
        }
        const results = await storage.read([...start, key], pinnedSpecification(d, match.unknown));
        return results.length > 0;
    }
    // The matches do not bind `l`, so it is bound as a given, positionally.
    const index = d.given.findIndex(g => g.label.name === l);
    if (index < 0 || !factReferenceEquals(start[index])(key)) {
        return false;
    }
    const results = await storage.read(start, d);
    return results.length > 0;
}

/**
 * Some descendant of the proof's specification, with every given held, has a
 * projected label that some solution binds to `key` (`Proof.confirms`).
 *
 * Equal to "running the specification with these givens yields `key`" on a
 * bound proof, which RR-1 establishes before a read reaches here.
 */
export async function confirms(
    storage: Storage,
    specification: Specification,
    givens: FactReference[],
    key: FactReference
): Promise<boolean> {
    for (const d of descendants(specification)) {
        if (!await givensHeld(storage, d, givens)) {
            continue;
        }
        for (const l of projectedLabels(d.projection)) {
            if (await bindsResult(storage, d, givens, key, l)) {
                return true;
            }
        }
    }
    return false;
}
