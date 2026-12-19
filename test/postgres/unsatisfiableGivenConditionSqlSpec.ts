import { dehydrateReference, FactReference, getAllFactTypes, getAllRoles, Specification, SpecificationParser } from "jinaga";
import { addFactType, addRole, emptyFactTypeMap, emptyRoleMap, FactTypeMap, getFactTypeId, getRoleId, RoleMap } from "../../src/postgres/maps";
import { resultSqlFromSpecification } from "../../src/postgres/specification-result-sql";
import { sqlFromFeed } from "../../src/postgres/specification-sql";

// Issue #331. A condition on a given whose fact type or role the store has
// never seen builds an unsatisfiable description, and the two builders read
// that differently. Dropping it is right for a NEGATIVE condition -- no fact
// exists to contradict it, so it holds of every tuple -- and wrong for a
// POSITIVE one -- no fact exists to satisfy it, so it holds of none. The read
// builder answered no results for the positive case; the feed builder dropped
// the condition and answered every tuple the filter should have held back, so
// one specification meant two things depending on which fact types the store
// happened to hold.

const site = dehydrateReference({ type: "Site", identifier: "TestSite" });

function parseSpecification(input: string) {
    const parser = new SpecificationParser(input);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

// The store's maps hold a type and a role only once a fact of that type has
// been written. `omitVerified` is the window this issue names: the store has
// never held a verification, so neither the type nor the role it walks is
// known.
function mapsFor(specification: Specification, omitVerified: boolean): { factTypes: FactTypeMap, roleMap: RoleMap } {
    const known = (type: string) => !(omitVerified && type === "Site.Verified");
    const factTypes = getAllFactTypes(specification)
        .filter(known)
        .reduce((f, factType, i) => addFactType(f, factType, i + 1), emptyFactTypeMap());
    const roleMap = getAllRoles(specification)
        .filter(role => known(role.successorType))
        .reduce((r, role, i) => addRole(r, getFactTypeId(factTypes, role.successorType)!, role.name, i + 1), emptyRoleMap());
    return { factTypes, roleMap };
}

function typeId(factTypes: FactTypeMap, type: string): number {
    const id = getFactTypeId(factTypes, type);
    if (!id) {
        throw new Error(`Unknown fact type ${type}`);
    }
    return id;
}

function roleId(factTypes: FactTypeMap, roleMap: RoleMap, type: string, role: string): number {
    const id = getRoleId(roleMap, typeId(factTypes, type), role);
    if (!id) {
        throw new Error(`Unknown role ${role} of ${type}`);
    }
    return id;
}

// The specification of the issue's reproduction: posts of a site, qualified by
// a condition on the site itself.
function postsOfQualifiedSite(exists: string) {
    return `
        (site: Site [
            ${exists} {
                v: Site.Verified [
                    v->site: Site = site
                ]
            }
        ]) {
            post: Post [
                post->site: Site = site
            ]
        } => post
    `;
}

// `buildFeeds` lifts a positive condition on a given into a top-level match
// and keeps a negative one as a condition on a match, so neither shape reaches
// `sqlFromFeed` through that route. `PostgresStore.feed` implements
// `Storage.feed`, whose argument is whatever specification its caller hands
// it, and the integration test
// `integration-test/jinaga-test/feed-high-water.test.js` calls it with one
// that carries its given's conditions. So the specification goes to
// `sqlFromFeed` as written.
function feedQueryFor(exists: string, omitVerified: boolean) {
    const specification = parseSpecification(postsOfQualifiedSite(exists));
    const maps = mapsFor(specification, omitVerified);
    const start: FactReference[] = specification.given.map(() => site);
    return { query: sqlFromFeed(specification, start, "public", "", 100, maps.factTypes, maps.roleMap), ...maps };
}

function readQueryFor(exists: string, omitVerified: boolean) {
    const specification = parseSpecification(postsOfQualifiedSite(exists));
    const maps = mapsFor(specification, omitVerified);
    const start: FactReference[] = specification.given.map(() => site);
    const composer = resultSqlFromSpecification(start, specification, maps.factTypes, maps.roleMap, "public");
    return { composer, ...maps };
}

const feedWithoutCondition =
    `SELECT f2.hash as hash2, sort(array[f2.fact_id], 'desc') as bookmark ` +
    `FROM public.fact f1 ` +
    `JOIN public.edge e1 ON e1.predecessor_fact_id = f1.fact_id AND e1.role_id = $3 ` +
    `JOIN public.fact f2 ON f2.fact_id = e1.successor_fact_id ` +
    `WHERE f1.fact_type_id = $1 AND f1.hash = $2 ` +
    `AND sort(array[f2.fact_id], 'desc') > $4 ORDER BY bookmark ASC LIMIT $5`;

function feedWithCondition(negated: boolean) {
    return `SELECT f2.hash as hash2, sort(array[f2.fact_id], 'desc') as bookmark ` +
        `FROM public.fact f1 ` +
        `JOIN public.edge e1 ON e1.predecessor_fact_id = f1.fact_id AND e1.role_id = $3 ` +
        `JOIN public.fact f2 ON f2.fact_id = e1.successor_fact_id ` +
        `WHERE f1.fact_type_id = $1 AND f1.hash = $2 ` +
        `AND ${negated ? "NOT EXISTS" : "EXISTS"} (` +
            `SELECT 1 FROM public.edge e2 ` +
            `JOIN public.fact f3 ON f3.fact_id = e2.successor_fact_id ` +
            `WHERE e2.predecessor_fact_id = f1.fact_id AND e2.role_id = $4` +
        `) ` +
        `AND sort(array[f2.fact_id], 'desc') > $5 ORDER BY bookmark ASC LIMIT $6`;
}

function readWithCondition(negated: boolean) {
    return `SELECT f1.hash as hash1, f1.fact_id as id1, f1.data as data1, f1.date_learned as timestamp1, ` +
        `f2.hash as hash2, f2.fact_id as id2, f2.data as data2, f2.date_learned as timestamp2 ` +
        `FROM public.fact f1 ` +
        `JOIN public.edge e1 ON e1.predecessor_fact_id = f1.fact_id AND e1.role_id = $3 ` +
        `JOIN public.fact f2 ON f2.fact_id = e1.successor_fact_id ` +
        `WHERE f1.fact_type_id = $1 AND f1.hash = $2 ` +
        `AND ${negated ? "NOT EXISTS" : "EXISTS"} (` +
            `SELECT 1 FROM public.edge e2 ` +
            `JOIN public.fact f3 ON f3.fact_id = e2.successor_fact_id ` +
            `WHERE e2.predecessor_fact_id = f1.fact_id AND e2.role_id = $4` +
        `) ` +
        `ORDER BY f2.fact_id ASC`;
}

describe("Postgres feed of a condition on a given the store cannot satisfy", () => {
    // Criterion 1. Red before the fix: the feed dropped the condition and
    // returned `feedWithoutCondition`, which delivers every post of the site.
    it("answers no page at all for a positive condition", () => {
        const { query } = feedQueryFor("E", true);

        expect(query).toBeNull();
    });

    // Criterion 2. A negative condition holds of every tuple, so the feed
    // keeps its tuples and drops only the condition. This is the behavior
    // before the fix, pinned so the fix cannot take it with it.
    it("drops a negative condition and keeps the rest of the query", () => {
        const { query, factTypes, roleMap } = feedQueryFor("!E", true);

        expect(query!.sql).toEqual(feedWithoutCondition);
        expect(query!.sql).not.toContain("EXISTS");
        expect(query!.parameters.slice(0, 3)).toEqual([
            typeId(factTypes, "Site"),
            site.hash,
            roleId(factTypes, roleMap, "Post", "site")
        ]);
    });
});

describe("Postgres feed of a condition on a given the store can satisfy", () => {
    // Criterion 3. The store has held a verification, so both forms build the
    // condition into the query exactly as they did before the fix.
    it.each([
        ["positive", "E", false],
        ["negative", "!E", true]
    ])("builds a %s condition into the query", (_name, exists, negated) => {
        const { query, factTypes, roleMap } = feedQueryFor(exists as string, false);

        expect(query!.sql).toEqual(feedWithCondition(negated as boolean));
        expect(query!.parameters.slice(0, 4)).toEqual([
            typeId(factTypes, "Site"),
            site.hash,
            roleId(factTypes, roleMap, "Post", "site"),
            roleId(factTypes, roleMap, "Site.Verified", "site")
        ]);
    });
});

describe("Postgres read of a condition on a given", () => {
    // Criterion 4. The read builder already held this rule, and the shared
    // function it now calls has to leave its SQL alone in every case: both
    // signs, with the condition's type known and unknown.
    it.each([
        ["positive", "E", false],
        ["negative", "!E", true]
    ])("builds a %s condition into the query when the store knows its type", (_name, exists, negated) => {
        const { composer, factTypes, roleMap } = readQueryFor(exists as string, false);

        expect(composer!.getSqlQueries().sqlQuery.sql).toEqual(readWithCondition(negated as boolean));
        expect(composer!.getSqlQueries().sqlQuery.parameters).toEqual([
            typeId(factTypes, "Site"),
            site.hash,
            roleId(factTypes, roleMap, "Post", "site"),
            roleId(factTypes, roleMap, "Site.Verified", "site")
        ]);
    });

    it("answers no results for a positive condition the store cannot satisfy", () => {
        const { composer } = readQueryFor("E", true);

        expect(composer).toBeNull();
    });

    it("drops a negative condition the store cannot satisfy", () => {
        const { composer, factTypes, roleMap } = readQueryFor("!E", true);
        const query = composer!.getSqlQueries().sqlQuery;

        expect(query.sql).toEqual(
            `SELECT f1.hash as hash1, f1.fact_id as id1, f1.data as data1, f1.date_learned as timestamp1, ` +
            `f2.hash as hash2, f2.fact_id as id2, f2.data as data2, f2.date_learned as timestamp2 ` +
            `FROM public.fact f1 ` +
            `JOIN public.edge e1 ON e1.predecessor_fact_id = f1.fact_id AND e1.role_id = $3 ` +
            `JOIN public.fact f2 ON f2.fact_id = e1.successor_fact_id ` +
            `WHERE f1.fact_type_id = $1 AND f1.hash = $2 ` +
            `ORDER BY f2.fact_id ASC`
        );
        expect(query.parameters).toEqual([
            typeId(factTypes, "Site"),
            site.hash,
            roleId(factTypes, roleMap, "Post", "site")
        ]);
    });
});

// Article 7 of the degrees-of-freedom constitution: a well-formed
// specification denotes one behavior. Before the fix, this specification
// denoted "posts of a verified site" when read and "posts of any site" when
// fed, and which one you got depended on whether some fact of the condition's
// type had ever been written. Read the two builders against each other rather
// than against a quoted rule, so the agreement is what goes red if either one
// moves.
describe("A feed and a read of one specification agree", () => {
    it.each([
        ["E", true],
        ["E", false],
        ["!E", true],
        ["!E", false]
    ])("on whether %s has any tuple with omitVerified=%s", (exists, omitVerified) => {
        const feed = feedQueryFor(exists as string, omitVerified as boolean).query;
        const read = readQueryFor(exists as string, omitVerified as boolean).composer;

        expect(feed === null).toEqual(read === null);
    });
});
