import { dehydrateReference, getAllFactTypes, getAllRoles, Specification, SpecificationParser } from "jinaga";
import { addFactType, addRole, emptyFactTypeMap, emptyRoleMap, getFactTypeId } from "../../src/postgres/maps";
import { purgeSqlFromSpecification } from "../../src/postgres/purge-sql";
import { resultSqlFromSpecification } from "../../src/postgres/specification-result-sql";
import { sqlFromFeed } from "../../src/postgres/specification-sql";

// Issue #362. A condition on a match whose fact type or role the store has
// never seen cannot be satisfied by any fact. A negative condition then holds
// of every tuple and a positive one of none. Dropping both let a read, and so
// an authorization or distribution rule, admit what the condition excludes.

const site = dehydrateReference({ type: "Site", identifier: "TestSite" });
const UNSEEN = "Site.Verified";

function parse(input: string) {
    const parser = new SpecificationParser(input);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

function mapsFor(specification: Specification, unseen: string[]) {
    const known = (type: string) => !unseen.includes(type);
    const factTypes = getAllFactTypes(specification)
        .filter(known)
        .reduce((f, type, i) => addFactType(f, type, i + 1), emptyFactTypeMap());
    const roleMap = getAllRoles(specification)
        .filter(role => known(role.successorType) && known(role.predecessorType))
        .reduce((r, role, i) => addRole(r, getFactTypeId(factTypes, role.successorType)!, role.name, i + 1), emptyRoleMap());
    return { factTypes, roleMap };
}

function read(text: string, unseen: string[] = [UNSEEN]) {
    const specification = parse(text);
    const { factTypes, roleMap } = mapsFor(specification, unseen);
    return resultSqlFromSpecification([site], specification, factTypes, roleMap, "public");
}

function feed(text: string, unseen: string[] = [UNSEEN]) {
    const specification = parse(text);
    const { factTypes, roleMap } = mapsFor(specification, unseen);
    return sqlFromFeed(specification, [site], "public", "", 100, factTypes, roleMap);
}

const verified = `v: Site.Verified [ v->site: Site = site ]`;
// jinaga 6.17 requires a condition on a match to join to that match.
const verifiedPost = `v: Site.Verified [ v->post: Post = post ]`;

function posts(condition: string) {
    return `
        (site: Site) {
            post: Post [
                post->site: Site = site
                ${condition}
            ]
        } => post`;
}

describe("A condition on a match that no fact can satisfy", () => {
    it("answers nothing when the condition is positive", () => {
        expect(read(posts(`E { ${verifiedPost} }`))).toBeNull();
        expect(feed(posts(`E { ${verifiedPost} }`))).toBeNull();
    });

    it("is dropped when the condition is negative", () => {
        const condition = posts(`!E { ${verifiedPost} }`);
        expect(read(condition)).not.toBeNull();
        expect(feed(condition)!.sql).not.toContain("EXISTS");
    });

    it("leaves the query alone once the type is known", () => {
        expect(feed(posts(`E { ${verifiedPost} }`), [])!.sql).toContain("EXISTS");
    });

    const nested = (outer: string, inner: string) => posts(`
        ${outer} {
            comment: Comment [
                comment->post: Post = post
                ${inner} {
                    approval: Approval [ approval->comment: Comment = comment ]
                }
            ]
        }`);

    it.each([
        ["E", "E", null],
        ["!E", "E", "no condition"],
        ["E", "!E", "one condition"],
        ["!E", "!E", "one condition"]
    ])("decides %s around an unsatisfiable %s", (outer, inner, expected) => {
        const query = feed(nested(outer, inner), ["Approval"]);
        if (expected === null) {
            expect(query).toBeNull();
        }
        else {
            expect(query!.sql.match(/EXISTS/g)?.length ?? 0).toBe(expected === "one condition" ? 1 : 0);
        }
    });

    it("empties only the projection that carries it", () => {
        const composer = read(`
            (site: Site) {
                post: Post [ post->site: Site = site ]
            } => {
                verified = {
                    ${verified}
                } => v
                comments = {
                    comment: Comment [
                        comment->post: Post = post
                        E { approval: Approval [ approval->comment: Comment = comment ] }
                    ]
                } => comment
            }`, ["Approval"]);
        expect(composer).not.toBeNull();
        const names = composer!.getSqlQueries().childQueries.map(child => child.name);
        expect(names).toEqual(["verified"]);
    });

    it("purges nothing under a positive condition on the given", () => {
        const specification = parse(`
            (site: Site [ E { ${verified} } ]) {
                closed: Site.Closed [ closed->site: Site = site ]
            } => closed`);
        const { factTypes, roleMap } = mapsFor(specification, [UNSEEN]);
        expect(purgeSqlFromSpecification(specification, factTypes, roleMap, "public")).toBeNull();
    });
});
