import {
    AuthorizationRules,
    buildModel,
    dehydrateFact,
    DistributionRules,
    FactEnvelope,
    FactManager,
    FactReference,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    ProjectedResult,
    Specification,
    User
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { MemoryKeystore } from "../../src/memory/memory-keystore";
import { CappedReadStore, DefaultMaxReadRows } from "../../src/read-cap";

// Which reads of the store carry the row cap `POST /read` is configured with,
// and which do not (#236).
//
// The cap belongs to `POST /read`. A distribution rule's user query reads the
// store through the same method, so a cap applied to every read of the store
// would answer 413 to a feed page because a rule names more users than the
// cap -- something no change to the client's specification could fix. How
// large an answer a client may ask for and how many users a rule may name vary
// separately (Constitution, Article 8), so the cap is a parameter of the one
// read that carries it.

class Company {
    public static Type = "ReadCap.Company" as const;
    public type = Company.Type;
    constructor(public creator: User, public name: string) { }
}

class Office {
    public static Type = "ReadCap.Office" as const;
    public type = Office.Type;
    constructor(public company: Company, public name: string) { }
}

class Administrator {
    public static Type = "ReadCap.Administrator" as const;
    public type = Administrator.Type;
    constructor(public company: Company, public user: User, public createdAt: Date | string) { }
}

const model = buildModel(b => b
    .type(User)
    .type(Company, m => m.predecessor("creator", User))
    .type(Office, m => m.predecessor("company", Company))
    .type(Administrator, m => m
        .predecessor("company", Company)
        .predecessor("user", User))
);

const readerIdentity = { provider: "mock", id: "reader" };
const creatorIdentity = { provider: "mock", id: "creator" };

/**
 * A store that records the cap of every read made through it and otherwise
 * behaves as the store it wraps. `MemoryStore.read` takes no cap, so the
 * argument reaches it and is ignored, exactly as it is for a server configured
 * without `pgStore`.
 */
class RecordingStore implements CappedReadStore {
    public readonly caps: (number | null | undefined)[] = [];

    constructor(private readonly inner: MemoryStore) { }

    read(start: FactReference[], specification: Specification, maxRows?: number | null): Promise<ProjectedResult[]> {
        this.caps.push(maxRows);
        return this.inner.read(start, specification);
    }

    save(envelopes: FactEnvelope[]) { return this.inner.save(envelopes); }
    feed(feed: Specification, start: FactReference[], bookmark: string) { return this.inner.feed(feed, start, bookmark); }
    whichExist(references: FactReference[]) { return this.inner.whichExist(references); }
    load(references: FactReference[]) { return this.inner.load(references); }
    purge(purgeConditions: Specification[]) { return this.inner.purge(purgeConditions); }
    purgeDescendants(purgeRoot: FactReference, triggers: FactReference[]) { return this.inner.purgeDescendants(purgeRoot, triggers); }
    loadBookmark(feed: string) { return this.inner.loadBookmark(feed); }
    saveBookmark(feed: string, bookmark: string) { return this.inner.saveBookmark(feed, bookmark); }
    getMruDate(specificationHash: string) { return this.inner.getMruDate(specificationHash); }
    setMruDate(specificationHash: string, mruDate: Date) { return this.inner.setMruDate(specificationHash, mruDate); }
    close() { return this.inner.close(); }
}

function officeSpecification(): Specification {
    return model.given(Company).match((company, facts) =>
        facts.ofType(Office).join(office => office.company, company)
    ).specification;
}

async function givenAuthorization(maxReadRows?: number | null) {
    const inner = new MemoryStore();
    const store = new RecordingStore(inner);
    const keystore = new MemoryKeystore();

    const readerFact = await keystore.getOrCreateUserFact(readerIdentity);
    const creatorFact = await keystore.getOrCreateUserFact(creatorIdentity);
    const reader = new User(readerFact.fields.publicKey);
    const creator = new User(creatorFact.fields.publicKey);

    const company = new Company(creator, "Acme");
    // Three offices, and an administrator so that the distribution rule names
    // the reader.
    const seeded = [
        reader,
        creator,
        company,
        new Administrator(company, reader, new Date("2026-05-26")),
        new Office(company, "one"),
        new Office(company, "two"),
        new Office(company, "three")
    ];
    const records = seeded.flatMap(fact => dehydrateFact(fact));
    const seen = new Set<string>();
    const unique = records.filter(record => {
        const key = `${record.type}|${record.hash}`;
        if (seen.has(key)) {
            return false;
        }
        seen.add(key);
        return true;
    });
    await inner.save(unique.map(fact => ({ fact, signatures: [] })));

    const factManager = new FactManager(
        new PassThroughFork(store), new ObservableSource(store), store, new NetworkNoOp(), []);

    const authorizationRules = new AuthorizationRules(model)
        .no(User)
        .any(Company)
        .any(Office)
        .any(Administrator);

    const distributionRules = new DistributionRules([])
        .share(model.given(Company).match((c, facts) =>
            facts.ofType(Office).join(o => o.company, c)
        ))
        .with(model.given(Company).match((c, facts) =>
            facts.ofType(Administrator)
                .join(a => a.company, c)
                .selectMany(a => facts.ofType(User).join(u => u, a.user))
        ));

    const authorization = maxReadRows === undefined
        ? new AuthorizationKeystore(factManager, store, keystore, authorizationRules, distributionRules)
        : new AuthorizationKeystore(factManager, store, keystore, authorizationRules, distributionRules, maxReadRows);

    const companyReference = dehydrateFact(company).find(f => f.type === Company.Type)!;
    return { authorization, store, companyReference };
}

describe("The cap POST /read carries reaches the store", () => {
    it("passes the configured cap on the read that answers the request", async () => {
        const { authorization, store, companyReference } = await givenAuthorization(5);

        const results = await authorization.read(readerIdentity, [companyReference], officeSpecification());

        expect(results).toHaveLength(3);
        // The request's own read is the last one the store saw, and it is the
        // only one that carried a cap.
        expect(store.caps[store.caps.length - 1]).toBe(5);
    });

    it("passes no cap on the reads the distribution check makes", async () => {
        const { authorization, store, companyReference } = await givenAuthorization(5);

        await authorization.read(readerIdentity, [companyReference], officeSpecification());

        // Criterion 6's mechanism: every read before the request's own is a
        // rule's, and a rule that named more users than the cap would still be
        // read in full.
        const ruleReads = store.caps.slice(0, -1);
        expect(ruleReads.length).toBeGreaterThan(0);
        expect(ruleReads.every(cap => cap === undefined)).toBe(true);
    });

    it("passes the default cap when it is given none", async () => {
        // A caller that builds the authorization itself still gets a bounded
        // read, so the default is the server's rather than the route's.
        const { authorization, store, companyReference } = await givenAuthorization();

        await authorization.read(readerIdentity, [companyReference], officeSpecification());

        expect(store.caps[store.caps.length - 1]).toBe(DefaultMaxReadRows);
    });

    it("passes null when the cap is turned off", async () => {
        const { authorization, store, companyReference } = await givenAuthorization(null);

        const results = await authorization.read(readerIdentity, [companyReference], officeSpecification());

        expect(results).toHaveLength(3);
        expect(store.caps[store.caps.length - 1]).toBeNull();
    });
});
