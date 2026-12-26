import { Handler, Request } from "express";
import {
    AuthenticationNoOp,
    Authorization,
    AuthorizationNoOp,
    AuthorizationRules,
    ContentDeclarations,
    DistributionRules,
    FactManager,
    FactReference,
    FeedCache,
    FetchConnection,
    Fork,
    HttpNetwork,
    Jinaga,
    MemoryStore,
    Model,
    Network,
    NetworkNoOp,
    ObservableSourceImpl,
    PassThroughFork,
    PersistentFork,
    ProjectedResult,
    PurgeConditions,
    ReferencesByName,
    Specification,
    Storage,
    SyncStatusNotifier,
    Trace,
    TransientFork,
    UserIdentity,
    validatePurgeSpecification,
    WebClient
} from "jinaga";
import { Pool } from "pg";

import { AuthenticationDevice } from "./authentication/authentication-device";
import { AuthenticationSession } from "./authentication/authentication-session";
import { AuthorizationKeystore, CreationAuthorizer, FeedDistributionDecision, FeedResult, SubscriptionAuthorizer } from "./authorization/authorization-keystore";
import { ConfiguredContentPolicy } from "./content/content-policy";
import { ContentPolicy, ContentService } from "./content/content-service";
import { DeclaredContentPolicy } from "./content/declared-content-policy";
import { MemoryContentIndex } from "./content/memory-content-index";
import { FileSystemObjectStore } from "./content/object-store";
import { PostgresContentIndex } from "./content/postgres-content-index";
import { FeedLogConfig, feedLogTrigger } from "./feeds/feed-log/config";
import { FeedLogTrigger } from "./feeds/feed-log/demand";
import { FeedStreamSessionConfig } from "./feeds/feed-stream-session";
import { traceFeedUsage } from "./feeds/feed-usage";
import { authenticationChallenge } from "./http/authentication-challenge";
import { ContentRateLimit, ContentRateLimiter, validateContentRateLimit } from "./http/content-rate-limit";
import { validateMaxLineBytes } from "./http/line-reader";
import { HttpRouter, RequestUser } from "./http/router";
import { Keystore } from "./keystore";
import { NotifyingStore, StoreObservableSource } from "./notifying-store";
import { CappedReadStore, readWithRowCap, validateMaxReadRows } from "./read-cap";
import { FeedLogController } from "./postgres/feed-log";
import { PostgresKeystore } from "./postgres/postgres-keystore";
import { PostgresQueue } from "./postgres/postgres-queue";
import { FeedStatementMode, PostgresStore, validateFeedStatements } from "./postgres/postgres-store";


export type JinagaServerConfig = {
    pgStore?: string | Pool,
    pgStoreSchema?: string,
    pgKeystore?: string | Pool,
    pgKeystoreSchema?: string,
    upstreamReplicators?: string[],
    httpTimeoutSeconds?: number,
    queueProcessingDelayMs?: number,
    model?: Model,
    authorization?: (a: AuthorizationRules) => AuthorizationRules,
    distribution?: (d: DistributionRules) => DistributionRules,
    purgeConditions?: (p: PurgeConditions) => PurgeConditions,
    /**
     * What the content-bearing fact types declare about their objects: which
     * field carries the content hash, how large an object may be, and which
     * media types it may have (MD-1 to MD-3).
     *
     * A policy file reaches this through `RuleSet.contentDeclarations`, and a
     * TypeScript application through the model builder. Both produce the same
     * `ContentDeclarations`, so the declaration is stated once and this server
     * holds no content configuration of its own (Constitution, Article 2).
     *
     * Every declared type needs an authorization rule, because a fact nobody
     * may create can carry no object (MD-4). A configuration that declares one
     * without a rule fails at startup rather than at the first upload.
     */
    contentDeclarations?: ContentDeclarations,
    /**
     * The directory this server keeps content objects in. Uploaded bytes are
     * staged inside it and committed under their content hash (#275).
     *
     * The content routes are mounted only when this and `contentDeclarations`
     * are both given: without a place to put an object there is nothing for a
     * write to do, and without a declaration no fact names one. A server
     * configured with neither behaves exactly as it did before they existed.
     */
    contentDirectory?: string,
    /**
     * How fast one caller may make content requests (NF-3). A caller that has
     * spent a minute's worth is answered 429 with `Retry-After`, before the
     * request reaches the content logic, so a throttled request says nothing
     * about the key it named.
     *
     * A caller is an authenticated identity, or, for a request that carries
     * none, the remote address Express resolves under the host's own
     * `trust proxy` setting. One bucket per caller covers every content
     * request they make, an upload and a read alike (#341): the rate is how
     * fast a caller may reach the content logic, and which route they reach it
     * through is not another axis of it.
     *
     * Omit it to leave content requests unlimited. A `requestsPerMinute` that
     * is not a positive integer denotes no usable rate, and server creation
     * throws a `RangeError`.
     */
    contentRateLimit?: ContentRateLimit,
    origin?: string | string[] | ((origin: string, callback: (err: Error | null, allow?: boolean) => void) => void),
    /**
     * Tuning for the per-connection feed streaming session
     * (/feeds/:hash with Accept: application/x-jinaga-feed-stream).
     * See FeedStreamSessionConfig for the available limits and defaults,
     * including how long a stream may stay open (`streamTimeoutMs`) and how
     * often it writes to an idle reader (`heartbeatIntervalMs`), which is what
     * a deployment behind an ingress that swallows the client's disconnect
     * shortens.
     */
    feedStream?: Partial<FeedStreamSessionConfig>,
    /**
     * Maximum number of bytes in a single line of a POST /save body sent as
     * application/x-jinaga-graph-v1. That route reads the request stream
     * directly, so no Express body-parser limit applies to it; a line over
     * this limit is refused with 413 and nothing from the request is saved.
     * Omit it to use the line reader's own default of 16 MiB. A value that
     * is not a positive integer within the safe integer range denotes no
     * usable bound, and server creation throws a `RangeError`.
     */
    maxSaveLineBytes?: number,
    /**
     * How many rows one statement of a `POST /read` may return before the read
     * is refused with 413 (#236). Defaults to 100,000.
     *
     * A read holds every row of its result in memory at once, so a
     * client-supplied specification that matches a large part of the graph
     * made the server hold all of it. A read that would pass the cap fails
     * instead: it is never truncated, so a read either returns its complete
     * result or an error, and a read under the cap is unchanged. The refusal
     * names the cap and says to narrow the specification or read it as a feed,
     * which is paged.
     *
     * The cap governs `POST /read` and nothing else. A distribution rule's
     * user query and a write rule's tail read the store through the same
     * method, and capping those would answer 413 to a feed page or a save
     * because a rule names many users, which no change to the client's
     * specification could fix.
     *
     * Set it to `null` to read without a cap, as releases before this one
     * did. A value that is neither `null` nor a positive integer denotes no
     * usable bound, and server creation throws a `RangeError`.
     */
    maxReadRows?: number | null,
    /**
     * How a feed read sends its statement to PostgreSQL (#382).
     *
     * `"named"`, the default, names each feed statement after its own text, so
     * the driver parses it once per connection and the transaction asks
     * PostgreSQL for a generic plan. A feed's statement text depends on the
     * feed and on nothing else, so one plan serves every read of it, and
     * planning stops being paid per read. `"unnamed"` sends the statement
     * without a name and sets no `plan_cache_mode`, which is what releases
     * before this one did.
     *
     * Set it to `"unnamed"` when the server reaches PostgreSQL through a
     * transaction-mode pooler that does not track prepared statements: such a
     * pooler answers a named statement with `prepared statement "feed_..."
     * does not exist`. Nothing the server can read tells it what it is
     * connected through, which is why this is a setting and the join order
     * beside it is not. Set it to `"unnamed"` as well on PostgreSQL 11 or
     * older, where `plan_cache_mode` does not exist. A value that names
     * neither behavior denotes no behavior, and server creation throws a
     * `RangeError`.
     */
    feedStatements?: FeedStatementMode,
    /**
     * Serve frequently read feed instances from a feed log (jinaga-spec#158)
     * rather than the feed query. Off unless `enabled` is true; off, the store
     * runs the same statements it always has. Needs `pgStore`, and the tables
     * and functions `setup.sql` creates.
     *
     * An instance gets a log once the Postgres CPU its reads would save over
     * `horizonMs`, less what the writes landing in it would cost the log,
     * exceeds the cost of building it; it loses the log when that saving
     * turns negative or the budget of logs (`maxLogs`) needs its place (see
     * `FeedLogConfig`). `JinagaServerInstance.feedLog` changes these at
     * runtime and pins instances to either path.
     */
    feedLog?: FeedLogConfig,
    /**
     * The realm every `WWW-Authenticate` challenge this server sends names.
     * Defaults to `jinaga`.
     *
     * RFC 9110 §15.5.2 requires the header on every 401 and RFC 6750 §3
     * requires a Bearer challenge to carry a parameter, so the realm is what
     * makes the challenge well formed; jinaga-spec#205 decides its form. A
     * value that cannot appear in an HTTP quoted-string, such as one holding a
     * control character, denotes no challenge this server could send, and
     * server creation throws a `RangeError`.
     */
    authenticationRealm?: string,
    /**
     * The URL of this deployment's RFC 9728 protected-resource metadata
     * document, which the challenge names as `resource_metadata` so a client
     * can discover where to get a token. Omit it where the deployment
     * publishes no such document: the challenge then carries the realm alone.
     *
     * Screened as `authenticationRealm` is, for the same reason.
     */
    resourceMetadataUrl?: string
};

export type JinagaServerInstance = {
    handler: Handler,
    j: Jinaga,
    factManager: FactManager,
    withSession: (req: Request, callback: ((j: Jinaga) => Promise<void>)) => Promise<void>,
    close: () => Promise<void>,
    /**
     * Resolves once the database holds what this server needs, and rejects
     * with an error naming what it lacks and how to supply it: the functions
     * `setup.sql` creates, with EXECUTE for the server's role, and, with
     * `feedLog.enabled`, the feed log's functions and its tables as this
     * version writes them.
     * It reads the catalog and changes nothing.
     *
     * Await it before accepting traffic, so that a database that has not run
     * this version's `setup.sql` and `grant.sql` stops the server at startup.
     * `create` cannot do it itself, because it returns synchronously and opens
     * no connection. A server that does not await it fails its first save
     * with the same error. Without `pgStore` it resolves at once.
     */
    ready: () => Promise<void>,
    /** The feed log's controls, when `feedLog.enabled` is set and facts are kept in Postgres. */
    feedLog?: FeedLogController
};

const localDeviceIdentity = {
    provider: 'jinaga',
    id: 'local'
};

export class JinagaServer {
    static create(config: JinagaServerConfig): JinagaServerInstance {
        // Screen the save line limit here, so a configuration that would leave
        // the limit unenforceable fails at startup rather than on the first
        // graph save. The rule itself lives with the reader that enforces it.
        validateMaxLineBytes(config.maxSaveLineBytes);
        // Beside it, and for its reason: a cap that is not a count of rows
        // would leave `POST /read` unbounded, so the server fails at startup
        // rather than on the read that exhausts it (#236).
        const maxReadRows = validateMaxReadRows(config.maxReadRows);
        // The rules are built before anything is opened, so that MD-4 can be
        // checked against them while a failure still costs nothing: a throw
        // here leaks no pool and leaves no fork running.
        const authorizationRules = config.authorization ? config.authorization(new AuthorizationRules(config.model)) : null;
        validateContentDeclarations(config.contentDeclarations, authorizationRules);
        validateContentKeystore(config);
        // Beside the checks above and before any pool is opened, for the same
        // reason: a rate that is not a rate leaves the limit unenforceable, so
        // the server fails to start rather than serving content requests the
        // limit does not govern.
        validateContentRateLimit(config.contentRateLimit);
        // Beside them, and before the pool: a feed statement mode that names
        // neither behavior would otherwise reach the store, which would send
        // its statements named behind a pooler the operator meant to turn
        // them off for.
        const feedStatements = validateFeedStatements(config.feedStatements);
        const feedLog = feedLogTrigger(config.feedLog);
        if (feedLog !== null && !config.pgStore) {
            // Only `PostgresStore` keeps a feed log. Without `pgStore` the
            // facts are kept in memory and the setting would do nothing.
            throw new RangeError("feedLog.enabled is set, but a feed log is kept in Postgres and this server has no pgStore.");
        }
        // Beside the checks above and for their reason: a realm or a metadata
        // URL that no quoted-string can hold leaves this server unable to send
        // the challenge every 401 of it carries, so it fails to start rather
        // than at the first refusal. The challenge the router goes on to build
        // comes from `authenticationChallenge` as well, so this screens the
        // value rather than restating what a valid one is.
        authenticationChallenge(config.authenticationRealm, config.resourceMetadataUrl);
        const syncStatusNotifier = new SyncStatusNotifier();
        const pools: { [uri: string]: Pool } = {};
        const pool = makePool(config, pools);
        const schema = validateSchema(config.pgStoreSchema);
        const innerStore = createStore(pool, schema, feedStatements, feedLog);
        const source = new StoreObservableSource(innerStore);
        // Every save to the store notifies the source once, whatever made it.
        const store = new NotifyingStore(innerStore, source);
        const webClient = createWebClient(config, syncStatusNotifier);
        const fork = createFork(config, webClient, store, pool, schema);
        const keystore = createKeystore(config, pools);
        const distributionRules = config.distribution ? config.distribution(new DistributionRules([])) : null;
        const feedCache = new FeedCache();
        const authentication = createAuthentication(store, keystore, authorizationRules);
        const network = createNetwork(webClient);
        const purgeConditions = createPurgeConditions(config);
        const factManager = new FactManager(fork, source, store, network, purgeConditions);
        const authorization = createAuthorization(authorizationRules, distributionRules, factManager, store, keystore, maxReadRows);
        const contentService = createContentService(
            config, store, pool, schema, authorization, keystore, distributionRules);
        // The limiter is built where it is configured and nowhere else, so the
        // bucket's rate is the configured number rather than a second copy of
        // it (Constitution, Article 2). Absent, the router mounts no limiter.
        const contentRateLimiter = config.contentRateLimit === undefined
            ? undefined
            : new ContentRateLimiter(config.contentRateLimit.requestsPerMinute);
        // `undefined` for `feedUsage` so its default stays stated in one place,
        // on the constructor.
        const router = new HttpRouter(factManager, authorization, feedCache, config.origin || '*', config.feedStream || {}, config.maxSaveLineBytes, undefined, contentService, contentRateLimiter, config.authenticationRealm, config.resourceMetadataUrl);
        const stopFeedUsageReporting = traceFeedUsage(router.feedUsage);
        const j: Jinaga = new Jinaga(authentication, factManager, syncStatusNotifier);

        async function close() {
            stopFeedUsageReporting();
            await store.close();
            for (const pool of Object.values(pools)) {
                await pool.end();
            }
        }
        return {
            handler: router.handler,
            j,
            factManager,
            withSession: (req, callback) => {
                return withSession(store, keystore, authorizationRules, purgeConditions, req, callback);
            },
            close,
            ready: () => innerStore instanceof PostgresStore ? innerStore.ready() : Promise.resolve(),
            ...(innerStore instanceof PostgresStore && innerStore.feedLogController
                ? { feedLog: innerStore.feedLogController }
                : {})
        }
    }
}

/**
 * Refuse a configuration that declares content on a type no authorization rule
 * admits (MD-4).
 *
 * A content-bearing fact has to be created before its object can be uploaded,
 * and `ContentService` answers a write `forbidden` when the rules do not admit
 * the writer. A declared type with no rule therefore declares an object that
 * nobody can ever upload, which is a configuration mistake rather than a
 * decision about a request.
 *
 * The check is here rather than in jinaga's `RuleSet` because a model and a
 * policy file both reach this server through `JinagaServer.create`, and only
 * here are the declarations and the authorization rules both in hand: a
 * `RuleSet` parsed from a policy file holds both, while an application's model
 * and its `authorization` callback do not meet until this call.
 */
function validateContentDeclarations(
    contentDeclarations: ContentDeclarations | undefined,
    authorizationRules: AuthorizationRules | null
) {
    if (contentDeclarations === undefined) {
        return;
    }
    const declaredTypes = contentDeclarations.declarations.map(({ type }) => type);
    if (declaredTypes.length > 0 && authorizationRules === null) {
        throw new Error(
            `These types declare content, but no authorization rules are configured, ` +
            `so the server refuses to decide who may upload their content. Configure ` +
            `authorization rules for these types: ${declaredTypes.join(", ")}.`);
    }
    const typesWithoutRule = declaredTypes
        .filter(type => authorizationRules !== null && !authorizationRules.hasRule(type));
    if (typesWithoutRule.length > 0) {
        throw new Error(
            `These types declare content but have no authorization rule, so nobody ` +
            `can create a fact of them to upload an object for: ${typesWithoutRule.join(", ")}.`);
    }
}

/**
 * Refuse a content configuration that has no keystore to decide its callers.
 *
 * Without `pgKeystore`, `createKeystore` returns `null` and
 * `createAuthorization` installs {@link AuthorizationNoOpWithSubscriptions},
 * whose `mayCreate` answers `true` for every user and whose
 * `decideDistribution` answers authorized for every specification. Content
 * served over that would admit any caller's upload and hand any reader an
 * object, and it would arrive implicitly: a host that configured content and
 * forgot the keystore would be told nothing.
 *
 * The replicator's own rule is to run open only by explicit opt-in, which its
 * `no-security-policies` marker is for. This applies the same rule to content:
 * there is no implicit open mode, so the configuration is refused instead.
 *
 * Checked beside MD-4 and before any pool is opened, so a throw leaks nothing.
 */
function validateContentKeystore(config: JinagaServerConfig) {
    const contentSettings = [
        config.contentDirectory === undefined ? null : "contentDirectory",
        config.contentDeclarations === undefined ? null : "contentDeclarations"
    ].filter((name): name is string => name !== null);
    // Either setting on its own is enough to refuse. One of them alone mounts
    // no route today, but it is still a server that was meant to serve content
    // and cannot say who may, and reading it as harmless would make the
    // refusal depend on the other setting rather than on the keystore.
    if (contentSettings.length > 0 && !config.pgKeystore) {
        throw new Error(
            `This server is configured to serve content (${contentSettings.join(", ")}), ` +
            `but pgKeystore is not configured. Without a keystore no authorization is ` +
            `installed, so every caller could upload an object and every reader would be ` +
            `served one. Configure pgKeystore, or remove contentDirectory and ` +
            `contentDeclarations.`);
    }
}

/**
 * The content logic, where this server is configured to hold objects, and
 * `undefined` where it is not.
 *
 * Both halves of the configuration are needed before there is anything to
 * answer: the directory is where an object goes, and the declarations are what
 * makes a fact name one. With either missing this returns `undefined`, the
 * content routes are never mounted, and `/save`, `/read` and `/feeds` are
 * untouched.
 *
 * The index follows the store. A server persisting facts in Postgres records
 * its verified keys in the same database and the same schema, so the index
 * outlives the process exactly as the facts do; one holding facts in memory
 * holds the index there too, so the two never disagree about what this replica
 * has.
 *
 * The policy is assembled from the two halves that already answer it, and
 * restates neither (Constitution, Article 2): the declarations answer what a
 * fact says about its object (#281), and the configured rules answer who may
 * create a content fact (#280).
 *
 * `CreationAuthorizer` answers who may create a content fact (#280). Who may
 * read one is answered from the configured distribution rules themselves,
 * which `ConfiguredContentPolicy` compares with a read's proof by canonical
 * form (#323): the rules reach it as they were configured, and the keystore
 * gives it the fact that stands for a reader, as it does for every other
 * decision about a caller.
 *
 * The keystore is non-null wherever this returns a service: `validateContent`
 * above refuses a server configured to hold objects without one, so there is
 * no content service that cannot say who a caller is.
 */
function createContentService(
    config: JinagaServerConfig,
    store: Storage,
    pool: Pool | undefined,
    schema: string,
    authorization: CreationAuthorizer,
    keystore: Keystore | null,
    distributionRules: DistributionRules | null
): ContentService | undefined {
    const { contentDirectory, contentDeclarations } = config;
    if (contentDirectory === undefined || contentDeclarations === undefined) {
        return undefined;
    }
    if (keystore === null) {
        throw new Error(
            "This server is configured to serve content, but has no keystore, so it " +
            "cannot say which fact a reader is. `validateContent` is meant to have " +
            "refused this configuration already.");
    }
    const declared = new DeclaredContentPolicy(contentDeclarations);
    const configured = new ConfiguredContentPolicy(
        authorization, store, keystore, distributionRules);
    const policy: ContentPolicy = {
        contentHash: fact => declared.contentHash(fact),
        maxBytes: fact => declared.maxBytes(fact),
        mediaType: fact => declared.mediaType(fact),
        mayCreate: (user, fact) => configured.mayCreate(user, fact),
        matches: proof => configured.matches(proof),
        matchesNamed: proof => configured.matchesNamed(proof),
        admits: (user, key, proof) => configured.admits(user, key, proof)
    };
    return new ContentService(
        store,
        new FileSystemObjectStore(contentDirectory),
        pool ? new PostgresContentIndex(pool, schema) : new MemoryContentIndex(),
        policy);
}

function makePool(config: JinagaServerConfig, pools: { [uri: string]: Pool }): Pool | undefined {
    const uri = config.pgStore;
    if (uri) {
        return getPool(uri, pools);
    }
    else {
        return undefined;
    }
}

function createStore(
    pool: Pool | undefined,
    schema: string,
    feedStatements: FeedStatementMode,
    feedLog: FeedLogTrigger | null
): Storage {
    if (pool) {
        return new PostgresStore(pool, schema, feedStatements, feedLog);
    }
    else {
        return new MemoryStore();
    }
}

function createWebClient(
    config: JinagaServerConfig,
    syncStatusNotifier: SyncStatusNotifier
): WebClient | null {
    if (config.upstreamReplicators && config.upstreamReplicators.length > 0) {
        // TODO: Handle multiple upstream replicators
        // TODO: Handle authentication
        const httpEndpoint = config.upstreamReplicators[0];
        const getHeaders = () => Promise.resolve({});
        const reauthenticate = () => Promise.resolve(false);
        const httpConnection = new FetchConnection(httpEndpoint, getHeaders, reauthenticate);
        const httpTimeoutSeconds = config.httpTimeoutSeconds || 30;
        const webClient = new WebClient(httpConnection, syncStatusNotifier, {
            timeoutSeconds: httpTimeoutSeconds
        });
        return webClient;
    }
    else {
        return null;
    }
}

function createFork(
    config: JinagaServerConfig,
    webClient: WebClient | null,
    store: Storage,
    pool: Pool | undefined,
    schema: string
): Fork {
    if (webClient) {
        if (pool) {
            const queue = new PostgresQueue(pool, schema);
            const fork = new PersistentFork(store, queue, webClient, config.queueProcessingDelayMs || 100);
            fork.initialize();
            return fork;
        }
        else {
            const fork = new TransientFork(store, webClient);
            return fork;
        }
    }
    else {
        const fork = new PassThroughFork(store);
        return fork;
    }
}

function createKeystore(config: JinagaServerConfig, pools: { [uri: string]: Pool }): Keystore | null {
    const uriOrPool = config.pgKeystore;
    if (uriOrPool) {
        const pool = getPool(uriOrPool, pools);
        const keystore = new PostgresKeystore(pool, validateSchema(config.pgKeystoreSchema));
        return keystore;
    }
    else {
        return null;
    }
}

class AuthorizationNoOpWithSubscriptions extends AuthorizationNoOp implements SubscriptionAuthorizer, CreationAuthorizer {
    // The base class keeps its own store privately, so the store a capped read
    // reaches is kept here as well. It is the same instance.
    constructor(
        private readonly cappedStore: CappedReadStore,
        private readonly cappedFactManager: FactManager,
        private readonly maxReadRows: number | null
    ) {
        super(cappedFactManager, cappedStore);
    }

    /**
     * `POST /read` with no distribution rules configured, carrying the row cap
     * (#236).
     *
     * `AuthorizationNoOp.read` reads through `FactManager.read`, which takes
     * no cap, so the read is made through {@link readWithRowCap} instead. The
     * purge-compliance check that `FactManager.read` makes is still made, and
     * nothing else about the read changes.
     */
    async read(
        _userIdentity: UserIdentity,
        start: FactReference[],
        specification: Specification
    ): Promise<ProjectedResult[]> {
        return await readWithRowCap(this.cappedFactManager, this.cappedStore, start, specification, this.maxReadRows);
    }

    async decideDistribution(
        _userIdentity: UserIdentity | null,
        _specification: Specification,
        _namedStart: ReferencesByName
    ): Promise<FeedDistributionDecision> {
        return { decision: "authorized", reason: "No distribution rules are configured." };
    }

    // No distribution rules are configured, so no page is ever refused and
    // nothing has to wake a refused session.
    distributionUserFactTypes(): string[] {
        return [];
    }

    async feedWithDistribution(
        userIdentity: UserIdentity | null,
        specification: Specification,
        start: FactReference[],
        bookmark: string
    ): Promise<FeedResult> {
        const feed = await this.feed(userIdentity!, specification, start, bookmark);
        return { type: "success", feed };
    }

    // No authorization rules are configured, so `save` accepts every fact.
    // Creation is open to the same extent.
    async mayCreate(_userIdentity: UserIdentity, _fact: FactReference): Promise<boolean> {
        return true;
    }
}

function createAuthorization(authorizationRules: AuthorizationRules | null, distributionRules: DistributionRules | null, factManager: FactManager, store: CappedReadStore, keystore: Keystore | null, maxReadRows: number | null): Authorization & SubscriptionAuthorizer & CreationAuthorizer {
    if (keystore) {
        const authorization = new AuthorizationKeystore(factManager, store, keystore, authorizationRules, distributionRules, maxReadRows);
        return authorization;
    }
    else {
        return new AuthorizationNoOpWithSubscriptions(store, factManager, maxReadRows);
    }
}

function createAuthentication(store: Storage, keystore: Keystore | null, authorizationRules: AuthorizationRules | null) {
    return keystore ? new AuthenticationDevice(store, keystore, authorizationRules, localDeviceIdentity) : new AuthenticationNoOp();
}

function getPool(uriOrPool: string | Pool, pools: { [uri: string]: Pool; }): Pool {
    if (typeof uriOrPool === 'string') {
        const uri = uriOrPool;
        if (!pools[uri]) {
            pools[uri] = createPool(uri);
        }
        return pools[uri];
    }
    else {
        return uriOrPool;
    }
}

type PoolSettingDeclaration = {
    variable: string,
    defaultValue: number,
    minimum: number
};

// The settings of a pool that this server builds for itself, each named by the
// environment variable that sets it. A pool the caller supplies is used as
// given, so none of these applies to it.
const poolSettingDeclarations = {
    // A pool of zero connections can serve nothing, so one is the minimum.
    max: { variable: "POSTGRES_POOL_MAX", defaultValue: 10, minimum: 1 },
    idleTimeoutMillis: { variable: "POSTGRES_IDLE_TIMEOUT_MILLIS", defaultValue: 30000, minimum: 0 },
    // Zero means wait forever for a connection to come free.
    connectionTimeoutMillis: { variable: "POSTGRES_CONNECTION_TIMEOUT_MILLIS", defaultValue: 0, minimum: 0 }
} satisfies { [setting: string]: PoolSettingDeclaration };

type PoolSettings = {
    [setting in keyof typeof poolSettingDeclarations]: number
};

// The one rule by which every pool setting is read from the environment. An
// absent or empty variable takes the default; anything that is not an integer
// at or above the setting's minimum is refused rather than resolved, so the
// environment either names a pool that can be built or no pool at all.
function readPoolSetting({ variable, defaultValue, minimum }: PoolSettingDeclaration): number {
    const value = process.env[variable];
    if (value === undefined || value.trim() === '') {
        return defaultValue;
    }
    const parsed = /^\d+$/.test(value.trim()) ? parseInt(value.trim(), 10) : NaN;
    if (isNaN(parsed) || parsed < minimum) {
        throw new Error(`The environment variable ${variable} is set to ${JSON.stringify(value)}, which is not an integer of at least ${minimum}.`);
    }
    return parsed;
}

function readPoolSettings(): PoolSettings {
    return {
        max: readPoolSetting(poolSettingDeclarations.max),
        idleTimeoutMillis: readPoolSetting(poolSettingDeclarations.idleTimeoutMillis),
        connectionTimeoutMillis: readPoolSetting(poolSettingDeclarations.connectionTimeoutMillis)
    };
}

function createPool(postgresUri: string): Pool {
    const settings = readPoolSettings();
    const postgresPool = new Pool({
        connectionString: postgresUri,
        ...settings
    });

    Trace.info(`Postgres pool created with max ${settings.max}, idleTimeoutMillis ${settings.idleTimeoutMillis}, connectionTimeoutMillis ${settings.connectionTimeoutMillis}`);

    tracePool(postgresPool);

    return postgresPool;
}

const poolWindowMilliseconds = 10000;

export function tracePool(postgresPool: Pool) {
    // Pool pressure is reported once per window of time rather than once per
    // checkout, so the output rate no longer follows the acquire rate and no
    // longer peaks when the pool is saturated. The window carries the largest
    // waiting count it saw, so a spike that comes and goes inside one window
    // still appears in the log.
    let acquiredInWindow = false;
    let peakWaiting = 0;

    postgresPool.on('acquire', (client) => {
        acquiredInWindow = true;
        observeWaiting();
    });
    postgresPool.on('release', (err, client) => {
        observeWaiting();
    });
    postgresPool.on('connect', (client) => {
        Trace.metric('Postgres connected', poolMetrics());
        // While a client is checked out it carries no listener of the pool's
        // own: `pg-pool` removes its idle listener on checkout and restores
        // it on release. `pg` emits `error` on a client whose connection
        // ends, and an `error` event with no listener reaches the process as
        // an uncaught exception, so one lost connection ended the process and
        // every other request and feed stream on it. The pool emits `connect`
        // once per client, so this is one listener for that client's life,
        // and it reports the loss on either side of a checkout. The client
        // itself needs no disposal: `pg-pool` removes one that is no longer
        // queryable when it is released.
        client.on('error', (err) => {
            Trace.error(err);
        });
    });
    postgresPool.on('remove', (client) => {
        Trace.metric('Postgres disconnected', poolMetrics());
    });
    postgresPool.on('error', (err, client) => {
        Trace.error(err);
    });

    // The window closes on a timer so that a storm which stops in the middle
    // of a window still reports its peak. The timer is unreferenced, so it
    // does not hold the process open, and it stops once the pool has ended.
    const windowTimer = setInterval(closeWindow, poolWindowMilliseconds);
    windowTimer.unref?.();

    function observeWaiting() {
        if (postgresPool.waitingCount > peakWaiting) {
            peakWaiting = postgresPool.waitingCount;
        }
    }

    function closeWindow() {
        if (postgresPool.ended) {
            clearInterval(windowTimer);
            return;
        }
        if (acquiredInWindow) {
            const metrics = poolMetrics();
            Trace.metric('Postgres pool', { ...metrics, peakWaiting });
            if (peakWaiting > 0) {
                Trace.warn(`Postgres pool saturated: ${peakWaiting} waiting at peak, ${metrics.waiting} waiting of ${metrics.total} at window close.`);
            }
        }
        acquiredInWindow = false;
        peakWaiting = 0;
    }

    function poolMetrics() {
        return {
            total: postgresPool.totalCount,
            idle: postgresPool.idleCount,
            waiting: postgresPool.waitingCount
        };
    }
}

/**
 * Run a callback with a fact manager for one request's user. Its source's
 * listeners are the request's own. Its saves reach the server's observers
 * and feed streams through the store, which notifies the server's source of
 * every save.
 */
async function withSession(store: Storage, keystore: Keystore | null, authorizationRules: AuthorizationRules | null, purgeConditions: Specification[], req: Request, callback: ((j: Jinaga) => Promise<void>)) {
    const user = <RequestUser>(req as any).user;
    const userIdentity: UserIdentity = {
        provider: user.provider,
        id: user.id
    }
    const authentication = keystore ? new AuthenticationSession(store, keystore, authorizationRules, userIdentity, user.profile.displayName, localDeviceIdentity) : new AuthenticationNoOp();
    const syncStatusNotifier = new SyncStatusNotifier();
    const fork = new PassThroughFork(store);
    const observableSource = new ObservableSourceImpl(store);
    const network = new NetworkNoOp();
    const factManager = new FactManager(fork, observableSource, store, network, purgeConditions);
    const j = new Jinaga(authentication, factManager, syncStatusNotifier);
    await callback(j);
}

function validateSchema(schema: string | undefined): string {
    if (!schema) {
        return "public";
    }

    // Verify that the schema is a valid Postgres schema name.
    // https://www.postgresql.org/docs/9.1/sql-syntax-lexical.html#SQL-SYNTAX-IDENTIFIERS
    if (!/^[a-z_][a-z0-9_$]*$/.test(schema)) {
        throw new Error(`Invalid schema name: ${schema}. Schema names must start with a letter or underscore, and contain only letters, numbers, and underscores.`);
    }

    return schema;
}

function createPurgeConditions(
    config: JinagaServerConfig
): Specification[] {
    if (config.purgeConditions) {
        var specifications = config.purgeConditions(new PurgeConditions([])).specifications;
        var validationFailures: string[] = specifications.map(specification =>
            validatePurgeSpecification(specification)).flat();
        if (validationFailures.length > 0) {
            throw new Error(validationFailures.join("\n"));
        }
        return specifications;
    }
    else {
        return [];
    }
}

function createNetwork(
    webClient: WebClient | null
): Network {
    if (webClient) {
        const network = new HttpNetwork(webClient);
        return network;
    }
    else {
        return new NetworkNoOp();
    }
}
