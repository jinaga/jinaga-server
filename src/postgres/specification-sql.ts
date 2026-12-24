import {
    buildFeeds,
    FactReference,
    Specification,
    SpecificationGiven,
    validateGiven
} from "jinaga";

import { parseBookmarkPositions } from "../util/bookmark";
import { addGivenConditions, EdgeDescription, ExistentialConditionDescription, FactEqualityDescription, OutputDescription, QueryDescription, QueryDescriptionBuilder } from "./query-description";

interface SpecificationLabel {
    type: string;
    index: number;
}

interface SpecificationSqlQuery {
    sql: string;
    parameters: (string | number | number[])[];
    labels: SpecificationLabel[];
    /** The name each of `labels` binds, in the same order, so a caller can pick outputs by name. */
    labelNames: string[];
    bookmark: string;
    /**
     * The same statement with its joins written newest first, present only
     * where that order can be bounded by the bookmark and the written order
     * cannot. It takes the same parameters and returns the same rows; see
     * `generateNewestFirstFrom`. `bound` is the bookmark position it is
     * bounded by, so a caller can compare it with the store's high-water mark.
     */
    newestFirst?: { sql: string; bound: number };
    /**
     * The number of tuples in the whole feed, whatever the bookmark: the
     * statement's joins and conditions in its written order, with no
     * bookmark filter, ordering or limit, so Postgres stops at no row and
     * sorts none. The feed log's init probe runs it (`feed-log.ts`).
     */
    count: { sql: string; parameters: (string | number | number[])[] };
    /**
     * Every tuple of the feed, in bookmark order, in one statement: the
     * statement's joins and conditions in its written order, with no
     * bookmark filter and no limit. The feed log's backfill runs it once in
     * its snapshot (`feed-log.ts`), so it walks the feed once whatever the
     * number of tuples. Its rows are those of paging the feed from the empty
     * bookmark: the first page's filter, `sort(...) > '{}'`, holds of every
     * tuple, because a tuple has at least one fact and a non-empty array
     * sorts after the empty one.
     */
    backfill: { sql: string; parameters: (string | number | number[])[] };
};

// An identity condition between two labels that are both already bound
// compares the two facts in the scope where the condition appears. Both fact
// indexes are written by the joins of that scope, or of one enclosing it,
// before the WHERE clause is evaluated.
function factEqualityClauses(factEqualities: FactEqualityDescription[]): string {
    return factEqualities
        .map(equality => ` AND f${equality.leftFactIndex}.fact_id = f${equality.rightFactIndex}.fact_id`)
        .join("");
}

function generateSqlQuery(queryDescription: QueryDescription, schema: string, bookmark: string, limit: number, idOrderValidated: boolean, includeFactIds: boolean = false): SpecificationSqlQuery {
    // The feed log needs each output's fact id, to compute the fact-id
    // bookmark of a tuple from a subset of the outputs. Every other caller
    // leaves `includeFactIds` false and gets the statement it always got.
    const hashes = queryDescription.outputs
        .map(output => includeFactIds
            ? `f${output.factIndex}.hash as hash${output.factIndex}, f${output.factIndex}.fact_id as id${output.factIndex}`
            : `f${output.factIndex}.hash as hash${output.factIndex}`)
        .join(", ");
    const factIds = queryDescription.outputs
        .map(output => `f${output.factIndex}.fact_id`)
        .join(", ");
    const firstEdge = queryDescription.edges[0];
    const predecessorFact = queryDescription.inputs.find(i => i.factIndex === firstEdge.predecessorFactIndex);
    const successorFact = queryDescription.inputs.find(i => i.factIndex === firstEdge.successorFactIndex);
    const firstFactIndex = predecessorFact ? predecessorFact.factIndex : successorFact!.factIndex;
    const writtenFactIndexes = new Set<number>().add(firstFactIndex);
    const givenFactIndexes = new Set<number>(queryDescription.inputs.map(input => input.factIndex));
    const anchors = new Map<number, Anchor>();
    const joins: string[] = generateJoins(schema, queryDescription.edges, writtenFactIndexes, givenFactIndexes, anchors);
    const inputWhereClauses = queryDescription.inputs
        .filter(input => input.factTypeParameter !== 0)
        .map(input => `f${input.factIndex}.fact_type_id = $${input.factTypeParameter} AND f${input.factIndex}.hash = $${input.factHashParameter}`)
        .join(" AND ");
    const notExistsWhereClauses = (queryDescription.existentialConditions
        .filter(c => c.exists === false))
        .map(notExistsWhereClause => ` AND NOT EXISTS (${generateNotExistsWhereClause(schema, notExistsWhereClause, writtenFactIndexes)})`)
        .join("");
    const existsWhereClauses = (queryDescription.existentialConditions
        .filter(c => c.exists === true))
        .map(existsWhereClause => ` AND EXISTS (${generateNotExistsWhereClause(schema, existsWhereClause, writtenFactIndexes)})`)
        .join("");
    const factEqualityWhereClauses = factEqualityClauses(queryDescription.factEqualities);
    const bookmarkParameter = queryDescription.parameters.length + 1;
    const limitParameter = bookmarkParameter + 1;
    const firstParameter = limitParameter + 1;
    const bookmarkValue: number[] = parseBookmark(bookmark);
    const selectList = `SELECT ${hashes}, sort(array[${factIds}], 'desc') as bookmark`;
    const whereClause = `WHERE ${inputWhereClauses}${factEqualityWhereClauses}${notExistsWhereClauses}${existsWhereClauses}`;
    const matches = `${selectList} FROM ${schema}.fact f${firstFactIndex}${joins.join("")} ${whereClause}`;
    const ordering = `ORDER BY bookmark ASC LIMIT $${limitParameter}`;

    // The bookmark filter compares a value computed from the joined row, so no
    // index can serve it. Postgres has to build every tuple of the feed, compute
    // each tuple's bookmark, sort them, and then discard the ones at or before
    // the bookmark, which costs as much for the newest page as for the whole
    // history.
    //
    // A bookmark is the tuple's fact_ids sorted descending, compared as arrays.
    // If b > B and B is not empty, then b[0] >= B[0], because a smaller first
    // element already makes the whole array smaller. b[0] is the largest
    // fact_id in the tuple, so b > B implies that some output fact of the tuple
    // has fact_id >= B[0]. That condition is implied by the filter, so adding it
    // excludes no row the filter alone returns.
    //
    // Each branch names one output fact, rather than one branch OR-ing the
    // condition across all of them, because an inequality OR'd across several
    // relations restricts none of them. The branches are combined with UNION
    // rather than UNION ALL, since one tuple can satisfy more than one of them.
    //
    // A branch states the condition on the edge column that brought its output
    // fact into the query, not on that fact's own primary key. The two are
    // equivalent, because the join equates them, but Postgres does not carry an
    // inequality across an equijoin: a condition on `f.fact_id` becomes an index
    // condition on the fact lookup, which runs once per row the edge walk has
    // already produced, and so bounds nothing. On the edge column it joins
    // `predecessor_fact_id` and `role_id` in the ix_predecessor index (or their
    // counterparts in ix_successor), which bounds the walk itself.
    //
    // Every output needs a branch of its own only while the ids within a tuple
    // can come in any order. Where the database has validated that a
    // successor's id is larger than its predecessors', the output carrying the
    // tuple's largest id is the one that no other output sits above on a
    // successor-direction path, and the branch of an output below it bounds
    // nothing that its descendant's branch does not already bound. Running
    // those branches anyway costs a second walk of the feed and a
    // deduplicating hash over both results, which is what made a deep page of
    // a multi-output feed slower with the bound than without it.
    // `idOrderValidated` reports whether the database has recorded that
    // invariant. Where it has not, every output keeps its branch, which is
    // correct for any id order.
    const impliedConditionApplies = bookmarkValue.length > 0 && queryDescription.outputs.length > 0;
    let sql: string;
    let parameters: (string | number | number[])[];
    let newestFirst: { sql: string; bound: number } | undefined;
    if (impliedConditionApplies) {
        const boundedOutputs = idOrderValidated
            ? outputsCarryingLargestFactId(queryDescription.outputs, queryDescription.edges)
            : queryDescription.outputs;
        const anchorConditions = boundedOutputs
            // The query's first fact is written before any edge is joined, so
            // it has no edge column. Its own primary key is the only anchor it
            // has, and it is already pinned by hash.
            .map(output => anchorColumn(anchors.get(output.factIndex)) || `f${output.factIndex}.fact_id`)
            .map(column => `${column} >= $${firstParameter}`);
        if (idOrderValidated && anchorConditions.length === 1) {
            // One branch is not a disjunction, so it needs neither the UNION
            // that combines branches nor the wrapper that applies the bookmark
            // filter once across them. The condition joins the query's own
            // WHERE clause, which leaves the planner one relation to drive the
            // query from instead of a hash over two scans of the same feed.
            const filters = `AND ${anchorConditions[0]} AND sort(array[${factIds}], 'desc') > $${bookmarkParameter} ${ordering}`;
            sql = `${matches} ${filters}`;
            const anchor = anchors.get(boundedOutputs[0].factIndex);
            const newestFirstFrom = anchor && anchor.edge !== firstEdge
                ? generateNewestFirstFrom(schema, queryDescription.edges, givenFactIndexes, anchor)
                : null;
            if (newestFirstFrom) {
                newestFirst = {
                    sql: `${selectList} ${newestFirstFrom} ${whereClause} ${filters}`,
                    bound: bookmarkValue[0]
                };
            }
        }
        else {
            const branches = anchorConditions
                .map(anchorCondition => `${matches} AND ${anchorCondition}`)
                .join(" UNION ");
            sql = `SELECT * FROM (${branches}) AS matches WHERE bookmark > $${bookmarkParameter} ${ordering}`;
        }
        parameters = [...queryDescription.parameters, bookmarkValue, limit, bookmarkValue[0]];
    }
    else {
        sql = `${matches} AND sort(array[${factIds}], 'desc') > $${bookmarkParameter} ${ordering}`;
        parameters = [...queryDescription.parameters, bookmarkValue, limit];
    }
    return {
        sql,
        parameters,
        labels: queryDescription.outputs.map(output => ({
            type: output.type,
            index: output.factIndex
        })),
        labelNames: queryDescription.outputs.map(output => output.label),
        bookmark: "[]",
        ...(newestFirst ? { newestFirst } : {}),
        count: { sql: `SELECT count(*) AS n FROM (${matches}) AS matches`, parameters: [...queryDescription.parameters] },
        backfill: { sql: `${matches} ORDER BY bookmark ASC`, parameters: [...queryDescription.parameters] }
    };
}

/**
 * Selects the output facts whose bookmark bound is not implied by another's.
 *
 * The bound only has to hold of the output that carries the tuple's largest
 * fact id. Where a successor's id is larger than its predecessors', an output
 * reached from another by walking edges in the successor direction always has
 * the larger id, so the one it was reached from can never carry the largest.
 * Its branch is dropped.
 *
 * The path runs through the query's own edges and may pass through facts that
 * are not outputs: in `(site) { post [post->site = site] title [title->post =
 * post] }` the path from `site` to `title` passes through `post`, and the path
 * from `post` to `title` makes `post`'s branch redundant.
 *
 * The relation is derived here, from the same edges that generated the joins,
 * rather than recorded anywhere. An output that reaches no other is kept, so
 * outputs unrelated by ancestry all keep their branches.
 */
function outputsCarryingLargestFactId(outputs: OutputDescription[], edges: EdgeDescription[]): OutputDescription[] {
    const successorFactIndexes = new Map<number, number[]>();
    edges.forEach(edge => {
        const reached = successorFactIndexes.get(edge.predecessorFactIndex);
        if (reached) {
            reached.push(edge.successorFactIndex);
        }
        else {
            successorFactIndexes.set(edge.predecessorFactIndex, [edge.successorFactIndex]);
        }
    });
    const outputFactIndexes = new Set<number>(outputs.map(output => output.factIndex));
    const carriers = outputs.filter(output =>
        !reachesAnotherOutput(output.factIndex, successorFactIndexes, outputFactIndexes));
    // Two outputs that each reach the other would leave no carrier, and a
    // bound on no output at all would drop rows. The edges of a feed cannot
    // form such a cycle, since a fact's hash covers its predecessors, so this
    // is a guard rather than a case: fall back to bounding every output, which
    // is correct for any id order.
    return carriers.length > 0 ? carriers : outputs;
}

function reachesAnotherOutput(factIndex: number, successorFactIndexes: Map<number, number[]>, outputFactIndexes: Set<number>): boolean {
    const visited = new Set<number>();
    const queue = [factIndex];
    while (queue.length > 0) {
        const reached = successorFactIndexes.get(queue.shift()!) || [];
        for (const successorFactIndex of reached) {
            if (outputFactIndexes.has(successorFactIndex)) {
                return true;
            }
            if (!visited.has(successorFactIndex)) {
                visited.add(successorFactIndex);
                queue.push(successorFactIndex);
            }
        }
    }
    return false;
}

/** The edge, and the column of it, that brought a fact into the query. */
interface Anchor {
    edge: EdgeDescription;
    column: "successor_fact_id" | "predecessor_fact_id";
}

function anchorColumn(anchor: Anchor | undefined): string | undefined {
    return anchor ? `e${anchor.edge.edgeIndex}.${anchor.column}` : undefined;
}

/**
 * Writes the FROM clause of a feed so that the walk starts at the facts the
 * bookmark bounds, rather than at the given.
 *
 * The written order starts at the hashed given and walks outward. The bound
 * `anchor >= bookmark[0]` then restricts only the edge that brought the
 * carrier in, and Postgres applies it when it reaches that edge. Where that
 * edge is not the first, every fact on the way to it is enumerated first,
 * however few of them reach a carrier past the bookmark. A queue's
 * completions feed, `(q) { i [i->queue = q] c [c->item = i] }`, walks every
 * item of the queue to probe each for a completion past the bookmark, so a
 * caught-up read that returns nothing costs as much as the queue's history.
 *
 * This order instead joins the givens (one row each, pinned by hash), then
 * the anchor edge, whose bound is the leading column of an edge index
 * (`ix_successor` for `successor_fact_id`, `ix_predecessor` for
 * `predecessor_fact_id`), so the scan reads only the edges whose fact is
 * past the bookmark. Each remaining edge then joins as soon as one of its
 * ends is known, preferring edges whose ends are both known, which only
 * filter; an edge back to a given is such a probe. The facts themselves join
 * last, on the edge columns that carry their ids, so a fact row is read only
 * for a candidate that every edge has kept.
 *
 * A remaining edge is a probe from what is already known, never a walk, and
 * it is written so that Postgres cannot make it one. Joined as a plain edge,
 * the edge back to a queue could be looked up by the queue alone, with the
 * item compared afterward, which reads every item of the queue again: an
 * index path that names fewer outer relations wins a tie on cost, and a
 * generic plan over a table with thin statistics ties. As a LATERAL subquery
 * that Postgres may not flatten (`OFFSET 0`), every known end is a condition
 * on the edge itself, and the index lookup takes all of them. The subquery
 * keeps the edge's alias and columns, so it reads as the edge did.
 *
 * The relations are the same as in the written order, each named once, and
 * every join is an inner join, so the statement returns the same rows; only
 * the order Postgres walks them in differs. The WHERE clause, ordering and
 * parameters are unchanged.
 *
 * What it costs is the other side of the trade. The anchor scan reads every
 * edge past the bookmark in the whole store, of any role, where the written
 * order reads the feed instance's own history. That is the smaller of the two
 * when the reader is near the head, and the larger when it is far behind, so
 * the caller decides by the distance from the bookmark to the high-water mark
 * (`PostgresStore.feed`).
 *
 * Returns null where there is no given to start from, which a feed does not
 * produce.
 */
function generateNewestFirstFrom(schema: string, edges: EdgeDescription[], givenFactIndexes: Set<number>, anchor: Anchor): string | null {
    // The facts the written order brings in: every end of every edge.
    const factIndexes: number[] = [];
    edges.forEach(edge => {
        [edge.predecessorFactIndex, edge.successorFactIndex].forEach(factIndex => {
            if (!factIndexes.includes(factIndex)) {
                factIndexes.push(factIndex);
            }
        });
    });
    const givens = factIndexes.filter(factIndex => givenFactIndexes.has(factIndex));
    if (givens.length === 0) {
        return null;
    }
    // Each known fact's id, as a column already in the FROM clause.
    const ids = new Map<number, string>();
    const clauses: string[] = [];
    givens.forEach((factIndex, i) => {
        clauses.push(i === 0
            ? `FROM ${schema}.fact f${factIndex}`
            : ` CROSS JOIN ${schema}.fact f${factIndex}`);
        ids.set(factIndex, `f${factIndex}.fact_id`);
    });
    const joinEdge = (edge: EdgeDescription, probe: boolean) => {
        const e = `e${edge.edgeIndex}`;
        const conditions: string[] = [];
        const predecessor = ids.get(edge.predecessorFactIndex);
        const successor = ids.get(edge.successorFactIndex);
        if (predecessor) {
            conditions.push(`${e}.predecessor_fact_id = ${predecessor}`);
        }
        if (successor) {
            conditions.push(`${e}.successor_fact_id = ${successor}`);
        }
        conditions.push(`${e}.role_id = $${edge.roleParameter}`);
        clauses.push(probe
            ? ` CROSS JOIN LATERAL (SELECT ${e}.predecessor_fact_id, ${e}.successor_fact_id` +
              ` FROM ${schema}.edge ${e} WHERE ${conditions.join(" AND ")} OFFSET 0) ${e}`
            : ` JOIN ${schema}.edge ${e} ON ${conditions.join(" AND ")}`);
        if (!predecessor) {
            ids.set(edge.predecessorFactIndex, `${e}.predecessor_fact_id`);
        }
        if (!successor) {
            ids.set(edge.successorFactIndex, `${e}.successor_fact_id`);
        }
    };
    // The bound itself stays in the WHERE clause, where the written order
    // has it; it names only this edge, so Postgres applies it to this scan.
    joinEdge(anchor.edge, false);
    const remaining = edges.filter(edge => edge !== anchor.edge);
    while (remaining.length > 0) {
        const bothKnown = remaining.findIndex(edge =>
            ids.has(edge.predecessorFactIndex) && ids.has(edge.successorFactIndex));
        const next = bothKnown >= 0
            ? bothKnown
            : remaining.findIndex(edge =>
                ids.has(edge.predecessorFactIndex) || ids.has(edge.successorFactIndex));
        if (next < 0) {
            // The edges of a feed are connected through its givens, so this
            // is a guard rather than a case. Keep the written order.
            return null;
        }
        joinEdge(remaining.splice(next, 1)[0], true);
    }
    factIndexes
        .filter(factIndex => !givenFactIndexes.has(factIndex))
        .forEach(factIndex => {
            clauses.push(` JOIN ${schema}.fact f${factIndex} ON f${factIndex}.fact_id = ${ids.get(factIndex)}`);
        });
    return clauses.join("");
}

// An edge reaches a fact from one that the joins have already written. When
// neither end has been written, the edge walks from a given that no earlier
// edge reached. Each given is pinned by type and hash in the WHERE clause, so
// bringing it into the FROM clause with a CROSS JOIN costs nothing, and the
// edge then joins as any other does. Mark it written by fact index, so a fact
// index that two unified givens share is brought in at most once. A given is
// brought in only where an edge needs it, which leaves the SQL of every
// specification that already built unchanged.
function crossJoinUnreachedGiven(schema: string, edge: EdgeDescription, writtenFactIndexes: Set<number>, givenFactIndexes: Set<number>, joins: string[]) {
    if (writtenFactIndexes.has(edge.predecessorFactIndex) ||
        writtenFactIndexes.has(edge.successorFactIndex)) {
        return;
    }
    const unreachedGiven = [edge.predecessorFactIndex, edge.successorFactIndex]
        .find(factIndex => givenFactIndexes.has(factIndex));
    if (unreachedGiven === undefined) {
        return;
    }
    joins.push(` CROSS JOIN ${schema}.fact f${unreachedGiven}`);
    writtenFactIndexes.add(unreachedGiven);
}

/**
 * Generates the joins that walk the edges of one scope.
 *
 * `writtenFactIndexes` carries the facts already in scope, and grows as each
 * edge brings a new one in. `anchors`, when given, records the edge and
 * column each fact arrived on, keyed by fact index: the column that a condition
 * on that fact can be stated against so the index serving the walk can use it.
 * A fact a CROSS JOIN brought in has no such column and gets no entry.
 */
function generateJoins(schema: string, edges: EdgeDescription[], writtenFactIndexes: Set<number>, givenFactIndexes: Set<number>, anchors?: Map<number, Anchor>) {
    const joins: string[] = [];
    edges.forEach(edge => {
        crossJoinUnreachedGiven(schema, edge, writtenFactIndexes, givenFactIndexes, joins);
        if (writtenFactIndexes.has(edge.predecessorFactIndex)) {
            if (writtenFactIndexes.has(edge.successorFactIndex)) {
                joins.push(
                    ` JOIN ${schema}.edge e${edge.edgeIndex}` +
                    ` ON e${edge.edgeIndex}.predecessor_fact_id = f${edge.predecessorFactIndex}.fact_id` +
                    ` AND e${edge.edgeIndex}.successor_fact_id = f${edge.successorFactIndex}.fact_id` +
                    ` AND e${edge.edgeIndex}.role_id = $${edge.roleParameter}`
                );
            }
            else {
                joins.push(
                    ` JOIN ${schema}.edge e${edge.edgeIndex}` +
                    ` ON e${edge.edgeIndex}.predecessor_fact_id = f${edge.predecessorFactIndex}.fact_id` +
                    ` AND e${edge.edgeIndex}.role_id = $${edge.roleParameter}`
                );
                joins.push(
                    ` JOIN ${schema}.fact f${edge.successorFactIndex}` +
                    ` ON f${edge.successorFactIndex}.fact_id = e${edge.edgeIndex}.successor_fact_id`
                );
                writtenFactIndexes.add(edge.successorFactIndex);
                anchors?.set(edge.successorFactIndex, { edge, column: "successor_fact_id" });
            }
        }
        else if (writtenFactIndexes.has(edge.successorFactIndex)) {
            joins.push(
                ` JOIN ${schema}.edge e${edge.edgeIndex}` +
                ` ON e${edge.edgeIndex}.successor_fact_id = f${edge.successorFactIndex}.fact_id` +
                ` AND e${edge.edgeIndex}.role_id = $${edge.roleParameter}`
            );
            joins.push(
                ` JOIN ${schema}.fact f${edge.predecessorFactIndex}` +
                ` ON f${edge.predecessorFactIndex}.fact_id = e${edge.edgeIndex}.predecessor_fact_id`
            );
            writtenFactIndexes.add(edge.predecessorFactIndex);
            anchors?.set(edge.predecessorFactIndex, { edge, column: "predecessor_fact_id" });
        }
        else {
            throw new Error("Neither predecessor nor successor fact has been written");
        }
    });
    return joins;
}

function generateNotExistsWhereClause(schema: string, notExistsWhereClause: ExistentialConditionDescription, outerFactIndexes: Set<number>): string {
    const firstEdge = notExistsWhereClause.edges[0];
    const writtenFactIndexes = new Set<number>(outerFactIndexes);
    const conditionGivenFactIndexes = new Set<number>(notExistsWhereClause.inputs.map(input => input.factIndex));
    const firstJoin: string[] = [];
    const whereClause: string[] = [];
    // A given that first appears inside this condition is an input of the
    // condition rather than of the query, so the enclosing scope has not
    // written it. When the condition's FIRST edge walks from it, neither end
    // of that edge is written, exactly as for a later edge, so bring the given
    // in the same way and let the branches below correlate the edge against it.
    crossJoinUnreachedGiven(schema, firstEdge, writtenFactIndexes, conditionGivenFactIndexes, firstJoin);
    if (writtenFactIndexes.has(firstEdge.predecessorFactIndex)) {
        if (writtenFactIndexes.has(firstEdge.successorFactIndex)) {
            // An identity condition can bind the condition's own unknown to a
            // fact the enclosing scope has already written, which leaves the
            // first edge joining two written facts. Correlate on both and join
            // no new fact, as generateJoins does for a later edge.
            whereClause.push(
                `e${firstEdge.edgeIndex}.predecessor_fact_id = f${firstEdge.predecessorFactIndex}.fact_id` +
                ` AND e${firstEdge.edgeIndex}.successor_fact_id = f${firstEdge.successorFactIndex}.fact_id` +
                ` AND e${firstEdge.edgeIndex}.role_id = $${firstEdge.roleParameter}`
            );
        }
        else {
            whereClause.push(
                `e${firstEdge.edgeIndex}.predecessor_fact_id = f${firstEdge.predecessorFactIndex}.fact_id` +
                ` AND e${firstEdge.edgeIndex}.role_id = $${firstEdge.roleParameter}`
            );
            firstJoin.push(
                ` JOIN ${schema}.fact f${firstEdge.successorFactIndex}` +
                ` ON f${firstEdge.successorFactIndex}.fact_id = e${firstEdge.edgeIndex}.successor_fact_id`
            );
            writtenFactIndexes.add(firstEdge.successorFactIndex);
        }
    }
    else if (writtenFactIndexes.has(firstEdge.successorFactIndex)) {
        whereClause.push(
            `e${firstEdge.edgeIndex}.successor_fact_id = f${firstEdge.successorFactIndex}.fact_id` +
            ` AND e${firstEdge.edgeIndex}.role_id = $${firstEdge.roleParameter}`
        );
        firstJoin.push(
            ` JOIN ${schema}.fact f${firstEdge.predecessorFactIndex}` +
            ` ON f${firstEdge.predecessorFactIndex}.fact_id = e${firstEdge.edgeIndex}.predecessor_fact_id`
        );
        writtenFactIndexes.add(firstEdge.predecessorFactIndex);
    }
    else {
        throw new Error("Neither predecessor nor successor fact has been written");
    }
    const tailJoins: string[] = generateJoins(schema, notExistsWhereClause.edges.slice(1), writtenFactIndexes, conditionGivenFactIndexes);
    const joins = firstJoin.concat(tailJoins);
    const inputWhereClauses = notExistsWhereClause.inputs
        .map(input => ` AND f${input.factIndex}.fact_type_id = $${input.factTypeParameter} AND f${input.factIndex}.hash = $${input.factHashParameter}`)
        .join("");
    const factEqualityWhereClauses = factEqualityClauses(notExistsWhereClause.factEqualities);
    const nestedExistsWhereClauses = notExistsWhereClause.existentialConditions
        .map(nested => ` AND ${nested.exists ? "EXISTS" : "NOT EXISTS"} (${generateNotExistsWhereClause(schema, nested, writtenFactIndexes)})`)
        .join("");
    return `SELECT 1 FROM ${schema}.edge e${firstEdge.edgeIndex}${joins.join("")} WHERE ${whereClause.join(" AND ")}${inputWhereClauses}${factEqualityWhereClauses}${nestedExistsWhereClauses}`;
}

function parseBookmark(bookmark: string): number[] {
    // The spelling of a bookmark is read in one place, src/util/bookmark.ts,
    // so that a reader comparing two bookmarks orders them the way this
    // query pages them.
    const positions = parseBookmarkPositions(bookmark);
    if (positions === null) {
        throw new Error(`Invalid bookmark: "${bookmark}"`);
    }
    return positions;
}

export function sqlFromSpecification(start: FactReference[], schema: string, bookmarks: string[], limit: number, specification: Specification, factTypes: Map<string, number>, roleMap: Map<number, Map<string, number>>): SpecificationSqlQuery[] {
    validateGiven(start, specification);

    const labeledStart = start.map((s, index) => ({
        name: specification.given[index].label.name,
        reference: s
    })).reduce((map, s) => {
        map.set(s.name, s.reference);
        return map;
    }, new Map<string, FactReference>());

    const feeds = buildFeeds(specification);
    const queryDescriptionBuilder = new QueryDescriptionBuilder(factTypes, roleMap);
    const feedAndBookmark = feeds.map((feed, index) => ({
        feed,
        bookmark: bookmarks[index]
    }));
    const queryDescriptionsAndBookmarks = feedAndBookmark.map(fb => {
        const feedStart = fb.feed.given.map(s => labeledStart.get(s.label.name)!);
        return {
            queryDescription: buildQueryDescription(queryDescriptionBuilder, fb.feed, feedStart, specification.given),
            bookmark: fb.bookmark
        };
    });
    const satisfiableQueryDescriptionsAndBookmarks = queryDescriptionsAndBookmarks.filter(qb =>
        qb.queryDescription.isSatisfiable());
    const sqlQueries = satisfiableQueryDescriptionsAndBookmarks.map(qdb =>
        generateSqlQuery(qdb.queryDescription, schema, qdb.bookmark, limit, false));
    return sqlQueries;
}

/**
 * Generates the SQL of one feed.
 *
 * `idOrderValidated` is the database's own record of whether every edge has
 * `successor_fact_id > predecessor_fact_id`, which `PostgresStore` reads from
 * the `ck_edge_successor_after_predecessor` constraint. Only `true` lets the
 * bookmark bound drop the branch of an output that another output sits above;
 * the default bounds every output, which is correct whatever order the ids
 * were assigned in.
 */
export function sqlFromFeed(feed: Specification, start: FactReference[], schema: string, bookmark: string, limit: number, factTypes: Map<string, number>, roleMap: Map<number, Map<string, number>>, idOrderValidated: boolean = false, includeFactIds: boolean = false): SpecificationSqlQuery | null {
    const queryDescriptionBuilder = new QueryDescriptionBuilder(factTypes, roleMap);
    const queryDescription = buildQueryDescription(queryDescriptionBuilder, feed, start);
    if (!queryDescription.isSatisfiable()) {
        return null;
    }
    const sql = generateSqlQuery(queryDescription, schema, bookmark, limit, idOrderValidated, includeFactIds);
    return sql;
}

function buildQueryDescription(queryDescriptionBuilder: QueryDescriptionBuilder, specification: Specification, start: FactReference[], originalGiven?: SpecificationGiven[]): QueryDescription {
    const labels = specification.given.map(g => g.label);
    let knownFacts = {};
    
    // Process main matches
    let { queryDescription, knownFacts: updatedKnownFacts } = queryDescriptionBuilder.addEdges(
        QueryDescription.unsatisfiable,
        labels,
        start,
        knownFacts,
        [],
        specification.matches);
    knownFacts = updatedKnownFacts;
    
    // Process conditions from given (use originalGiven if provided, otherwise use specification.given)
    const givenToProcess = originalGiven || specification.given;
    return addGivenConditions(queryDescriptionBuilder, queryDescription, labels, start, knownFacts, givenToProcess);
}