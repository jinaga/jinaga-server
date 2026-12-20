import { Specification, dehydrateReference, getAllFactTypes, getAllRoles, pinLabel } from "jinaga";
import { descendants, pinnedSpecification, projectedLabels } from "../../src/content/proof-confirms";
import { addFactType, addRole, emptyFactTypeMap, emptyRoleMap, getFactTypeId } from "../../src/postgres/maps";
import { resultSqlFromSpecification } from "../../src/postgres/specification-result-sql";
import { loadContentVectors } from "./vectors";

// `npm run integration` runs the vectors against PostgresStore, and it is not
// part of the merge gate: it needs Docker and a database. This spec covers the
// part of that run that needs neither — that `specification-result-sql.ts`,
// which `PostgresStore.read` builds its query with, accepts every
// specification `confirms` reads.
//
// The pinned specification is the shape to worry about. Its last given is the
// reserved `__f`, its pinned match carries a path condition with no roles on
// either side — two bound facts compared for identity — and `reorderInverse`
// has moved the matches to start from the pin. A builder that refused any of
// that would answer 500 on Postgres while the MemoryStore run stayed green.
//
// This says nothing about whether the SQL returns the right rows. Only the
// Postgres run answers that.

/**
 * The one vector whose specification the query builder refuses rather than
 * answers.
 *
 * `type-mismatch` compares an `Office` with a `Company` in a negative
 * condition. jinaga.js's skeleton throws on it, no rule has its canonical
 * form, and the read is refused before `confirms` is reached, so the builder
 * is never asked for this query in production. Asked for it here, it throws
 * ("Type mismatch: Office is compared to Company") rather than reporting the
 * specification unsatisfiable, which is a finding reported with #334 rather
 * than a defect it fixes.
 */
const illTyped: string[] = ["type-mismatch"];

describe("the SQL of a confirmation read", () => {
    const vectors = loadContentVectors();
    const typed = vectors.filter(vector => !illTyped.includes(vector.name));

    it("loads the content vectors", () => {
        expect(vectors.length).toBeGreaterThan(0);
        for (const name of illTyped) {
            expect(vectors.map(vector => vector.name)).toContain(name);
        }
        expect(typed.length + illTyped.length).toBe(vectors.length);
    });

    typed.forEach(vector => {
        it(`builds a query for every read of ${vector.name}`, () => {
            const built = confirmationSpecifications(vector.specification).map(specification => {
                const sql = buildSql(specification);
                return { labels: specification.given.map(g => g.label.name), satisfiable: sql !== undefined };
            });

            // Every vector's specification projects something, so there is at
            // least one read to build.
            expect(built.length).toBeGreaterThan(0);
            expect(built.filter(b => !b.satisfiable)).toEqual([]);
        });
    });

    it("pins the reserved label as the last given of a pinned read", () => {
        const vector = vectors.find(v => v.name === "pinned-match-keeps-conditions");
        if (vector === undefined) {
            throw new Error("The vector pinned-match-keeps-conditions is not loaded.");
        }
        const specifications = confirmationSpecifications(vector.specification);

        // One descendant, one projected label, and that label is the unknown
        // `d`, so the one read is pinned.
        expect(specifications.map(s => s.given.map(g => g.label.name)))
            .toEqual([["g", pinLabel]]);
    });
});

/**
 * Every specification a `confirms` of this proof reads: the pinned one for a
 * projected unknown, and the descendant itself for a projected given.
 */
function confirmationSpecifications(specification: Specification): Specification[] {
    return descendants(specification).flatMap(d =>
        projectedLabels(d.projection).map(label => {
            const match = d.matches.find(m => m.unknown.name === label);
            return match === undefined ? d : pinnedSpecification(d, match.unknown);
        }));
}

/**
 * The query `PostgresStore.read` would build, or undefined when the builder
 * reports the specification unsatisfiable.
 *
 * The fact type and role maps are built from the specification itself, as
 * `test/postgres/postgresReadSpec.ts` does, so every type and role the query
 * needs has an id.
 */
function buildSql(specification: Specification) {
    const factTypes = getAllFactTypes(specification).reduce(
        (f, factType, i) => addFactType(f, factType, i + 1),
        emptyFactTypeMap());
    const roleMap = getAllRoles(specification).reduce(
        (r, role, i) => {
            const factTypeId = getFactTypeId(factTypes, role.successorType);
            return factTypeId ? addRole(r, factTypeId, role.name, i + 1) : r;
        },
        emptyRoleMap());
    const start = specification.given.map(given => dehydrateReference({ type: given.label.type, id: given.label.name }));
    return resultSqlFromSpecification(start, specification, factTypes, roleMap, "public");
}
