import { Match, Projection, Specification } from "jinaga";

/**
 * The structural check `POST /read` applies to a specification before it asks
 * the distribution rules about it (issue #321).
 *
 * `canDistributeToAll` is asked about the feeds a specification builds, and a
 * projection can name a fact that no feed delivers: a given, a label the
 * matches equate with a given (`x = d`), or one reached by walking to a
 * predecessor. Reading such a specification returned the fact without asking
 * any rule, so a caller who knew a hash read that fact and its predecessors.
 *
 * jinaga-spec states the check that closes this and proves that what remains
 * is bound to a label that is not an input, or an ancestor of such a fact
 * (`Replicator.readFacts` in `JinagaSpec/FactRead.lean`, theorem
 * `readFacts_authorized`).
 *
 * Ported from jinaga-spec at commit
 * 49268c49bc0a74f0296e59713f3c3efba8e94641:
 *
 * - `projectsOutputs` and `reaches` from `ports/typescript/fact-read.ts`,
 * - `isInput`, `equalities` and `closure` from `ports/typescript/canonical.ts`,
 * - `descendants` and `projectedLabels` from `ports/typescript/well-formed.ts`.
 *
 * The port is line for line, so that a vector jinaga-spec proves and this
 * server answers differently is a disagreement to resolve against the spec
 * rather than a variant invented here. It reads the `Specification` alone and
 * no store, so a refusal it causes is the same for every reader and reveals
 * nothing about what this replica holds.
 */

/** A pair of labels an equality joins. */
type Pairs = [string, string][];

/**
 * The equalities the level's matches state: `x = y`, a path condition on the
 * unknown `x` with no roles on either side (`equalities`).
 */
function equalities(matches: Match[]): Pairs {
    return matches.flatMap(m => m.conditions.flatMap(c =>
        c.type === "path" && c.rolesLeft.length === 0 && c.rolesRight.length === 0
            ? [[m.unknown.name, c.labelRight] as [string, string]]
            : []));
}

/**
 * One step of the closure: the labels, and every label an equality joins to
 * one of them (`linked`).
 */
function linked(eqs: Pairs, xs: string[]): string[] {
    return [...xs, ...eqs.flatMap(([a, b]) => xs.includes(a) ? [b] : xs.includes(b) ? [a] : [])];
}

/**
 * The labels the equalities join to `x`: one step for each equality, and one
 * more (`closure`).
 */
function closure(eqs: Pairs, x: string): string[] {
    let xs = [x];
    for (let i = 0; i < eqs.length + 1; i++) {
        xs = linked(eqs, xs);
    }
    return xs;
}

/**
 * The label is an input of the specification: a given, or an unknown its own
 * matches equate with one (`x = d`, directly or through other unknowns), in
 * either order of its conditions (`Specification.isInput`).
 */
export function isInput(s: Specification, l: string): boolean {
    return closure(equalities(s.matches), l).some(x => s.given.some(g => g.label.name === x));
}

/**
 * The labels a projection names as a fact, a field, a hash or a time. A child
 * specification names none of its own here; `descendants` visits it
 * (`projectedLabels`).
 */
function projectedLabels(projection: Projection): string[] {
    return projection.type === "composite"
        ? projection.components.flatMap(c => c.type === "specification" ? [] : [c.label])
        : [projection.label];
}

/**
 * A specification and its child specifications at every depth, each as a
 * specification: the same givens, and the parent's matches followed by its own
 * (`Specification.descendants`).
 */
function descendants(specification: Specification): Specification[] {
    const children = specification.projection.type === "composite"
        ? specification.projection.components
        : [];
    return [specification, ...children.flatMap(c => c.type !== "specification" ? [] :
        descendants({
            given: specification.given,
            matches: [...specification.matches, ...c.matches],
            projection: c.projection
        }))];
}

/**
 * One of `m`'s own path conditions is `m->roles = l`, walking nothing from
 * `l`: on every solution, `l`'s fact is `m`'s or an ancestor of it
 * (`Specification.reaches`).
 */
export function reaches(d: Specification, m: string, l: string): boolean {
    return d.matches.some(mt => mt.unknown.name === m && mt.conditions.some(c =>
        c.type === "path" && c.labelRight === l && c.rolesRight.length === 0));
}

/**
 * Every projected label, at every depth, names a fact that is not an input,
 * or is reached from a projected label of the same descendant that does
 * (`Specification.projectsOutputs`).
 */
export function projectsOutputs(s: Specification): boolean {
    return descendants(s).every(d => {
        const labels = projectedLabels(d.projection);
        return labels.every(l => !isInput(d, l) || labels.some(m => !isInput(d, m) && reaches(d, m, l)));
    });
}
