import { createHash } from "crypto";
import {
    canonicalPredecessors,
    FactEnvelope,
    FactFeed,
    FactRecord,
    FactReference,
    FactSignature,
    FactTuple,
    ExistentialCondition,
    getAllFactTypes,
    getAllRoles,
    isExistentialCondition,
    PredecessorCollection,
    ProjectedResult,
    Specification,
    Storage,
    TopologicalSorter,
    Trace,
    uniqueFactReferences
} from "jinaga";
import { Pool, PoolClient } from "pg";
import { performance } from "perf_hooks";

import { PayloadTooLarge } from "../http/errors";
import { compareBookmarkPositions, parseBookmarkPositions } from "../util/bookmark";
import { distinct, flatten } from "../util/fn";
import { beginSnapshot, ConnectionFactory, inTransaction, Row } from "./connection";
import { EdgeRecord, makeEdgeRecords } from "./edge-record";
import {
    addFact,
    addFactType,
    addRole,
    copyFactTypeMap,
    deepCopyRoleMap,
    emptyFactMap,
    emptyFactTypeMap,
    emptyPublicKeyMap,
    emptyRoleMap,
    ensureGetFactTypeId,
    FactMap,
    FactTypeMap,
    getFactId,
    getFactTypeId,
    getPublicKeyId,
    getRoleId,
    hasFact,
    hasRole,
    mergeFactTypes,
    mergeRoleMaps,
    PublicKeyMap,
    RoleMap
} from "./maps";
import { ResultSetFact, ResultSetRow, ResultSetTree, resultSqlFromSpecification, SqlQueryTree } from "./specification-result-sql";
import { sqlFromFeed } from "./specification-sql";
import { checkSchema } from "./schema-check";
import { clearFeedLogMark, FeedLogController, LoggedFact, PostgresFeedLog, SaveTicket, fencedErrorCode } from "./feed-log";
import { isLogBookmark } from "../feeds/feed-log/log-bookmark";
import { FeedLogTrigger } from "../feeds/feed-log/demand";
import { purgeDescendantsSql, purgeSqlFromSpecifications } from "./purge-sql";

interface PostgresFactRecord extends FactRecord {
    timestamp: Date;  // Maps to date_learned column
}

interface FactTypeResult {
    rows: {
        fact_type_id: number;
        name: string;
    }[];
}

interface RoleResult {
    rows: {
        role_id: number;
        name: string;
        defining_fact_type_id: number;
    }[];
}

interface FactResult {
    rows: {
        fact_id: number;
        fact_type_id: number;
        hash: string;
    }[];
}

interface ExistsResult {
    rows: {
        fact_type_id: number;
        hash: string;
    }[];
}

interface PublicKeyResult {
    rows: {
        public_key_id: number;
        public_key: string;
    }[];
}

interface AncestorResult {
    rows: {
        fact_type_id: number;
        name: string;
        hash: string;
        data: string;
        public_key: string;
        signature: string;
        date_learned: Date;
    }[];
}

interface SpecificationLabel {
    type: string;
    index: number;
}

function loadFactTuple(labels: SpecificationLabel[], row: Row): FactTuple {
    const facts = labels.map(label => {
        const hashColumn = `hash${label.index}`;
        const hash = row[hashColumn];
        if (hash === null) {
            const columns = Object.keys(row);
            throw new Error(`Cannot find column '${hashColumn}'. Available columns: ${columns.join(', ')}`);
        }
        const fact: FactReference = {
            type: label.type,
            hash
        }
        return fact;
    });
    const bookmark: number[] = row.bookmark;
    return {
        facts,
        bookmark: bookmark.join(".")
    };
}

/**
 * Whether an empty page of this feed may return the store's high-water mark
 * in place of the bookmark it was given.
 *
 * An empty page says that no tuple past the given bookmark exists now. A
 * tuple that does not exist now can come to exist only through a fact saved
 * later, and a later save receives a larger `fact_id` than the mark, because
 * the advisory lock above serializes the saves that assign them. That puts
 * the tuple past `[H]` only when the fact is one of the feed's own outputs,
 * so that its id lands in the tuple's bookmark.
 *
 * Every existential condition being negative and unnested is what makes that
 * hold: a negative condition only ever removes tuples as facts arrive, so the
 * only fact that can make a tuple appear is one in a match. A positive
 * condition breaks it, because the fact that satisfies the condition is not a
 * match and so is absent from the bookmark. So does a negation nested inside
 * a negation, which restores a tuple when its innermost fact arrives.
 *
 * `buildFeeds` produces neither shape: it joins a positive condition's
 * matches into the feed, and turns a nested negation into a restoring feed
 * whose restoring fact is a match. No feed therefore loses the bound, and a
 * specification that is not a feed keeps the bookmark it was given rather
 * than being trusted with one.
 *
 * The condition shape is not the whole of it. The argument above holds only
 * while every given is already stored, because a given is not an output
 * either: a given that arrives after the read can complete a tuple made only
 * of older facts. That half does not depend on the specification, so it is
 * read against the store rather than decided here, in `readHighWaterMark`.
 */
export function feedMayAdvanceBookmark(specification: Specification): boolean {
    const conditions = [
        ...flatten(specification.given, given => given.conditions ?? []),
        ...flatten(specification.matches, match => match.conditions)
    ];
    return conditions.every(condition =>
        !isExistentialCondition(condition) ||
        (!condition.exists && !nestsExistentialCondition(condition)));
}

function nestsExistentialCondition(condition: ExistentialCondition): boolean {
    return condition.matches.some(match =>
        match.conditions.some(nested => isExistentialCondition(nested)));
}

/**
 * The bookmark an empty page returns: the high-water mark when there is one
 * and it is past the bookmark the reader sent, and otherwise that bookmark
 * unchanged. A returned bookmark never names a position before the one it was
 * given, so a reader that takes it never re-reads a tuple it already has.
 */
function advanceBookmark(bookmark: string, highWaterMark: number | null): string {
    if (highWaterMark === null) {
        return bookmark;
    }
    const given = parseBookmarkPositions(bookmark);
    if (given === null) {
        return bookmark;
    }
    return compareBookmarkPositions([highWaterMark], given) > 0
        ? `${highWaterMark}`
        : bookmark;
}

/**
 * How far behind the high-water mark, in fact ids, a bookmark may be for a
 * feed read to walk newest first.
 *
 * `sqlFromFeed` offers a second join order for a feed whose bookmark bound
 * falls on an edge the written order reaches only after walking the feed
 * instance's history: a queue's completions feed walks every item of the
 * queue to find the completions past the bookmark. The newest-first order
 * starts from the edges past the bookmark instead, so it reads what was saved
 * since, in the whole store, rather than the instance's history. Neither is
 * cheaper in every case. Measured on a store of 352k facts, a caught-up read
 * of the completions feed of a 50,000-item queue costs 350,259 buffers
 * (120 ms) in the written order and 12 (0.17 ms) newest first. What newest
 * first pays grows with the edges past the bookmark that have the anchor's
 * role, each of which it probes: with 1,000 facts past the bookmark, all of
 * them queue items and completions, it costs 2,500 to 4,800 buffers
 * (1.6–3.2 ms), where the written order costs a 100-item queue 714 buffers
 * (0.5 ms); with blog facts past it, 7 buffers. The window caps that worst
 * case at about 1 ms over the written order for the smallest instances,
 * and leaves a reader further behind on the written order, as before.
 *
 * Both orders return the same rows, so the window decides cost, never
 * results.
 */
export const NEWEST_FIRST_WINDOW = 1000;

/**
 * The statement text to read newest first, or undefined to read in the
 * written order. Newest first needs the high-water mark, which is read only
 * when every given is stored; without it the written order serves, as it
 * did before.
 */
export function chooseNewestFirst(newestFirst: { sql: string; bound: number } | undefined, highWaterMark: number | null): string | undefined {
    if (!newestFirst || highWaterMark === null) {
        return undefined;
    }
    return highWaterMark - newestFirst.bound <= NEWEST_FIRST_WINDOW
        ? newestFirst.sql
        : undefined;
}

/**
 * The planner settings of a newest-first read.
 *
 * Pinning the join order with the collapse limits leaves Postgres to choose
 * how to join each pair, and a generic plan prices the bound
 * `successor_fact_id >= $n` at a third of the edge table. Against that many
 * rows it hashes the next edge's whole role, which reads the history newest
 * first exists to avoid, and the plan's cost passes `jit_above_cost`, so a
 * read that touches a dozen buffers spends 10 to 25 ms compiling itself
 * (measured with `random_page_cost` 4). The order is written for index probes
 * from a few rows, so its transaction allows nested loops only and no JIT.
 * `set_config(..., true)` is `SET LOCAL`: it ends with the transaction.
 *
 * `jit` exists only from PostgreSQL 11, and setting a parameter the server
 * does not have is an error, which would fail every caught-up read on
 * PostgreSQL 10. So `jit` is set through `pg_settings`: where the server has
 * no such parameter the subquery finds no row and sets nothing.
 */
const NEWEST_FIRST_CONFIG =
    "set_config('enable_hashjoin', 'off', true), set_config('enable_mergejoin', 'off', true), " +
    "(SELECT set_config(name, 'off', true) FROM pg_settings WHERE name = 'jit')";
export const NEWEST_FIRST_SETTINGS = `SELECT ${NEWEST_FIRST_CONFIG}`;

/**
 * Every planner setting of one feed read, as one statement.
 *
 * Each statement is a round trip to PostgreSQL, and a read waits for each one
 * in turn, so settings sent one at a time cost more than the read itself where
 * the database is across a network. `set_config(..., true)` is `SET LOCAL`,
 * and a `SELECT` carries as many of them as the read needs.
 *
 * `plan_cache_mode` is named only for a named statement: PostgreSQL 11 does
 * not have the parameter, and refuses a statement that mentions it.
 */
export function feedReadSettings(newestFirst: boolean, feedStatements: FeedStatementMode): string {
    return "SELECT " + [
        "set_config('join_collapse_limit', '1', true)",
        "set_config('from_collapse_limit', '1', true)",
        ...(newestFirst ? [NEWEST_FIRST_CONFIG] : []),
        ...(feedStatements === "named" ? ["set_config('plan_cache_mode', 'force_generic_plan', true)"] : [])
    ].join(", ");
}

/**
 * The first key of the advisory lock that serializes the saves which insert
 * facts.
 *
 * `fact.fact_id` is a `SERIAL`, so a save is given its ids when it inserts,
 * not when it commits. Two saves running at `READ COMMITTED` can therefore
 * commit out of id order: the one holding the lower id commits second, and
 * lands behind a feed bookmark that has already moved past it.
 *
 * A save takes this lock immediately before it inserts, so it cannot take an
 * id until every save holding a lower one has committed or rolled back. Ids
 * are then handed out in commit order, and no tuple can appear behind a
 * published position.
 *
 * The second key is `hashtext(lower(schema))`. The guarantee is about one
 * `fact_id` sequence, and each schema has its own, so stores on different
 * schemas of the same database have no reason to wait on each other.
 *
 * The schema is folded to lower case first because it reaches every other
 * statement as an unquoted identifier, which PostgreSQL folds the same way:
 * `public` and `PUBLIC` name one schema, so they have to key one lock. The
 * folding errs toward collision, and a collision costs the two stores that
 * share a key their concurrency, never correctness.
 *
 * The value is arbitrary. What matters is that every save, in every process
 * reaching the same schema, uses the same pair. Advisory locks occupy a
 * namespace of their own, so this cannot collide with a row or table lock.
 */
const saveFactsLockKey = 1263186513;

/**
 * How `PostgresStore.feed` sends a feed statement to PostgreSQL.
 *
 * `"named"` gives the statement a name derived from its own text, so the
 * driver parses it once per connection and PostgreSQL plans it once per
 * connection rather than once per read. `"unnamed"` sends it without a name
 * and sets no `plan_cache_mode`, which is what every release before this one
 * did.
 *
 * The setting exists because a transaction-mode pooler such as pgbouncer
 * rejects named statements unless it is configured to track them, and nothing
 * the server can read tells it what it is connected through. That is a
 * dimension along which deployments genuinely differ, so it is a setting
 * (Constitution, Article 1). The join order of the same statement does not
 * vary by deployment, which is why the two `SET LOCAL` collapse limits have no
 * setting beside them.
 *
 * `"named"` needs PostgreSQL 12 or later, which is where `plan_cache_mode`
 * was introduced. On an older server setting it fails before the feed
 * statement runs, so a deployment on one sets `"unnamed"`.
 */
export type FeedStatementMode = "named" | "unnamed";

/**
 * What a server that says nothing about `feedStatements` gets. Stated once,
 * so the configuration's default and the store's own cannot disagree
 * (Constitution, Article 2).
 */
export const defaultFeedStatements: FeedStatementMode = "named";

/**
 * Refuse a configuration whose feed statement mode names neither behavior.
 *
 * A policy file, a JavaScript caller, or an environment variable read into the
 * configuration can carry any string, and the TypeScript union stops none of
 * them. A value this module does not recognize denotes no behavior at all, and
 * silently falling back to either one would leave an operator who asked for
 * `"unnamed"` behind a pooler sending named statements. The guard stands where
 * the representation stops (Constitution, Article 3).
 *
 * Omitting the setting is how a server asks for the default, so absence is
 * accepted and only a stated value is screened.
 */
export function validateFeedStatements(
    feedStatements: FeedStatementMode | undefined
): FeedStatementMode {
    if (feedStatements === undefined) {
        return defaultFeedStatements;
    }
    if (feedStatements !== "named" && feedStatements !== "unnamed") {
        throw new RangeError(
            `feedStatements must be "named" or "unnamed", so it cannot be ` +
            `${JSON.stringify(feedStatements)}. Omit feedStatements to send ` +
            `feed statements named, or set it to "unnamed" behind a ` +
            `transaction-mode pooler that does not track prepared statements.`);
    }
    return feedStatements;
}

/**
 * The name a feed statement is sent under, derived from the statement itself.
 *
 * A prepared statement is identified on a connection by its name, so a name
 * and the text it stands for have to agree. Deriving the name from the text
 * leaves no second holder of which statements are prepared (Constitution,
 * Article 2): a change to the generator changes the text, which changes the
 * name, so a stale plan cannot be reached under a name the new text would use.
 *
 * SHA-1 is a 40-character digest, which with the prefix makes 45 characters,
 * inside PostgreSQL's 63-byte identifier limit. Nothing here rests on the
 * digest resisting an adversary; the statement text is the server's own.
 */
export function feedStatementName(sql: string): string {
    return `feed_${createHash('sha1').update(sql, 'utf8').digest('hex')}`;
}

export class PostgresStore implements Storage {
    private connectionFactory: ConnectionFactory;
    private factTypeMap: FactTypeMap = emptyFactTypeMap();
    private roleMap: RoleMap = emptyRoleMap();
    private idOrderValidatedPromise: Promise<boolean> | null = null;
    private readyPromise: Promise<void> | null = null;

    private readonly feedStatements: FeedStatementMode;
    private readonly feedLog: PostgresFeedLog | null;

    /**
     * `feedStatements` is screened here as well as in `JinagaServer.create`,
     * because this class is exported: a JavaScript caller can construct a
     * store directly and pass a third argument the TypeScript union would have
     * refused. A value reaching `feed` unscreened would take the named path
     * for everything that is not exactly `"unnamed"`, so a deployment that
     * meant to turn named statements off would find out at its first feed
     * read. One derivation, called at both boundaries, and the default is read
     * from `defaultFeedStatements` rather than restated in this signature
     * (Constitution, Articles 2 and 3).
     */
    constructor (
        pool: Pool,
        private schema: string,
        feedStatements?: FeedStatementMode,
        feedLog?: FeedLogTrigger | null
    ) {
        this.connectionFactory = new ConnectionFactory(pool);
        this.feedStatements = validateFeedStatements(feedStatements);
        // The feed log exists only when it is configured, and every hook below
        // asks for it first, so a store without one runs exactly the
        // statements it ran before the log existed.
        this.feedLog = feedLog
            ? new PostgresFeedLog({
                connectionFactory: this.connectionFactory,
                schema,
                feedStatements: this.feedStatements,
                loadFactTypesFromFeed: (feed, connection) => this.loadFactTypesFromFeed(feed, connection),
                loadRolesFromFeed: (feed, factTypes, connection) => this.loadRolesFromFeed(feed, factTypes, connection),
                idOrderValidated: () => this.idOrderValidated(),
                saveLockKey: saveFactsLockKey
            }, feedLog)
            : null;
    }

    /** The feed log's controls, or null when this store has no feed log. */
    get feedLogController(): FeedLogController | null {
        return this.feedLog;
    }

    /**
     * Stop the feed log's background work, and resolve once it has finished,
     * so that the pool this store was given can be ended after it.
     */
    close(): Promise<void> {
        return this.feedLog ? this.feedLog.close() : Promise.resolve();
    }

    /**
     * Resolves once the database holds what this store's statements need, and
     * rejects with one error naming what it lacks and how to supply it
     * (`schema-check.ts`): the save function `setup.sql` creates, which this
     * store's role must be able to EXECUTE, and, for a store that keeps feed
     * logs, the feed log's functions and its tables as this version writes
     * them. A store that keeps none needs UPDATE on the feed log's mark, when
     * the database has that table, because its purges clear it.
     *
     * A host awaits it before it accepts traffic (`JinagaServerInstance.ready`).
     * Saves, and feed reads of a store with feed logs, await it as well, so a
     * host that does not still gets this error from its first one rather than
     * PostgreSQL's own. An answer that the database is ready is kept; a
     * failure is not, so a database set up after the server started is used
     * without a restart.
     */
    ready(): Promise<void> {
        if (this.readyPromise === null) {
            this.readyPromise = this.connectionFactory
                .with(connection => checkSchema(connection, this.schema, this.feedLog !== null))
                // A store that keeps feed logs recovers them before its first
                // save is issued (`PostgresFeedLog.start`).
                .then(() => this.feedLog ? this.feedLog.start() : undefined)
                .catch(reason => {
                    this.readyPromise = null;
                    throw reason;
                });
        }
        return this.readyPromise;
    }
    
    /**
     * Save facts, assigning their ids in commit order.
     *
     * The insert takes the save lock first, so the saves that assign fact ids
     * run one at a time. The lock is transaction-scoped: a commit or a
     * rollback releases it, and a save that fails cannot strand the next one.
     *
     * This is what lets a feed bookmark mean "every tuple up to here". A
     * bookmark is a position in `fact_id` order, so a fact whose id is lower
     * than a position a reader has already passed would never be delivered to
     * that reader. Serializing the saves keeps that state from forming.
     *
     * Only the insert needs that guarantee. Resolving fact types, looking up
     * which facts already exist, resolving roles and storing public keys
     * assign no fact id, so they run before the lock is taken, each statement
     * committing on its own, and a save whose facts all exist already returns
     * without taking it at all. What they store names a type, a role or a
     * key, which a later save would store the same, so one that commits for a
     * save that then fails leaves nothing a reader can see.
     *
     * The lock, the insert of the facts, their edges, ancestors and
     * signatures, and the commit are one call, sent in one message and run as
     * one transaction (`insertFactsUnderSaveLock`). The lock is therefore held
     * only while PostgreSQL works, never while the backend waits for this
     * process to send its next statement. A save that held it across round
     * trips held it for as long as this process's event loop took to turn,
     * and every other save waited that long.
     *
     * Because the existence check does not run under the lock, a concurrent
     * save can insert a fact this one has just found absent. The insert then
     * violates `ux_fact`, and `ConnectionFactory` retries the whole save on a
     * unique violation; the next attempt's existence check finds the fact and
     * inserts nothing. That is the same race this save path ran before the
     * lock existed, and the same mechanism answers it.
     */
    async save(envelopes: FactEnvelope[]): Promise<FactEnvelope[]> {
        if (envelopes.length > 0) {
            const facts = distinctFacts(envelopes.map(e => e.fact));
            if (facts.some(f => !f.hash || !f.type)) {
                throw new Error('Attempted to save a fact with no hash or type.');
            }
            await this.ready();
            for (let attempt = 0; ; attempt++) {
                const epoch = this.feedLog?.epoch ?? null;
                try {
                    return await this.saveOnce(facts, envelopes, epoch);
                }
                catch (error: any) {
                    // A later process started on this schema and fenced this
                    // one's saves (`PostgresFeedLog.restart`). Nothing was
                    // inserted: recover again and save under the new epoch.
                    if (this.feedLog && error?.code === fencedErrorCode && attempt < 3) {
                        await this.feedLog.restart(epoch);
                        continue;
                    }
                    throw error;
                }
            }
        }
        else {
            return [];
        }
    }

    private async saveOnce(facts: FactRecord[], envelopes: FactEnvelope[], epoch: number | null): Promise<FactEnvelope[]> {
        const feedLog = this.feedLog;
        const { newEnvelopes } = await this.connectionFactory.withThen(async (connection): Promise<{
            newEnvelopes: FactEnvelope[];
            factTypes: FactTypeMap;
            roles: RoleMap;
            logged: LoggedFact[];
        }> => {
            const factTypes = await storeFactTypes(facts, this.factTypeMap, connection, this.schema);
            const existingFacts = await findExistingFacts(facts, factTypes, connection, this.schema);
            const newFacts = sortByPredecessor(
                facts.filter(f => !hasFact(existingFacts, f.hash, ensureGetFactTypeId(factTypes, f.type))));
            if (newFacts.length === 0) {
                return {
                    newEnvelopes: [],
                    factTypes,
                    roles: emptyRoleMap(),
                    logged: []
                };
            }

            // `addRole` mutates the inner map it is given and
            // `copyRoleMap` leaves those shared, so a shallow copy would
            // put a role id into the store's own map before this save
            // has succeeded, where a concurrent save through this store
            // would read it. The ids this save assigns stay local until
            // it succeeds and `mergeRoleMaps` takes them, as in
            // `readAsIfSaved`.
            const roles = await storeRoles(newFacts, factTypes, deepCopyRoleMap(this.roleMap), connection, this.schema);

            // For each new fact, find all of the signatures that were provided.
            const signaturesByFact = signaturesOf(envelopes);
            const newEnvelopes = newFacts.map(fact => ({
                fact,
                signatures: signaturesByFact.get(factKey(fact)) ?? []
            }));
            const publicKeys = await storePublicKeys(newEnvelopes, connection, this.schema);
            const signatures = newEnvelopes.flatMap(envelope => envelope.signatures.map(signature => ({
                fact: envelope.fact,
                publicKeyId: getPublicKeyId(publicKeys, signature.publicKey),
                signature: signature.signature
            })));

            // Outstanding from just before the insert until its facts are
            // pending, or, if it fails, until they are looked up: the save
            // may have committed and lost its reply (`PostgresFeedLog.failed`).
            const ticket: SaveTicket | null = feedLog ? feedLog.issue() : null;
            let inserted: FactMap;
            try {
                inserted = await insertFactsUnderSaveLock(newFacts, signatures, factTypes, connection, roles, this.schema, epoch, ticket ? ticket.token : null);
            }
            catch (error) {
                if (feedLog && ticket) {
                    feedLog.failed(ticket, newFacts);
                }
                throw error;
            }
            const logged = newFacts.map(fact => ({
                id: inserted.get(fact.hash)!.get(ensureGetFactTypeId(factTypes, fact.type))!,
                type: fact.type,
                hash: fact.hash
            }));
            if (feedLog && ticket) {
                await feedLog.returned(ticket, logged);
            }
            return {
                newEnvelopes,
                factTypes,
                roles,
                logged
            };
        }, async (connection, committed) => {
            this.factTypeMap = mergeFactTypes(this.factTypeMap, committed.factTypes);
            this.roleMap = mergeRoleMaps(this.roleMap, committed.roles);
            if (feedLog && committed.logged.length > 0) {
                // After the commit, so that the logs append only
                // committed tuples; on the save's own connection, so that
                // a logged save checks out one connection, not one per
                // statement; and before returning, so that the observers
                // the caller notifies next read logs that already hold
                // them. Work that fails here stays pending and reruns in
                // the background.
                await feedLog.afterSave(committed.logged, connection);
            }
            return committed;
        });
        return newEnvelopes;
    }

    /**
     * Read the projected results of a specification.
     *
     * One read sees one graph. Every statement runs on one connection inside
     * one `REPEATABLE READ` transaction, whose snapshot is taken by its first
     * statement: the type and role lookups, the parent query, each child
     * query, and the load of the projected facts. A save that commits during
     * the read is in all of them or none of them. The graph the read returns
     * is one the store held at or after the call; feeds and inverses carry an
     * observer forward from there.
     *
     * Every id the read sees belongs to a committed row, so the fact types and
     * roles it discovers are merged into the store's caches afterwards.
     */
    async read(start: FactReference[], specification: Specification, maxRows?: number | null): Promise<ProjectedResult[]> {
        const { results, factTypes, roleMap } = await this.connectionFactory.with(connection =>
            inTransaction(connection, beginSnapshot, () =>
                this.readInSnapshot(start, specification, connection, maxRows ?? null)));
        this.factTypeMap = mergeFactTypes(this.factTypeMap, factTypes);
        this.roleMap = mergeRoleMaps(this.roleMap, roleMap);
        return results;
    }

    /**
     * Whether `read` would return any result.
     *
     * A distribution check needs one bit: whether a rule's user query names the
     * reader. `read` answers it with a `REPEATABLE READ` transaction, the query,
     * a load of the facts the query projects when there are any, and a
     * `COMMIT`. The check runs for each rule asked, on every `POST /feeds`,
     * every feed page and every `/read`, so those statements are most of what a
     * crowd opening at once sends PostgreSQL (#403).
     *
     * When this store's caches already hold every fact type and role the
     * specification names, and the type of every start fact, the answer takes
     * one statement outside a transaction: `SELECT EXISTS` over the query
     * `read` would have sent. One statement reads one graph on its own, so the
     * snapshot a transaction would take buys nothing.
     *
     * When any of those names is unknown, the answer comes from `read`, inside
     * its snapshot, and no `SELECT EXISTS` is sent. Looking the ids up first
     * and then sending the statement would read two graphs: the builder leaves
     * out a negative condition on a type the store has never seen, so a save
     * that commits between the lookup and the statement, adding both the fact
     * that admits a user and the first fact of the type that excludes them,
     * would be seen in part, and the user admitted when neither graph admits
     * them. `read` holds both in one snapshot, and it adds every type and role
     * it finds to the caches, so once they are all stored the next check takes
     * the one statement.
     *
     * A type no fact has ever had is never cached, because the lookup returns
     * only rows that exist. A rule that names one -- excluding removed members
     * before anyone has been removed, say -- is therefore decided by `read`
     * every time until the first such fact is saved. Absence is not remembered:
     * the next save can add it.
     */
    async exists(start: FactReference[], specification: Specification): Promise<boolean> {
        // One read of each cache, so the statement is built from the same maps
        // the check was made against.
        const factTypes = this.factTypeMap;
        const roleMap = this.roleMap;
        if (!namesAreKnown(start, specification, factTypes, roleMap)) {
            return (await this.read(start, specification)).length > 0;
        }

        const composer = resultSqlFromSpecification(start, specification, factTypes, roleMap, this.schema);
        if (composer === null) {
            return false;
        }

        // Only the root query decides this. `read` composes one result per row
        // of the root query, and a child query projects into those results
        // rather than adding or removing any, so the root query matching
        // nothing is exactly `read` returning nothing.
        const { sqlQuery } = composer.getSqlQueries();
        const { rows } = await this.connectionFactory.with(connection =>
            connection.query(`SELECT EXISTS (${sqlQuery.sql}) AS answer`, sqlQuery.parameters));
        return rows.length > 0 && rows[0].answer === true;
    }

    private async readInSnapshot(start: FactReference[], specification: Specification, connection: PoolClient, maxRows: number | null): Promise<{
        results: ProjectedResult[];
        factTypes: FactTypeMap;
        roleMap: RoleMap;
    }> {
        const factTypes = await resolveFactTypes(getAllFactTypes(specification), this.factTypeMap, connection, this.schema);
        const roleMap = await resolveRoles(specification, factTypes, deepCopyRoleMap(this.roleMap), connection, this.schema);

        // If any of the start facts are not known types, the specification cannot be satisfied.
        if (start.filter(f => getFactTypeId(factTypes, f.type) === undefined).length > 0) {
            return { results: [], factTypes, roleMap };
        }

        const composer = resultSqlFromSpecification(start, specification, factTypes, roleMap, this.schema);
        if (composer === null) {
            return { results: [], factTypes, roleMap };
        }

        const resultSets = await executeQueryTree(composer.getSqlQueries(), connection, maxRows);

        // Load the facts that the results project, with their ancestors.
        const factReferences: FactReference[] = composer.findFactReferences(resultSets);
        const projectionFactTypes = await resolveFactTypes(
            factReferences.map(r => r.type), factTypes, connection, this.schema);
        const { envelopes, discoveredFactTypes } = await loadEnvelopes(factReferences, projectionFactTypes, connection, this.schema);
        const results = composer.compose(resultSets, envelopes.map(envelope => envelope.fact));
        return {
            results,
            factTypes: mergeFactTypes(projectionFactTypes, discoveredFactTypes),
            roleMap
        };
    }

    /**
     * Read as though `staged` had been saved, without saving it.
     *
     * The staged facts are written on one connection inside one transaction
     * that is always rolled back, so the rows they add are visible to this
     * read and to nothing else.
     *
     * Every map this method touches is local to the call. A fact type or role
     * inserted here is given its id by a transaction that does not commit, so
     * an id that reached `factTypeMap` or `roleMap` would name a row that does
     * not exist. `addFactType` and `addRole` mutate the map they are given,
     * and `copyRoleMap` leaves the inner maps shared, which is why the role
     * map is copied with `deepCopyRoleMap`.
     */
    async readAsIfSaved(staged: FactEnvelope[], start: FactReference[], specification: Specification): Promise<ProjectedResult[]> {
        const facts = distinctFacts(staged.map(e => e.fact));
        if (facts.some(f => !f.hash || !f.type)) {
            throw new Error('Attempted to stage a fact with no hash or type.');
        }

        return await this.connectionFactory.withRolledBackTransaction(async (connection) => {
            let factTypes = await storeFactTypes(facts, copyFactTypeMap(this.factTypeMap), connection, this.schema);
            let roleMap = deepCopyRoleMap(this.roleMap);
            // Only the facts this call inserts are staged. One the store
            // already held keeps its id, and stays visible everywhere.
            let stagedFactIds: number[] = [];
            if (facts.length > 0) {
                const existingFacts = await findExistingFacts(facts, factTypes, connection, this.schema);
                const newFacts = sortByPredecessor(
                    facts.filter(f => !hasFact(existingFacts, f.hash, ensureGetFactTypeId(factTypes, f.type))));
                if (newFacts.length > 0) {
                    roleMap = await storeRoles(newFacts, factTypes, roleMap, connection, this.schema);
                    const allFacts = await insertFactsEdgesAndAncestors(newFacts, factTypes, existingFacts, connection, roleMap, this.schema);
                    stagedFactIds = newFacts.map(f => {
                        const factId = getFactId(allFacts, f.hash, ensureGetFactTypeId(factTypes, f.type));
                        if (factId === undefined) {
                            throw new Error(`Staged fact ${f.type} ${f.hash} was not inserted.`);
                        }
                        return factId;
                    });
                }
            }

            factTypes = await resolveFactTypes(getAllFactTypes(specification), factTypes, connection, this.schema);
            roleMap = await resolveRoles(specification, factTypes, roleMap, connection, this.schema);

            // If any of the start facts are not known types, the specification cannot be satisfied.
            if (start.filter(f => getFactTypeId(factTypes, f.type) === undefined).length > 0) {
                return [];
            }

            const composer = resultSqlFromSpecification(start, specification, factTypes, roleMap, this.schema, stagedFactIds);
            if (composer === null) {
                return [];
            }

            // No cap. This read answers a write rule's tail, whose size is
            // the rule's business and not the client's (#236).
            const resultSets = await executeQueryTree(composer.getSqlQueries(), connection, null);
            const factReferences: FactReference[] = composer.findFactReferences(resultSets);
            const projectionFactTypes = await resolveFactTypes(
                factReferences.map(r => r.type), factTypes, connection, this.schema);
            const { envelopes } = await loadEnvelopes(factReferences, projectionFactTypes, connection, this.schema);
            return composer.compose(resultSets, envelopes.map(envelope => envelope.fact));
        });
    }

    /**
     * Reports whether the database has validated that every edge runs from a
     * lower fact id to a higher one.
     *
     * A feed page's bookmark bound can drop the branch of an output that
     * another output sits above only while that holds, so the answer comes
     * from the database's own record of it, the
     * `ck_edge_successor_after_predecessor` constraint, rather than from
     * configuration or from a second copy kept in step by hand.
     *
     * The answer is read once and held for the store's lifetime. Only DDL can
     * change it, and the repair script's DDL is transactional, so a validated
     * constraint stays validated. The first read happens on the first feed
     * because `JinagaServer.create` is synchronous and has no startup hook.
     * The promise rather than its value is cached, so concurrent first feeds
     * ask the database once.
     */
    private idOrderValidated(): Promise<boolean> {
        if (this.idOrderValidatedPromise === null) {
            this.idOrderValidatedPromise = this.readIdOrderValidated()
                .catch(reason => {
                    // A read that failed is not an answer, so it is not kept.
                    // Caching the rejection would make one unreachable moment
                    // the store's permanent state.
                    this.idOrderValidatedPromise = null;
                    throw reason;
                });
        }
        return this.idOrderValidatedPromise;
    }

    private async readIdOrderValidated(): Promise<boolean> {
        return await this.connectionFactory.with(async (connection) => {
            const { rows }: { rows: { convalidated: boolean }[] } = await connection.query(
                'SELECT convalidated FROM pg_constraint' +
                ' WHERE conname = \'ck_edge_successor_after_predecessor\'' +
                ' AND conrelid = $1::regclass',
                [`${this.schema}.edge`]);
            if (rows.length === 0) {
                Trace.warn(`The ${this.schema}.edge table has no ck_edge_successor_after_predecessor constraint, ` +
                    `so this schema predates the fact id order invariant and feed pages keep their redundant bounds. ` +
                    `Run setup.sql to add the constraint.`);
                return false;
            }
            if (!rows[0].convalidated) {
                const { rows: counts }: { rows: { violations: string }[] } = await connection.query(
                    `SELECT count(*) AS violations FROM ${this.schema}.edge` +
                    ' WHERE successor_fact_id < predecessor_fact_id');
                const violations = Number(counts[0].violations);
                Trace.warn(`The ${this.schema}.edge constraint ck_edge_successor_after_predecessor is not validated, ` +
                    `and ${violations} edge${violations === 1 ? '' : 's'} run from a higher fact id to a lower one, ` +
                    `so feed pages keep their redundant bounds. ` +
                    (violations === 0
                        ? `Run setup.sql to validate the constraint.`
                        : `Run repair-edge-order.sql to restore the order, which also validates the constraint.`));
                return false;
            }
            return true;
        });
    }

    /**
     * Reads one page of a feed, in the join order the generator wrote.
     *
     * `generateJoins` in `specification-sql.ts` decides the join order: it
     * starts at the hashed given and walks outward, bounding each hop on the
     * edge column that brings its output in. A feed with several outputs and
     * negative conditions references `fact` and `edge` 10 to 23 times, which
     * is well past the default `join_collapse_limit` and `from_collapse_limit`
     * of 8, so the planner re-derives that decision on every read. The search
     * costs 20 to 70 ms for a statement that executes in 1 to 5 ms, and the
     * order it lands on is sometimes worse than the written one. The cost is
     * per read rather than per change, and clients re-read feeds on timers, so
     * an idle deployment pays it continuously.
     *
     * Collapsing both limits to 1 makes the planner follow the order already
     * in the statement. The settings end with the transaction, so they
     * reach this statement and nothing else that uses the pooled connection
     * afterward. The alternative, an `ALTER DATABASE` setting an operator
     * applies, is a second holder of the generator's decision that lives in
     * the data volume and is absent from a new one.
     *
     * The statement text is unchanged, and there is no option: the written
     * order does not vary by deployment.
     *
     * Pinning the order removed the join-order search and left the rest of
     * planning, which grows with the number of joins: about 1 to 1.5 ms per
     * join on a production deployment, where statements of 54 joins and more
     * were 39% of the feed reads and 71% of the planning time, and planning as
     * a whole was half of what the replicator spent. Every parameter of a feed
     * read is a `$n` placeholder, so one feed sends one statement text on
     * every read, from every reader, and one plan would serve all of them.
     *
     * So the statement is sent named, which `node-postgres` parses once per
     * connection, and the transaction asks for the generic plan. Without
     * `force_generic_plan`, PostgreSQL plans a named statement for itself on
     * each of its first five executions on a connection before it will
     * consider a generic one, and a feed read once a minute across a pool
     * reaches its fifth execution on a given connection roughly an hour later,
     * and again after every reconnect. Measured against the custom plan on the
     * production deployment, the generic plan of each feed statement had an
     * identical node count and executed in 0.82 to 0.98 of the time.
     *
     * `plan_cache_mode` is set beside the two collapse limits, so it
     * reaches this statement and nothing else that uses the pooled connection
     * afterward. Unlike the collapse limits this one does have a setting, for
     * the one thing the server cannot read off its own connection: behind a
     * transaction-mode pooler that does not track prepared statements, a named
     * statement fails with `prepared statement "feed_..." does not exist`.
     * `feedStatements: "unnamed"` sends the statement without a name, and
     * it is also what a server on PostgreSQL 11 or older needs, since
     * `plan_cache_mode` arrived in 12.
     */
    async feed(feed: Specification, start: FactReference[], bookmark: string): Promise<FactFeed> {
        if (!this.feedLog && isLogBookmark(bookmark)) {
            // A position in a log this store does not keep (the log was
            // turned off since the reader was served from it). It says
            // nothing about fact ids, so replay from the start, as a store
            // with the log does for a log bookmark it cannot place.
            bookmark = "";
        }
        if (this.feedLog) {
            await this.ready();
            const outcome = await this.feedLog.read(feed, start, bookmark);
            if ("served" in outcome) {
                return outcome.served;
            }
            bookmark = outcome.fallbackBookmark;
        }
        const began = performance.now();
        const factTypes: FactTypeMap = await this.loadFactTypesFromFeed(feed);
        const roleMap: RoleMap = await this.loadRolesFromFeed(feed, factTypes);
        const idOrderValidated = await this.idOrderValidated();
        const sql = sqlFromFeed(feed, start, this.schema, bookmark, 100, factTypes, roleMap, idOrderValidated);
        if (!sql) {
            return {
                tuples: [],
                bookmark
            };
        }

        // A page with no tuples used to return the bookmark it was given, so a
        // reader of a feed that matches nothing kept the empty bookmark and
        // walked the whole feed on every read. Read the high-water mark first,
        // so that a fact committed between the two reads carries an id above
        // it and the tuple that fact completes still sorts past the mark,
        // whether or not the feed query saw it. It is read outside the feed's
        // own transaction, which is where the next statement's join order is
        // pinned, and needs no snapshot in common with it.
        const highWaterMark = feedMayAdvanceBookmark(feed)
            ? await this.readHighWaterMark(start, factTypes)
            : null;

        // Near the head, walk from the edges past the bookmark rather than
        // from the given; see `chooseNewestFirst`.
        const newestFirst = chooseNewestFirst(sql.newestFirst, highWaterMark);
        const text = newestFirst ?? sql.sql;
        const { rows } = await this.connectionFactory.withTransaction(async (connection) => {
            await connection.query(feedReadSettings(newestFirst !== undefined, this.feedStatements));
            if (this.feedStatements === "unnamed") {
                return await connection.query(text, sql.parameters);
            }
            return await connection.query(
                { name: feedStatementName(text), text },
                sql.parameters);
        });
        const tuples = rows.map(row => loadFactTuple(sql.labels, row));
        if (this.feedLog) {
            this.feedLog.observeFallback(feed, start, bookmark, tuples, performance.now() - began);
        }
        return {
            tuples,
            bookmark: tuples.length > 0
                ? tuples[tuples.length - 1].bookmark
                : advanceBookmark(bookmark, highWaterMark)
        };
    }

    /**
     * The largest `fact_id` a reader can see, or null when the store holds no
     * facts, or when a given of this read is not stored.
     *
     * The last value of the sequence will not do. `readAsIfSaved` stages facts
     * in a transaction that never commits, which consumes ids no reader ever
     * sees, so the mark has to come from the rows themselves.
     *
     * A given is not an output, so its id lands in no tuple's bookmark. A
     * reader may read a feed whose given is not stored yet, and when that fact
     * arrives it can complete a tuple made only of facts already below the
     * mark, which a reader holding the mark would then skip. The mark is
     * therefore offered only when every given was already stored.
     *
     * Both are read in one statement, so that they share a snapshot. A given
     * saved after that snapshot does not count as stored under a mark taken
     * from it, and one that does count has an id at or below that mark. Were
     * it read afterwards, a given could arrive between the two reads and count
     * as stored under a mark that precedes it.
     */
    private async readHighWaterMark(start: FactReference[], factTypes: FactTypeMap): Promise<number | null> {
        const givens = uniqueFactReferences(start);
        // A type the store has never seen holds no facts, so a given of that
        // type is not stored and no statement is needed to say so.
        if (givens.some(given => getFactTypeId(factTypes, given.type) === undefined)) {
            return null;
        }
        const factValues = givens.map((given, i) =>
            `(\$${i * 2 + 1}, \$${i * 2 + 2}::integer)`);
        const factParameters = flatten(givens, (given) =>
            [given.hash, getFactTypeId(factTypes, given.type)]);
        const sql =
            `SELECT (SELECT max(fact_id) FROM ${this.schema}.fact) AS high_water_mark` +
            (givens.length === 0
                ? ', 0 AS given_count'
                : ', (SELECT count(DISTINCT (f.fact_type_id, f.hash))' +
                  ` FROM ${this.schema}.fact f` +
                  ' JOIN (VALUES ' + factValues.join(', ') + ') AS v (hash, fact_type_id)' +
                  '   ON v.fact_type_id = f.fact_type_id AND v.hash = f.hash) AS given_count');
        const { rows } = await this.connectionFactory.with(async (connection) => {
            return await connection.query(sql, factParameters);
        });
        const row = rows[0];
        if (!row || Number(row.given_count) !== givens.length) {
            return null;
        }
        const highWaterMark = row.high_water_mark;
        return highWaterMark === null || highWaterMark === undefined
            ? null
            : Number(highWaterMark);
    }

    /**
     * The ids of the feed's fact types, loading those not yet cached. With a
     * connection, on that one: the feed log's write path holds the save's
     * connection and must not wait for a second.
     */
    async loadFactTypesFromFeed(feed: Specification, connection?: PoolClient): Promise<FactTypeMap> {
        const factTypes = this.factTypeMap;
        const unknownFactTypes = getAllFactTypes(feed)
            .filter(factType => !factTypes.has(factType));
        if (unknownFactTypes.length > 0) {
            const loadedFactTypes = connection
                ? await loadFactTypes(unknownFactTypes, connection, this.schema)
                : await this.connectionFactory.with(async (connection) => {
                    return await loadFactTypes(unknownFactTypes, connection, this.schema);
                });
            const merged = mergeFactTypes(this.factTypeMap, loadedFactTypes);
            this.factTypeMap = merged;
            return merged;
        }
        return factTypes;
    }

    async loadFactTypesFromSpecification(specification: Specification): Promise<FactTypeMap> {
        const factTypes = this.factTypeMap;
        const unknownFactTypes = getAllFactTypes(specification)
            .filter(factType => !factTypes.has(factType));
        if (unknownFactTypes.length > 0) {
            const loadedFactTypes = await this.connectionFactory.with(async (connection) => {
                return await loadFactTypes(unknownFactTypes, connection, this.schema);
            });
            const merged = mergeFactTypes(this.factTypeMap, loadedFactTypes);
            this.factTypeMap = merged;
            return merged;
        }
        return factTypes;
    }

    async loadRolesFromSpecification(specification: Specification, factTypes: FactTypeMap): Promise<RoleMap> {
        const roleMap = this.roleMap;
        const unknownRoles = getAllRoles(specification)
            .filter(r => getFactTypeId(factTypes, r.successorType))
            .map(r => ({
                successor_type_id: getFactTypeId(factTypes, r.successorType)!,
                role: r.name
            }))
            .filter(r => r.successor_type_id && !hasRole(roleMap, r.successor_type_id, r.role));
        if (unknownRoles.length > 0) {
            const loadedRoles = await this.connectionFactory.with(async (connection) => {
                return await loadRoles(unknownRoles, roleMap, connection, this.schema);
            });
            const merged = mergeRoleMaps(this.roleMap, loadedRoles);
            this.roleMap = merged;
            return merged;
        }
        return roleMap;
    }

    async loadRolesFromFeed(feed: Specification, factTypes: FactTypeMap, connection?: PoolClient): Promise<RoleMap> {
        const roleMap = this.roleMap;
        const unknownRoles = getAllRoles(feed)
            .map(r => ({
                successor_type_id: getFactTypeId(factTypes, r.successorType)!,
                role: r.name
            }))
            .filter(r => r.successor_type_id && !hasRole(roleMap, r.successor_type_id, r.role));
        if (unknownRoles.length > 0) {
            const loadedRoles = connection
                ? await loadRoles(unknownRoles, roleMap, connection, this.schema)
                : await this.connectionFactory.with(async (connection) => {
                    return await loadRoles(unknownRoles, roleMap, connection, this.schema);
                });
            const merged = mergeRoleMaps(this.roleMap, loadedRoles);
            this.roleMap = merged;
            return merged;
        }
        return roleMap;
    }

    async whichExist(references: FactReference[]): Promise<FactReference[]> {
        if (references.length === 0) {
            return [];
        }

        const factTypes = await this.loadFactTypesFromReferences(references);

        const sql =
            'SELECT f.fact_type_id, f.hash ' +
            `FROM ${this.schema}.fact f ` +
            `JOIN ${unnestReferences} AS v (hash, fact_type_id) ` +
            '  ON v.fact_type_id = f.fact_type_id AND v.hash = f.hash ';
        const result: ExistsResult = await this.connectionFactory.with(async (connection) => {
            return await connection.query(sql, referenceParameters(references, factTypes));
        });

        const found = result.rows.reduce(
            (map, row) => addFact(map, row.hash, row.fact_type_id, 0),
            emptyFactMap()
        );
        const existing = references.filter(r => {
            const factTypeId = factTypes.get(r.type);
            return factTypeId !== undefined && hasFact(found, r.hash, factTypeId);
        });
        return existing;
    }

    async load(references: FactReference[]): Promise<FactEnvelope[]> {
        if (references.length === 0) {
            return [];
        }

        const factTypes = await this.loadFactTypesFromReferences(references);
        const { envelopes, discoveredFactTypes } = await this.connectionFactory.with(async (connection) => {
            return await loadEnvelopes(references, factTypes, connection, this.schema);
        });
        this.factTypeMap = mergeFactTypes(this.factTypeMap, discoveredFactTypes);
        return envelopes;
    }

    private async loadFactTypesFromReferences(references: FactReference[]): Promise<FactTypeMap> {
        const factTypes = this.factTypeMap;
        const newFactTypes = references
            .map(reference => reference.type)
            .filter(type => !factTypes.has(type))
            .filter(distinct);
        if (newFactTypes.length > 0) {
            const loadedFactTypes = await this.connectionFactory.with(async (connection) => {
                return await loadFactTypes(newFactTypes, connection, this.schema);
            });
            const mergedFactTypes = mergeFactTypes(factTypes, loadedFactTypes);
            this.factTypeMap = mergedFactTypes;
            return mergedFactTypes;
        }
        return factTypes;
    }

    async purge(purgeConditions: Specification[]): Promise<number> {
        // Purge all conditions on one root type in a single statement,
        // so that no condition deletes the triggers of another.
        const conditionsByGivenType = new Map<string, Specification[]>();
        for (const specification of purgeConditions) {
            const givenType = specification.given[0].label.type;
            const group = conditionsByGivenType.get(givenType) ?? [];
            group.push(specification);
            conditionsByGivenType.set(givenType, group);
        }

        const commands: { sql: string, parameters: (string | number)[] }[] = [];
        for (const specifications of conditionsByGivenType.values()) {
            let factTypes = this.factTypeMap;
            let roleMap = this.roleMap;
            for (const specification of specifications) {
                factTypes = await this.loadFactTypesFromSpecification(specification);
                roleMap = await this.loadRolesFromSpecification(specification, factTypes);
            }

            const purgeCommand = purgeSqlFromSpecifications(specifications, factTypes, roleMap, this.schema);
            if (purgeCommand) {
                commands.push(purgeCommand);
            }
        }
        if (commands.length === 0) {
            return 0;
        }
        return await this.deleteForPurge(async connection => {
            let count = 0;
            for (const { sql, parameters } of commands) {
                const result = await connection.query(sql, parameters);
                count += result.rowCount || 0;
            }
            return count;
        });
    }

    async purgeDescendants(purgeRoot: FactReference, triggers: FactReference[]): Promise<number> {
        const factTypes = await this.loadFactTypesFromReferences([ purgeRoot, ...triggers ]);
        if (!factTypes.has(purgeRoot.type) || triggers.some(t => !factTypes.has(t.type))) {
            return 0;
        }

        const parameters = [
            factTypes.get(purgeRoot.type),
            purgeRoot.hash,
            ...triggers.map(t => [ factTypes.get(t.type), t.hash ]).flat()
        ];

        const purgeCommand: string = purgeDescendantsSql(triggers.length, this.schema);

        return await this.deleteForPurge(async connection => {
            const result = await connection.query(purgeCommand, parameters);
            return result.rowCount || 0;
        });
    }

    /**
     * Run a purge's deletes, in one transaction. A log holds tuples of facts
     * and does not follow a purge, so a store that keeps logs runs them
     * through the log, which evicts every log in the same transaction
     * (`PostgresFeedLog.purge`). A store that keeps none clears the mark in
     * the same transaction (`clearFeedLogMark`), so the logs an earlier
     * store left are evicted when a store that keeps logs next starts.
     */
    private async deleteForPurge(deletes: (connection: PoolClient) => Promise<number>): Promise<number> {
        if (this.feedLog) {
            return await this.feedLog.purge(deletes);
        }
        return await this.connectionFactory.withTransaction(async connection => {
            const count = await deletes(connection);
            if (count > 0) {
                await clearFeedLogMark(connection, this.schema);
            }
            return count;
        });
    }

    async loadBookmark(feed: string): Promise<string> {
        const sql = `SELECT bookmark FROM ${this.schema}.bookmark WHERE feed = $1`;
        const result = await this.connectionFactory.with(async (connection) => {
            return await connection.query(sql, [feed]);
        });
        if (result.rows.length === 0) {
            return "";
        }
        return result.rows[0].bookmark;
    }

    async saveBookmark(feed: string, bookmark: string): Promise<void> {
        const sql = `
            INSERT INTO ${this.schema}.bookmark (feed, bookmark)
            VALUES ($1, $2)
            ON CONFLICT (feed) DO UPDATE SET bookmark = EXCLUDED.bookmark
        `;
        await this.connectionFactory.with(async (connection) => {
            await connection.query(sql, [feed, bookmark]);
        });
    }

    getMruDate(specificationHash: string): Promise<Date | null> {
        return Promise.resolve(null);
    }
    
    setMruDate(specificationHash: string, mruDate: Date): Promise<void> {
        return Promise.resolve();
    }
}

/**
 * Load the given references, and their ancestors, on one connection.
 *
 * The caller supplies the fact type map and decides what to do with the types
 * the rows reveal, so a caller reading inside an uncommitted transaction can
 * keep those ids out of the store's caches.
 */
async function loadEnvelopes(references: FactReference[], factTypes: FactTypeMap, connection: PoolClient, schema: string): Promise<{
    envelopes: FactEnvelope[];
    discoveredFactTypes: FactTypeMap;
}> {
    if (references.length === 0) {
        return { envelopes: [], discoveredFactTypes: emptyFactTypeMap() };
    }

    const factValues = references.map((f, i) =>
        `(\$${i * 2 + 1}, \$${i * 2 + 2}::integer)`);
    const factParameters = flatten(references, (f) =>
        [f.hash, factTypes.get(f.type)]);
    const sql =
        'SELECT f.fact_type_id, f.name, f.hash, f.data, f.date_learned, s.public_key, s.signature ' +
        'FROM (SELECT f.fact_id, f.fact_type_id, t.name, f.hash, f.data, f.date_learned ' +
            `FROM ${schema}.fact f ` +
            `JOIN ${schema}.fact_type t ` +
            '  ON f.fact_type_id = t.fact_type_id ' +
            'JOIN (VALUES ' + factValues.join(', ') + ') AS v (hash, fact_type_id) ' +
            '  ON v.fact_type_id = f.fact_type_id AND v.hash = f.hash ' +
            'UNION ' +
            'SELECT f2.fact_id, f2.fact_type_id, t.name, f2.hash, f2.data, f2.date_learned ' +
            `FROM ${schema}.fact f1 ` +
            'JOIN (VALUES ' + factValues.join(', ') + ') AS v (hash, fact_type_id) ' +
            '  ON v.fact_type_id = f1.fact_type_id AND v.hash = f1.hash ' +
            `JOIN ${schema}.ancestor a ` +
            '  ON a.fact_id = f1.fact_id ' +
            `JOIN ${schema}.fact f2 ` +
            '  ON f2.fact_id = a.ancestor_fact_id ' +
            `JOIN ${schema}.fact_type t ` +
            '  ON t.fact_type_id = f2.fact_type_id) as f ' +
        'LEFT JOIN (SELECT p.public_key, s.signature, s.fact_id ' +
            `FROM ${schema}.signature s ` +
            `JOIN ${schema}.public_key p ` +
            '  ON p.public_key_id = s.public_key_id) as s ' +
        'ON s.fact_id = f.fact_id ' +
        'ORDER BY f.fact_id, s.public_key;';
    const result: AncestorResult = await connection.query(sql, factParameters);
    const discoveredFactTypes = result.rows.reduce(
        (factTypes, r) => addFactType(factTypes, r.name, r.fact_type_id),
        emptyFactTypeMap()
    );
    const records = result.rows.map((r) => {
        const { fields, predecessors }: { fields: {}, predecessors: PredecessorCollection } = r.data as any;
        const fact: PostgresFactRecord = {
            type: r.name,
            hash: r.hash,
            fields,
            predecessors,
            timestamp: r.date_learned
        };
        const signature: FactSignature = {
            publicKey: r.public_key,
            signature: r.signature
        };
        return {
            fact,
            signature
        }
    });
    // Group the records by fact type and hash.
    const envelopes: FactEnvelope[] = records.reduce((acc: FactEnvelope[], record) => {
        // Because the records are sorted by fact ID, we can just look at the last envelope.
        const last = acc.length > 0 ? acc[acc.length - 1] : undefined;
        if (last && last.fact.type === record.fact.type && last.fact.hash === record.fact.hash) {
            last.signatures.push(record.signature);
        }
        else if (record.signature.signature === null) {
            acc.push({
                fact: record.fact,
                signatures: []
            });
        }
        else {
            acc.push({
                fact: record.fact,
                signatures: [record.signature]
            });
        }
        return acc;
    }, []);
    // Assuming that the facts were inserted in topological order, they don't need to be sorted.
    return { envelopes, discoveredFactTypes };
}

/**
 * Run a result query and its children, holding every row of each in memory.
 *
 * `maxRows`, when given, is how many rows **one statement** may return before
 * the read is refused. A read composes one statement for its own matches and
 * one for each projected collection, and each is capped on its own, so a read
 * that is served can return more rows in total than the cap. The refusal says
 * which statement passed it, because that is the part of the specification a
 * client has to narrow.
 *
 * The statement asks for one row more than the cap, so a statement that would
 * exceed it is recognized from the rows themselves rather than from a second
 * count, and the database stops reading the moment it has them. The refusal
 * throws, so the children of an over-cap statement are never sent: a read
 * either returns its complete result or an error, and it is never truncated
 * (Constitution, Article 3).
 *
 * With no cap the statement is sent exactly as
 * `generateResultSqlQuery` composed it, which is what every read did before
 * the cap existed (#236).
 *
 * `path` names the projected collections this statement sits under, outermost
 * first. It is empty for the read's own matches.
 */
async function executeQueryTree(sqlQueryTree: SqlQueryTree, connection: PoolClient, maxRows: number | null, path: string[] = []): Promise<ResultSetTree> {
    const sqlQuery = sqlQueryTree.sqlQuery;
    const sql = maxRows === null ? sqlQuery.sql : `${sqlQuery.sql} LIMIT ${maxRows + 1}`;
    const { rows: dataRows } = await connection.query(sql, sqlQuery.parameters);
    if (maxRows !== null && dataRows.length > maxRows) {
        const subject = path.length === 0
            ? "This read's own matches"
            : `The projected collection ${[...path].reverse().map(name => JSON.stringify(name)).join(" of ")} of this read`;
        throw new PayloadTooLarge(
            `${subject} matched more than ${maxRows} rows, which is the most any one statement ` +
            `of a read may return; a read's projected collections are each counted against that ` +
            `cap separately. Narrow the specification, or read it as a feed, which is paged.`);
    }
    const rows: ResultSetRow[] = dataRows.map(dataRow => {
        const row = sqlQuery.labels.reduce((acc, label) => {
            const fact: ResultSetFact = {
                hash: dataRow[`hash${label.index}`],
                factId: dataRow[`id${label.index}`],
                data: dataRow[`data${label.index}`],
                timestamp: dataRow[`timestamp${label.index}`],
            };
            return {
                ...acc,
                [label.index]: fact
            };
        }, {} as ResultSetRow);
        return row;
    });
    const resultSets: ResultSetTree = {
        resultSet: rows,
        childResultSets: []
    };
    for (const child of sqlQueryTree.childQueries) {
        const childResultSet = await executeQueryTree(child, connection, maxRows, [...path, child.name]);
        resultSets.childResultSets.push({
            name: child.name,
            ...childResultSet
        });
    }
    return resultSets;
}

function predecessorTypes(predecessor: FactReference[] | FactReference): string[] {
    if (Array.isArray(predecessor)) {
        return predecessor.map(p => p.type);
    }
    return [predecessor.type];
}

function predecessorCollectionTypes(predecessors: PredecessorCollection): string[] {
    return Object.keys(predecessors).flatMap(key => predecessorTypes(predecessors[key]));
}

async function storeFactTypes(facts: FactRecord[], factTypes: FactTypeMap, connection: PoolClient, schema: string) {
    const newFactTypes = facts
        .flatMap(fact => [fact.type, ...predecessorCollectionTypes(fact.predecessors)])
        .filter(type => !factTypes.has(type))
        .filter(distinct);
    if (newFactTypes.length === 0) {
        return factTypes;
    }

    // Look up existing fact types
    const loadedFactTypes = await loadFactTypes(newFactTypes, connection, schema);
    const remainingNames = newFactTypes.filter(type => !loadedFactTypes.has(type));
    if (remainingNames.length === 0) {
        return mergeFactTypes(loadedFactTypes, factTypes);
    }

    // Insert new fact types
    const insertSql = `INSERT INTO ${schema}.fact_type (name) SELECT unnest($1::text[])` +
        ' RETURNING fact_type_id, name;';
    const { rows: newRows }: FactTypeResult = await connection.query(insertSql, [remainingNames]);
    if (newRows.length !== remainingNames.length) {
        throw new Error('Failed to insert all new fact types.');
    }
    const allFactTypes = newRows.reduce(
        (map, row) => addFactType(map, row.name, row.fact_type_id),
        mergeFactTypes(loadedFactTypes, factTypes)
    );
    return allFactTypes;
}

async function loadFactTypes(factTypeNames: string[], connection: PoolClient, schema: string) {
    const lookUpSql = `SELECT name, fact_type_id FROM ${schema}.fact_type WHERE name=ANY($1);`;
    const { rows: existingRows }: FactTypeResult = await connection.query(lookUpSql, [factTypeNames]);
    const factTypeIds = existingRows.reduce(
        (map, row) => addFactType(map, row.name, row.fact_type_id),
        emptyFactTypeMap()
    );
    return factTypeIds;
}

/**
 * Whether the maps given already name everything the query would otherwise
 * have to look up: every fact type and role the specification names, and the
 * type of every start fact.
 *
 * It reads no cache of its own, so the caller decides which state of the maps
 * the answer is about, and can build the statement from that same state.
 */
function namesAreKnown(start: FactReference[], specification: Specification, factTypes: FactTypeMap, roleMap: RoleMap): boolean {
    if (getAllFactTypes(specification).some(factType => !factTypes.has(factType))) {
        return false;
    }
    if (start.some(f => getFactTypeId(factTypes, f.type) === undefined)) {
        return false;
    }
    return getAllRoles(specification).every(role => {
        const successorTypeId = getFactTypeId(factTypes, role.successorType);
        return successorTypeId !== undefined && hasRole(roleMap, successorTypeId, role.name);
    });
}

// Resolve fact type names on the given connection, merging into the map
// supplied rather than into any shared cache.
async function resolveFactTypes(typeNames: string[], factTypes: FactTypeMap, connection: PoolClient, schema: string): Promise<FactTypeMap> {
    const unknownFactTypes = typeNames
        .filter(distinct)
        .filter(factType => !factTypes.has(factType));
    if (unknownFactTypes.length === 0) {
        return factTypes;
    }
    const loadedFactTypes = await loadFactTypes(unknownFactTypes, connection, schema);
    return mergeFactTypes(factTypes, loadedFactTypes);
}

// Resolve a specification's roles on the given connection. The role map passed
// in is the caller's own, so loadRoles may add to it in place.
async function resolveRoles(specification: Specification, factTypes: FactTypeMap, roleMap: RoleMap, connection: PoolClient, schema: string): Promise<RoleMap> {
    const unknownRoles = getAllRoles(specification)
        .filter(r => getFactTypeId(factTypes, r.successorType))
        .map(r => ({
            successor_type_id: getFactTypeId(factTypes, r.successorType)!,
            role: r.name
        }))
        .filter(r => r.successor_type_id && !hasRole(roleMap, r.successor_type_id, r.role));
    if (unknownRoles.length === 0) {
        return roleMap;
    }
    return await loadRoles(unknownRoles, roleMap, connection, schema);
}

async function storeRoles(facts: FactRecord[], factTypes: FactTypeMap, roleMap: RoleMap, connection: PoolClient, schema: string) {
    // Find distinct roles
    const roles = flatten(facts, fact => {
        const successor_type_id = ensureGetFactTypeId(factTypes, fact.type);
        return Object.keys(fact.predecessors).map(role => ({
            role,
            successor_type_id
        }));
    }).filter((role, index, array) => array.findIndex(r =>
        r.role === role.role &&
        r.successor_type_id === role.successor_type_id
    ) === index);

    if (roles.length > 0) {
        // Look up existing roles
        const roleIds = await loadRoles(roles, roleMap, connection, schema);
        const remainingRoles = roles.filter(role => !hasRole(
            roleIds, role.successor_type_id, role.role));
        if (remainingRoles.length === 0) {
            return roleIds;
        }

        // Insert new roles
        const insertSql = `INSERT INTO ${schema}.role (name, defining_fact_type_id)` +
            ` SELECT name, defining_fact_type_id FROM ${unnestRoles} AS v (name, defining_fact_type_id)` +
            ' RETURNING role_id, name, defining_fact_type_id;';
        const { rows: newRows }: RoleResult = await connection.query(insertSql, roleParameters(remainingRoles));
        if (newRows.length !== remainingRoles.length) {
            throw new Error('Failed to insert all new roles.');
        }
        const allRoleIds = newRows.reduce(
            (map, row) => addRole(map, row.defining_fact_type_id, row.name, row.role_id),
            roleIds
        );
        return allRoleIds;
    }
    else {
        return roleMap;
    }
}

async function loadRoles(roles: { role: string; successor_type_id: number; }[], roleMap: RoleMap, connection: PoolClient, schema: string) {
    const lookUpSql = 'SELECT role.name, role.defining_fact_type_id, role.role_id' +
        ` FROM ${schema}.role` +
        ` JOIN ${unnestRoles} AS v (name, defining_fact_type_id)` +
        ' ON v.name = role.name AND v.defining_fact_type_id = role.defining_fact_type_id;';
    const { rows }: RoleResult = await connection.query(lookUpSql, roleParameters(roles));
    const roleIds = rows.reduce(
        (map, row) => addRole(map, row.defining_fact_type_id, row.name, row.role_id),
        roleMap
    );
    return roleIds;
}

/**
 * Rows a statement reads from array parameters, one array per column.
 *
 * A VALUES list takes a bind parameter per value, and one statement accepts
 * at most 65,535 of them, so a lookup or insert written that way bounded the
 * batch it served. These take two parameters however many rows they carry.
 */
const unnestReferences = 'unnest($1::text[], $2::integer[])';
const unnestRoles = 'unnest($1::text[], $2::integer[])';

/** Fact references as the hashes and fact type ids `unnestReferences` reads. */
function referenceParameters(references: FactReference[], factTypes: FactTypeMap): [string[], (number | null)[]] {
    return [
        references.map(r => r.hash),
        references.map(r => factTypes.get(r.type) ?? null)
    ];
}

/** Roles as the names and defining fact type ids `unnestRoles` reads. */
function roleParameters(roles: { role: string; successor_type_id: number; }[]): [string[], number[]] {
    return [
        roles.map(r => r.role),
        roles.map(r => r.successor_type_id)
    ];
}

async function findExistingFacts(facts: FactRecord[], factTypes: FactTypeMap, connection: PoolClient, schema: string) {
    if (facts.length > 0) {
        const factReferences: FactReference[] = facts.flatMap(fact => [
            ...predecessorsOf(fact),
            fact
        ]);
        const sql = 'SELECT fact_id, fact.fact_type_id, fact.hash' +
            ` FROM ${schema}.fact` +
            ` JOIN ${unnestReferences} AS v (hash, fact_type_id)` +
            ' ON v.fact_type_id = fact.fact_type_id AND v.hash = fact.hash;';
        const { rows }: FactResult = await connection.query(sql, referenceParameters(factReferences, factTypes));
        const existingFacts = rows.reduce(
            (map, row) => addFact(map, row.hash, row.fact_type_id, row.fact_id),
            emptyFactMap()
        );
        return existingFacts;
    }
    else {
        return emptyFactMap();
    }
}

/**
 * A key that two references share exactly when `factReferenceEquals` holds
 * between them. JSON keeps it unambiguous whatever characters the type or the
 * hash holds.
 */
function factKey(reference: FactReference): string {
    return JSON.stringify([reference.hash, reference.type]);
}

/**
 * The facts with each reference's repeats removed, keeping the first
 * occurrence, in the order given. A save can carry tens of thousands of facts,
 * so this is one pass over a set rather than a search of the batch per fact.
 */
function distinctFacts(facts: FactRecord[]): FactRecord[] {
    const seen = new Set<string>();
    return facts.filter(fact => {
        const key = factKey(fact);
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
}

/**
 * The signatures each fact of a batch carries, by `factKey`: those of every
 * envelope of that fact, in the order the envelopes were given.
 */
function signaturesOf(envelopes: FactEnvelope[]): Map<string, FactSignature[]> {
    const signatures = new Map<string, FactSignature[]>();
    for (const envelope of envelopes) {
        const key = factKey(envelope.fact);
        const existing = signatures.get(key);
        if (existing) {
            existing.push(...envelope.signatures);
        }
        else {
            signatures.set(key, [...envelope.signatures]);
        }
    }
    return signatures;
}

/**
 * Orders a batch so that every fact follows the predecessors it is inserted
 * with.
 *
 * The facts are inserted in the order this returns them, so each one takes a
 * `fact_id` above its predecessors'. That is what lets a feed page's bookmark
 * bound rest on one output fact rather than on all of them, and what the
 * `ck_edge_successor_after_predecessor` constraint enforces from then on. The
 * guarantee across batches comes from the save lock (#203); this is the
 * guarantee within one.
 *
 * A predecessor outside the batch is already in the database, so it already
 * has a lower id, and the sorter is told to treat it as placed rather than
 * wait for a fact that will never arrive. A fact the sorter cannot place
 * despite that is still returned, after the ones it placed, so no batch loses
 * a fact to this ordering.
 */
function sortByPredecessor(facts: FactRecord[]): FactRecord[] {
    if (facts.length < 2) {
        return facts;
    }
    const sorter = new TopologicalSorter<FactRecord | null>();
    const batch = new Set<string>(facts.map(factKey));
    facts.forEach(fact => predecessorsOf(fact)
        .filter(predecessor => !batch.has(factKey(predecessor)))
        .forEach(predecessor => sorter.markAsVisited(predecessor, null)));
    const sorted = sorter.sort(facts, (_, fact) => fact)
        .filter((fact): fact is FactRecord => fact !== null);
    if (sorted.length === facts.length) {
        return sorted;
    }
    const placed = new Set<string>(sorted.map(factKey));
    return sorted.concat(facts.filter(fact => !placed.has(factKey(fact))));
}

/**
 * A signature to insert with the new fact it signs, its public key already
 * stored.
 */
interface SignatureRecord {
    fact: FactReference;
    publicKeyId: number | undefined;
    signature: string;
}

/**
 * Inserts a batch without taking the save lock. Only `readAsIfSaved` does
 * this: its transaction always rolls back, so the ids it takes never commit.
 */
async function insertFactsEdgesAndAncestors(facts: FactRecord[], factTypes: FactTypeMap, existingFacts: FactMap, connection: PoolClient, roles: RoleMap, schema: string) {
    if (facts.length === 0) {
        return emptyFactMap();
    }

    const { sql, parameters } = sqlInsertFacts(facts, [], roles, factTypes, schema);
    const { rows }: FactResult = await connection.query(sql, [parameters]);
    return addInsertedFacts(rows, facts, existingFacts);
}

/**
 * Takes the save lock and inserts a batch, its edges, ancestors and
 * signatures, in one call that is its own transaction.
 *
 * `jinaga_insert_under_save_lock` (`setup.sql`) takes the lock and then runs
 * the insert as a query of its own, so the insert's snapshot is taken after
 * the lock is granted. The connection must not be inside a transaction block:
 * the call then commits as it completes, inside PostgreSQL, and the lock is
 * never held while the backend waits on this process.
 */
async function insertFactsUnderSaveLock(facts: FactRecord[], signatures: SignatureRecord[], factTypes: FactTypeMap, connection: PoolClient, roles: RoleMap, schema: string, epoch: number | null, token: string | null) {
    const { sql, parameters } = sqlInsertFacts(facts, signatures, roles, factTypes, schema);
    const { rows }: FactResult = await connection.query(
        'SELECT fact_id, fact_type_id, hash' +
        ' FROM public.jinaga_insert_under_save_lock($1::integer, $2::text, $3::text, $4::text[], $5::bigint, $6::uuid);',
        [saveFactsLockKey, schema, sql, parameters, epoch, token]);
    return addInsertedFacts(rows, facts, emptyFactMap());
}

function addInsertedFacts(rows: FactResult["rows"], facts: FactRecord[], existingFacts: FactMap) {
    if (rows.length !== facts.length) {
        throw new Error('Failed to insert all new facts.');
    }
    return rows.reduce(
        (map, row) => addFact(map, row.hash, row.fact_type_id, row.fact_id),
        existingFacts
    );
}

/**
 * A column of values the insert statement reads: the values are appended to
 * the statement's one parameter, and the expression returned reads them back
 * as an array of `type`.
 */
type Column = (values: (string | number | undefined)[], type: string) => string;

/**
 * The statement that inserts a batch, and the values it reads.
 *
 * Every value is an element of one `text[]` parameter, `$1`, laid out column
 * by column. The statement reads each column as one slice of it, cast to the
 * column's type, and unnests the columns into rows. One parameter can be
 * passed through `jinaga_insert_under_save_lock` whatever the size of the
 * batch, and the batch is not bounded by the 65,535 bind parameters one
 * statement accepts.
 *
 * The statement reads `$1` a fixed number of times, not once per value: the
 * planner replaces each reference with a copy of the whole array, so a
 * reference per value would take memory in the square of the batch.
 */
function sqlInsertFacts(facts: FactRecord[], signatures: SignatureRecord[], roles: RoleMap, factTypes: FactTypeMap, schema: string) {
    const parameters: (string | null)[] = [];
    const column: Column = (values, type) => {
        const first = parameters.length + 1;
        parameters.push(...values.map(value => value === undefined ? null : String(value)));
        return `($1::text[])[${first}:${parameters.length}]::${type}[]`;
    };

    // The insert reads the facts in the order `sortByPredecessor` put them,
    // so that their ids follow it. A SELECT with no ORDER BY has no order to
    // rely on, so the ordinal unnest gives each fact orders the insert.
    const ctes = [
`new_fact AS (
    SELECT hash, fact_type_id, data, ordinal
    FROM unnest(
        ${column(facts.map(f => f.hash), 'text')},
        ${column(facts.map(f => ensureGetFactTypeId(factTypes, f.type)), 'integer')},
        ${column(facts.map(f => JSON.stringify({
            fields: f.fields,
            predecessors: canonicalPredecessors(f.predecessors)
        })), 'jsonb')}
    ) WITH ORDINALITY AS fv (hash, fact_type_id, data, ordinal)
)`,
`inserted_fact AS (
    INSERT INTO ${schema}.fact (hash, fact_type_id, data)
    SELECT hash, fact_type_id, data
    FROM new_fact
    ORDER BY ordinal
    RETURNING fact_id, fact_type_id, hash
)`
    ];
    const edgeRecords = flatten(facts, fact => makeEdgeRecords(fact));
    if (edgeRecords.length > 0) {
        ctes.push(...sqlInsertEdgesAndAncestors(facts, edgeRecords, factTypes, roles, column, schema));
    }
    if (signatures.length > 0) {
        ctes.push(...sqlInsertSignatures(signatures, factTypes, column, schema));
    }
    const sql = `WITH ${ctes.join(',\n')}
SELECT fact_id, fact_type_id, hash
FROM inserted_fact;`;
    return { sql, parameters };
}

/**
 * The edges and ancestors of a batch, inserted in the statement that inserts
 * its facts.
 *
 * Each predecessor or ancestor reference names either a fact of this batch,
 * found in `inserted_fact`, or a fact already in the store, found in `fact`.
 * The batch is joined set-wise, so the planner can hash it. A reference the
 * batch does not hold is looked up in `fact` by a lateral subquery correlated
 * on `(hash, fact_type_id)`, which PostgreSQL runs once per such reference as
 * a probe of the unique index on those columns, however many references the
 * batch carries.
 *
 * These were a join of the VALUES list to `inserted_fact UNION ALL fact`.
 * With two or more references the planner hash-joined the list to that union
 * and scanned all of `fact`, once for the edges and once for the ancestors,
 * under the save lock, so a save of a fact with two predecessors cost time
 * linear in the size of the store.
 *
 * The lookup stays inside the insert statement, rather than taking ids found
 * by an earlier one, so that it sees every fact committed before the
 * statement starts: a predecessor another save commits while this one waits
 * for the save lock, or one committed during `readAsIfSaved`, which takes no
 * lock.
 *
 * A reference that resolves to neither inserts no row, as before.
 */
function sqlInsertEdgesAndAncestors(facts: FactRecord[], edgeRecords: EdgeRecord[], factTypes: FactTypeMap, roles: RoleMap, column: Column, schema: string): string[] {
    const successorTypeIds = edgeRecords.map(e => ensureGetFactTypeId(factTypes, e.successor_type));
    const ancestors = ancestorRecords(facts);
    const edgeColumns = [
        column(edgeRecords.map(e => e.successor_hash), 'text'),
        column(successorTypeIds, 'integer'),
        column(edgeRecords.map(e => e.predecessor_hash), 'text'),
        column(edgeRecords.map(e => ensureGetFactTypeId(factTypes, e.predecessor_type)), 'integer'),
        column(edgeRecords.map((e, i) => getRoleId(roles, successorTypeIds[i], e.role)), 'integer')
    ];
    const ancestorColumns = [
        column(ancestors.map(a => a.fact.hash), 'text'),
        column(ancestors.map(a => factTypes.get(a.fact.type)), 'integer'),
        column(ancestors.map(a => a.ancestor.hash), 'text'),
        column(ancestors.map(a => factTypes.get(a.ancestor.type)), 'integer')
    ];

    return [
`new_edge AS (
    SELECT successor_hash, successor_fact_type_id, predecessor_hash, predecessor_fact_type_id, role_id
    FROM unnest(${edgeColumns.join(', ')})
        AS ev (successor_hash, successor_fact_type_id, predecessor_hash, predecessor_fact_type_id, role_id)
)`,
`new_ancestor AS (
    SELECT hash, fact_type_id, ancestor_hash, ancestor_fact_type_id
    FROM unnest(${ancestorColumns.join(', ')})
        AS av (hash, fact_type_id, ancestor_hash, ancestor_fact_type_id)
)`,
`inserted_edge AS (
    INSERT INTO ${schema}.edge
        (role_id, successor_fact_id, predecessor_fact_id)
    SELECT
        new_edge.role_id,
        successor.fact_id,
        COALESCE(batch.fact_id, stored.fact_id)
    FROM new_edge
    JOIN inserted_fact AS successor
        ON successor.hash = new_edge.successor_hash
        AND successor.fact_type_id = new_edge.successor_fact_type_id
    LEFT JOIN inserted_fact AS batch
        ON batch.hash = new_edge.predecessor_hash
        AND batch.fact_type_id = new_edge.predecessor_fact_type_id
    LEFT JOIN LATERAL (
        SELECT stored_fact.fact_id
        FROM ${schema}.fact AS stored_fact
        WHERE batch.fact_id IS NULL
            AND stored_fact.hash = new_edge.predecessor_hash
            AND stored_fact.fact_type_id = new_edge.predecessor_fact_type_id
    ) AS stored ON true
    WHERE COALESCE(batch.fact_id, stored.fact_id) IS NOT NULL
    ON CONFLICT DO NOTHING
)`,
`ancestor_id AS (
    SELECT
        fact.fact_id,
        COALESCE(batch.fact_id, stored.fact_id) AS ancestor_fact_id
    FROM new_ancestor
    JOIN inserted_fact AS fact
        ON fact.hash = new_ancestor.hash
        AND fact.fact_type_id = new_ancestor.fact_type_id
    LEFT JOIN inserted_fact AS batch
        ON batch.hash = new_ancestor.ancestor_hash
        AND batch.fact_type_id = new_ancestor.ancestor_fact_type_id
    LEFT JOIN LATERAL (
        SELECT stored_fact.fact_id
        FROM ${schema}.fact AS stored_fact
        WHERE batch.fact_id IS NULL
            AND stored_fact.hash = new_ancestor.ancestor_hash
            AND stored_fact.fact_type_id = new_ancestor.ancestor_fact_type_id
    ) AS stored ON true
    WHERE COALESCE(batch.fact_id, stored.fact_id) IS NOT NULL
)`,
`inserted_ancestor AS (
    INSERT INTO ${schema}.ancestor
        (fact_id, ancestor_fact_id)
        SELECT ancestor_id.fact_id, ancestor_id.ancestor_fact_id
        FROM ancestor_id
    UNION ALL
        SELECT ancestor_id.fact_id, ancestor.ancestor_fact_id
        FROM ancestor_id
        JOIN ${schema}.ancestor
            ON ancestor.fact_id = ancestor_id.ancestor_fact_id
    ON CONFLICT DO NOTHING
)`
    ];
}

/**
 * The signatures of a batch's new facts, inserted in the statement that
 * inserts the facts, so that a fact never commits without them.
 */
function sqlInsertSignatures(signatures: SignatureRecord[], factTypes: FactTypeMap, column: Column, schema: string): string[] {
    const signatureColumns = [
        column(signatures.map(s => s.fact.hash), 'text'),
        column(signatures.map(s => ensureGetFactTypeId(factTypes, s.fact.type)), 'integer'),
        column(signatures.map(s => s.publicKeyId), 'integer'),
        column(signatures.map(s => s.signature), 'text')
    ];
    return [
`new_signature AS (
    SELECT hash, fact_type_id, public_key_id, signature
    FROM unnest(${signatureColumns.join(', ')})
        AS sv (hash, fact_type_id, public_key_id, signature)
)`,
`inserted_signature AS (
    INSERT INTO ${schema}.signature
        (fact_id, public_key_id, signature)
    SELECT signed.fact_id, new_signature.public_key_id, new_signature.signature
    FROM new_signature
    JOIN inserted_fact AS signed
        ON signed.hash = new_signature.hash
        AND signed.fact_type_id = new_signature.fact_type_id
    ON CONFLICT DO NOTHING
)`
    ];
}

function ancestorRecords(facts: FactRecord[]): { fact: FactReference, ancestor: FactReference }[] {
    const recursivePredecessors = ancestorsWithin(facts);
    return facts.flatMap(fact => {
        const factReference: FactReference = { hash: fact.hash, type: fact.type };
        const ancestorReferences: FactReference[] = recursivePredecessors(factReference);
        return ancestorReferences.map(ancestor => (
            {
                fact: factReference,
                ancestor
            }
        ));
    });
}

/**
 * The ancestors of a reference that a batch reaches: the predecessors of each
 * fact of the batch with that reference, each followed by its own ancestors
 * within the batch, repeats included. The batch is indexed once and each
 * reference's ancestors are computed once, so the cost is the size of the
 * output rather than a scan of the batch per reference.
 *
 * The lists this returns are shared between calls. Callers must not mutate
 * them.
 */
function ancestorsWithin(facts: FactRecord[]): (factReference: FactReference) => FactReference[] {
    const factsByKey = new Map<string, FactRecord[]>();
    for (const fact of facts) {
        const key = factKey(fact);
        const existing = factsByKey.get(key);
        if (existing) {
            existing.push(fact);
        }
        else {
            factsByKey.set(key, [fact]);
        }
    }
    const ancestorsByKey = new Map<string, FactReference[]>();
    const recursivePredecessors = (factReference: FactReference): FactReference[] => {
        const key = factKey(factReference);
        const known = ancestorsByKey.get(key);
        if (known) {
            return known;
        }
        const ancestors = (factsByKey.get(key) ?? []).flatMap(fact => {
            const predecessorReferences = predecessorsOf(fact);
            const ancestorReferences = predecessorReferences.flatMap(recursivePredecessors);
            return [...predecessorReferences, ...ancestorReferences];
        });
        ancestorsByKey.set(key, ancestors);
        return ancestors;
    };
    return recursivePredecessors;
}

async function storePublicKeys(envelopes: FactEnvelope[], connection: PoolClient, schema: string) {
    // Look up existing fact types
    const publicKeys = flatten(envelopes, e => e.signatures.map(s => s.publicKey))
        .filter(distinct);
    if (publicKeys.length === 0) {
        return emptyPublicKeyMap();
    }
    const lookUpSql = `SELECT public_key, public_key_id FROM ${schema}.public_key WHERE public_key=ANY($1);`;
    const { rows: existingRows }: PublicKeyResult = await connection.query(lookUpSql, [publicKeys]);
    const publicKeyIds = existingRows.reduce(
        (map, row) => addFactType(map, row.public_key, row.public_key_id),
        emptyPublicKeyMap()
    );
    const remainingPublicKeys = publicKeys.filter(pk => !publicKeyIds.has(pk));
    if (remainingPublicKeys.length === 0) {
        return publicKeyIds;
    }

    // Insert new public keys
    const insertSql = `INSERT INTO ${schema}.public_key (public_key) SELECT unnest($1::text[])` +
        ' RETURNING public_key, public_key_id;';
    const { rows: newRows }: PublicKeyResult = await connection.query(insertSql, [remainingPublicKeys]);
    if (newRows.length !== remainingPublicKeys.length) {
        throw new Error('Failed to insert all new public keys.');
    }
    const allPublicKeyIds = newRows.reduce(
        (map, row) => addFactType(map, row.public_key, row.public_key_id),
        publicKeyIds
    );
    return allPublicKeyIds;
}

function predecessorsOf(fact: FactRecord): FactReference[] {
    const references = Object.values(fact.predecessors).flatMap(predecessor =>
        Array.isArray(predecessor) ? predecessor : [predecessor]
    );
    return references;
}