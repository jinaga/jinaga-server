import { dehydrateReference, getAllFactTypes, getAllRoles, SpecificationParser } from "jinaga";

import { addFactType, addRole, emptyFactTypeMap, emptyRoleMap, getFactTypeId, getRoleId } from "../../src/postgres/maps";
import { sqlFromSpecification } from "../../src/postgres/specification-sql";

const root = dehydrateReference({ type: 'Root' });
const rootHash = root.hash;

function parseSpecification(input: string) {
    const parser = new SpecificationParser(input);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

function sqlFor(descriptiveString: string, bookmarks: string[] = []) {
    const specification = parseSpecification(descriptiveString);
    const factTypeNames = getAllFactTypes(specification);

    // Build a fact type map containing all fact types in the specification.
    // Filter out fact types named "Unknown".
    const factTypes = factTypeNames.filter(t => t !== 'Unknown').reduce(
        (f, factType, i) => addFactType(f, factType, i + 1),
        emptyFactTypeMap());

    // Build a role map containing all roles in the specification.
    // Filter out the roles named "unknown", and those of unknown fact types.
    let roleMap = getAllRoles(specification).filter(r => r.name !== 'unknown').reduce(
        (r, role, i) => {
            const factTypeId = getFactTypeId(factTypes, role.successorType);
            if (!factTypeId) {
                return r;
            }
            return addRole(r, factTypeId, role.name, i + 1);
        },
        emptyRoleMap());
    const start = specification.given.map(input => {
        if (input.label.type === 'Root') {
            return root;
        }
        throw new Error(`Unknown input type ${input.label.type}`);
    });
    const sqlQueries = sqlFromSpecification(start, "public", bookmarks, 100, specification, factTypes, roleMap);
    return { sqlQueries, factTypes, roleMap };
}

function roleParameter(roleMap: Map<number, Map<string, number>>, factTypes: Map<string, number>, factTypeName: string, roleName: string): number {
    const factTypeId = getFactTypeId(factTypes, factTypeName);
    if (!factTypeId) {
        throw new Error(`Unknown fact type ${factTypeName}`);
    }
    const roleId = getRoleId(roleMap, factTypeId, roleName);
    if (!roleId) {
        throw new Error(`Unknown role ${roleName} in fact type ${factTypeName}`);
    }
    return roleId;
}

describe("Specification conditions", () => {
    describe("Processing given conditions", () => {
        it("should generate SQL for single existential condition on given", () => {
            const { sqlQueries, factTypes, roleMap } = sqlFor(`
                (root: Root [
                    E {
                        tag: MyApplication.Tag [
                            tag->root: Root = root
                        ]
                    }
                ]) {
                    project: MyApplication.Project [
                        project->root: Root = root
                    ]
                }
            `);

            expect(sqlQueries.length).toBe(1);
            const query = sqlQueries[0];
            
            // The SQL should include an EXISTS clause for the condition on the given
            expect(query.sql).toContain('EXISTS');
            expect(query.sql).toEqual(
                'SELECT f1.hash as hash1, f2.hash as hash2, f1.hash as hash1, f3.hash as hash3, sort(array[f1.fact_id, f2.fact_id, f1.fact_id, f3.fact_id], \'desc\') as bookmark ' +
                'FROM public.fact f1 ' +
                'JOIN public.edge e1 ON e1.predecessor_fact_id = f1.fact_id ' +
                'AND e1.role_id = $3 ' +
                'JOIN public.fact f2 ON f2.fact_id = e1.successor_fact_id ' +
                'JOIN public.edge e2 ON e2.predecessor_fact_id = f1.fact_id ' +
                'AND e2.role_id = $4 ' +
                'JOIN public.fact f3 ON f3.fact_id = e2.successor_fact_id ' +
                'WHERE f1.fact_type_id = $1 ' +
                'AND f1.hash = $2 ' +
                'AND EXISTS (SELECT 1 ' +
                'FROM public.edge e3 ' +
                'WHERE e3.predecessor_fact_id = f1.fact_id ' +
                'AND e3.successor_fact_id = f2.fact_id ' +
                'AND e3.role_id = $5) ' +
                'AND sort(array[f1.fact_id, f2.fact_id, f1.fact_id, f3.fact_id], \'desc\') > $6 ' +
                'ORDER BY bookmark ASC ' +
                'LIMIT $7'
            );
            expect(query.parameters).toEqual([
                getFactTypeId(factTypes, 'Root'),
                rootHash,
                roleParameter(roleMap, factTypes, 'MyApplication.Tag', 'root'),
                roleParameter(roleMap, factTypes, 'MyApplication.Project', 'root'),
                roleParameter(roleMap, factTypes, 'MyApplication.Tag', 'root'),
                [],
                100
            ]);
            expect(query.labels).toEqual([
                { type: 'Root', index: 1 },
                { type: 'MyApplication.Tag', index: 2 },
                { type: 'Root', index: 1 },
                { type: 'MyApplication.Project', index: 3 }
            ]);
        });
        it("should generate SQL for multiple conditions on same given", () => {
            const { sqlQueries, factTypes, roleMap } = sqlFor(`
                (root: Root [
                    E {
                        tag: MyApplication.Tag [
                            tag->root: Root = root
                        ]
                    }
                    E {
                        category: MyApplication.Category [
                            category->root: Root = root
                        ]
                    }
                ]) {
                    project: MyApplication.Project [
                        project->root: Root = root
                    ]
                }
            `);

            expect(sqlQueries.length).toBe(1);
            const query = sqlQueries[0];
            
            // The SQL should include TWO EXISTS clauses for the two conditions on the given
            const existsCount = (query.sql.match(/EXISTS/g) || []).length;
            expect(existsCount).toBe(2);
            
            // Both EXISTS clauses should be connected with AND
            expect(query.sql).toContain('AND EXISTS');
            
            // Verify the complete SQL structure with both EXISTS clauses
            expect(query.sql).toEqual(
                'SELECT f1.hash as hash1, f2.hash as hash2, f3.hash as hash3, f1.hash as hash1, f4.hash as hash4, sort(array[f1.fact_id, f2.fact_id, f3.fact_id, f1.fact_id, f4.fact_id], \'desc\') as bookmark ' +
                'FROM public.fact f1 ' +
                'JOIN public.edge e1 ON e1.predecessor_fact_id = f1.fact_id ' +
                'AND e1.role_id = $3 ' +
                'JOIN public.fact f2 ON f2.fact_id = e1.successor_fact_id ' +
                'JOIN public.edge e2 ON e2.predecessor_fact_id = f1.fact_id ' +
                'AND e2.role_id = $4 ' +
                'JOIN public.fact f3 ON f3.fact_id = e2.successor_fact_id ' +
                'JOIN public.edge e3 ON e3.predecessor_fact_id = f1.fact_id ' +
                'AND e3.role_id = $5 ' +
                'JOIN public.fact f4 ON f4.fact_id = e3.successor_fact_id ' +
                'WHERE f1.fact_type_id = $1 ' +
                'AND f1.hash = $2 ' +
                'AND EXISTS (SELECT 1 ' +
                'FROM public.edge e4 ' +
                'WHERE e4.predecessor_fact_id = f1.fact_id ' +
                'AND e4.successor_fact_id = f2.fact_id ' +
                'AND e4.role_id = $6) ' +
                'AND EXISTS (SELECT 1 ' +
                'FROM public.edge e5 ' +
                'WHERE e5.predecessor_fact_id = f1.fact_id ' +
                'AND e5.successor_fact_id = f3.fact_id ' +
                'AND e5.role_id = $7) ' +
                'AND sort(array[f1.fact_id, f2.fact_id, f3.fact_id, f1.fact_id, f4.fact_id], \'desc\') > $8 ' +
                'ORDER BY bookmark ASC ' +
                'LIMIT $9'
            );
            expect(query.parameters).toEqual([
                getFactTypeId(factTypes, 'Root'),
                rootHash,
                roleParameter(roleMap, factTypes, 'MyApplication.Tag', 'root'),
                roleParameter(roleMap, factTypes, 'MyApplication.Category', 'root'),
                roleParameter(roleMap, factTypes, 'MyApplication.Project', 'root'),
                roleParameter(roleMap, factTypes, 'MyApplication.Tag', 'root'),
                roleParameter(roleMap, factTypes, 'MyApplication.Category', 'root'),
                [],
                100
            ]);
            expect(query.labels).toEqual([
                { type: 'Root', index: 1 },
                { type: 'MyApplication.Tag', index: 2 },
                { type: 'MyApplication.Category', index: 3 },
                { type: 'Root', index: 1 },
                { type: 'MyApplication.Project', index: 4 }
            ]);
        });
        
        it("should generate SQL for conditions on multiple givens", () => {
            const { sqlQueries, factTypes, roleMap } = sqlFor(`
                (root1: Root [
                    E {
                        tag1: MyApplication.Tag [
                            tag1->root: Root = root1
                        ]
                    }
                ], root2: Root [
                    E {
                        tag2: MyApplication.Tag [
                            tag2->root: Root = root2
                        ]
                    }
                ]) {
                    project: MyApplication.Project [
                        project->root1: Root = root1
                        project->root2: Root = root2
                    ]
                }
            `);

            expect(sqlQueries.length).toBe(1);
            const query = sqlQueries[0];
            
            // The SQL should include TWO EXISTS clauses, one for each given's condition
            const existsCount = (query.sql.match(/EXISTS/g) || []).length;
            expect(existsCount).toBe(2);
            
            // Verify the SQL contains conditions for both givens
            expect(query.sql).toContain('AND EXISTS');
            
            // The SQL should reference both f1 (root1) and f3 (root2) in the EXISTS clauses
            expect(query.sql).toMatch(/WHERE e\d+\.predecessor_fact_id = f1\.fact_id/);
            expect(query.sql).toMatch(/WHERE e\d+\.predecessor_fact_id = f3\.fact_id/);
            
            // Verify the complete SQL structure
            expect(query.sql).toEqual(
                'SELECT f1.hash as hash1, f2.hash as hash2, f3.hash as hash3, f4.hash as hash4, f1.hash as hash1, f5.hash as hash5, sort(array[f1.fact_id, f2.fact_id, f3.fact_id, f4.fact_id, f1.fact_id, f5.fact_id], \'desc\') as bookmark ' +
                'FROM public.fact f1 ' +
                'JOIN public.edge e1 ON e1.predecessor_fact_id = f1.fact_id ' +
                'AND e1.role_id = $3 ' +
                'JOIN public.fact f2 ON f2.fact_id = e1.successor_fact_id ' +
                'CROSS ' +
                'JOIN public.fact f3 ' +
                'JOIN public.edge e2 ON e2.predecessor_fact_id = f3.fact_id ' +
                'AND e2.role_id = $6 ' +
                'JOIN public.fact f4 ON f4.fact_id = e2.successor_fact_id ' +
                'JOIN public.edge e3 ON e3.predecessor_fact_id = f1.fact_id ' +
                'AND e3.role_id = $7 ' +
                'JOIN public.fact f5 ON f5.fact_id = e3.successor_fact_id ' +
                'JOIN public.edge e4 ON e4.predecessor_fact_id = f3.fact_id ' +
                'AND e4.successor_fact_id = f5.fact_id ' +
                'AND e4.role_id = $8 ' +
                'WHERE f1.fact_type_id = $1 ' +
                'AND f1.hash = $2 ' +
                'AND f3.fact_type_id = $4 ' +
                'AND f3.hash = $5 ' +
                'AND EXISTS (SELECT 1 ' +
                'FROM public.edge e5 ' +
                'WHERE e5.predecessor_fact_id = f1.fact_id ' +
                'AND e5.successor_fact_id = f2.fact_id ' +
                'AND e5.role_id = $9) ' +
                'AND EXISTS (SELECT 1 ' +
                'FROM public.edge e6 ' +
                'WHERE e6.predecessor_fact_id = f3.fact_id ' +
                'AND e6.successor_fact_id = f4.fact_id ' +
                'AND e6.role_id = $10) ' +
                'AND sort(array[f1.fact_id, f2.fact_id, f3.fact_id, f4.fact_id, f1.fact_id, f5.fact_id], \'desc\') > $11 ' +
                'ORDER BY bookmark ASC ' +
                'LIMIT $12'
            );
            
            expect(query.parameters).toEqual([
                getFactTypeId(factTypes, 'Root'),
                rootHash,
                roleParameter(roleMap, factTypes, 'MyApplication.Tag', 'root'),
                getFactTypeId(factTypes, 'Root'),
                rootHash,
                roleParameter(roleMap, factTypes, 'MyApplication.Tag', 'root'),
                roleParameter(roleMap, factTypes, 'MyApplication.Project', 'root1'),
                roleParameter(roleMap, factTypes, 'MyApplication.Project', 'root2'),
                roleParameter(roleMap, factTypes, 'MyApplication.Tag', 'root'),
                roleParameter(roleMap, factTypes, 'MyApplication.Tag', 'root'),
                [],
                100
            ]);
            
            expect(query.labels).toEqual([
                { type: 'Root', index: 1 },
                { type: 'MyApplication.Tag', index: 2 },
                { type: 'Root', index: 3 },
                { type: 'MyApplication.Tag', index: 4 },
                { type: 'Root', index: 1 },
                { type: 'MyApplication.Project', index: 5 }
            ]);
        });
    });
});