import { FactManager, FactReference, ProjectedResult, Specification, Storage } from "jinaga";

/**
 * How many rows one statement of a `POST /read` may return before the read is
 * refused. 100,000 rows of the widest projection this server composes is tens
 * of megabytes held at once, which a server can carry; a read that matches a
 * large part of the graph is what it cannot (#236).
 */
export const DefaultMaxReadRows = 100000;

/**
 * A store whose `read` takes a row cap.
 *
 * `Storage.read` takes none, because the cap belongs to `POST /read` and not
 * to the store: the distribution check and write authorization read the store
 * through the same method, and a cap on every read would answer 413 to a feed
 * page or a save whose rule names more users than the cap, which no change to
 * the client's specification could fix (#236). So the cap is a parameter of
 * the call rather than a property of the store, and the reads that must not
 * carry one simply do not pass it.
 */
export interface CappedReadStore extends Storage {
    read(start: FactReference[], specification: Specification, maxRows?: number | null): Promise<ProjectedResult[]>;
}

/**
 * Resolve the configured cap, refusing one that is no cap at all.
 *
 * `undefined` means the setting was omitted and takes
 * {@link DefaultMaxReadRows}. `null` turns the cap off, which is the only way
 * to ask for the unbounded read releases before this one gave. Anything else
 * has to be a count of rows a statement could actually return, so a zero, a
 * negative or a fractional value denotes no usable bound and server creation
 * throws a `RangeError` rather than serving reads the cap does not govern.
 */
export function validateMaxReadRows(maxReadRows: number | null | undefined): number | null {
    if (maxReadRows === undefined) {
        return DefaultMaxReadRows;
    }
    if (maxReadRows === null) {
        return null;
    }
    if (!Number.isSafeInteger(maxReadRows) || maxReadRows <= 0) {
        throw new RangeError(
            "A read row cap must be a positive integer no greater than " +
            `${Number.MAX_SAFE_INTEGER}, or null to disable the cap, so it cannot be ${maxReadRows}.`);
    }
    return maxReadRows;
}

/**
 * Read the store the way `FactManager.read` does, passing a row cap.
 *
 * `FactManager.read` checks the specification against the purge conditions and
 * then reads the store, and it takes no cap to pass on. The check is what
 * keeps a read from returning facts a purge is meant to have removed, so it is
 * made here rather than dropped; `testSpecificationForCompliance` is the same
 * function the manager's own check calls, so the rule is still stated in one
 * place (Constitution, Article 2).
 *
 * This is the only read of the store that carries a cap. Every other one --
 * the distribution check's user query, a write rule's tail, a feed page --
 * goes on reaching the store through its own path and passes none.
 */
export async function readWithRowCap(
    factManager: FactManager,
    store: CappedReadStore,
    start: FactReference[],
    specification: Specification,
    maxReadRows: number | null
): Promise<ProjectedResult[]> {
    const failures = factManager.testSpecificationForCompliance(specification);
    if (failures.length > 0) {
        throw new Error(failures.join("\n"));
    }
    return await store.read(start, specification, maxReadRows);
}
