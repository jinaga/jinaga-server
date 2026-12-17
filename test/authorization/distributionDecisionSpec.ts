import {
    AuthorizationRules,
    buildModel,
    dehydrateFact,
    DistributionRules,
    FactManager,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    ReferencesByName,
    Specification,
    User
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { MemoryKeystore } from "../../src/memory/memory-keystore";

class Company {
    public static Type = "Company" as const;
    public type = Company.Type;
    constructor(public creator: User, public name: string) { }
}

class Office {
    public static Type = "Office" as const;
    public type = Office.Type;
    constructor(public company: Company, public name: string) { }
}

class Administrator {
    public static Type = "Administrator" as const;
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

const subscriberIdentity = { provider: "mock", id: "subscriber" };
const creatorIdentity = { provider: "mock", id: "creator" };

describe("AuthorizationKeystore.decideDistribution", () => {
    it("reports authorized when the rules already distribute the specification", async () => {
        const setup = await givenAuthorizationWithDistribution(true, async (subscriber, creator) => {
            const company = new Company(creator, "Acme");
            const admin = new Administrator(company, subscriber, new Date("2026-05-26"));
            return { company, admin };
        });

        const result = await setup.authorization.decideDistribution(
            subscriberIdentity, officeSpec(), namedStartOfCompany(setup, officeSpec()));

        expect(result.decision).toBe("authorized");
        expect(result.code).toBeUndefined();
        expect(result.reason).toBeTruthy();
    });

    it("reports reactive when a rule's shape matches but no rule names this reader yet", async () => {
        const setup = await givenAuthorizationWithDistribution(true, async (_subscriber, creator) => {
            const company = new Company(creator, "Acme");
            // No Administrator yet, so no rule names the subscriber.
            return { company };
        });

        const result = await setup.authorization.decideDistribution(
            subscriberIdentity, officeSpec(), namedStartOfCompany(setup, officeSpec()));

        expect(result.decision).toBe("reactive");
        expect(result.code).toBe("principal-excluded");
        expect(result.reason).toBeTruthy();
    });

    it("reports denied for an anonymous reader under the same rule", async () => {
        const setup = await givenAuthorizationWithDistribution(true, async (_subscriber, creator) => {
            const company = new Company(creator, "Acme");
            return { company };
        });

        // No save changes which rules name nobody, so an anonymous reader is
        // denied where a named one is reactive.
        const result = await setup.authorization.decideDistribution(
            null, officeSpec(), namedStartOfCompany(setup, officeSpec()));

        expect(result.decision).toBe("denied");
        expect(result.code).toBe("not-authenticated");
    });

    it("reports denied when no distribution rule covers the specification", async () => {
        const setup = await givenAuthorizationWithDistribution(true, async (_subscriber, creator) => {
            const company = new Company(creator, "Acme");
            return { company };
        });

        const unrelatedSpec = model.given(Company).match((c, facts) =>
            facts.ofType(Administrator).join(a => a.company, c)
        ).specification;

        const result = await setup.authorization.decideDistribution(
            subscriberIdentity, unrelatedSpec, namedStartOfCompany(setup, unrelatedSpec));

        expect(result.decision).toBe("denied");
        expect(result.code).toBe("no-matching-rule");
    });

    it("reports denied when the specification carries structure no rule shares", async () => {
        const setup = await givenAuthorizationWithDistribution(true, async (subscriber, creator) => {
            const company = new Company(creator, "Acme");
            const admin = new Administrator(company, subscriber, new Date("2026-05-26"));
            return { company, admin };
        });

        // A condition the rule does not impose. The reader is an
        // Administrator, so this is denied for its structure rather than for
        // who is asking.
        const restrictiveSpec = model.given(Company).match((c, facts) =>
            facts.ofType(Office)
                .join(o => o.company, c)
                .notExists(o => facts.ofType(Administrator).join(a => a.company, o.company))
        ).specification;

        const result = await setup.authorization.decideDistribution(
            subscriberIdentity, restrictiveSpec, namedStartOfCompany(setup, restrictiveSpec));

        expect(result.decision).toBe("denied");
        expect(result.code).toBe("spec-more-restrictive-than-rule");
    });

    it("reports authorized when no distribution rules are configured", async () => {
        const setup = await givenAuthorizationWithDistribution(false, async (_subscriber, creator) => {
            const company = new Company(creator, "Acme");
            return { company };
        });

        const result = await setup.authorization.decideDistribution(
            subscriberIdentity, officeSpec(), namedStartOfCompany(setup, officeSpec()));

        expect(result.decision).toBe("authorized");
        expect(result.code).toBeUndefined();
    });
});

describe("AuthorizationKeystore.distributionUserFactTypes", () => {
    it("names every type a rule's user specification reads, and nothing else", async () => {
        const setup = await givenAuthorizationWithDistribution(true, async (_subscriber, creator) => {
            const company = new Company(creator, "Acme");
            return { company };
        });

        const types = setup.authorization.distributionUserFactTypes();

        // The rule's user specification walks Company -> Administrator ->
        // User. Office is shared by the rule and read by no user
        // specification, so a save of one cannot change who may read it.
        expect(types.sort()).toEqual([Administrator.Type, Company.Type, User.Type].sort());
    });

    it("names nothing when no distribution rules are configured", async () => {
        const setup = await givenAuthorizationWithDistribution(false, async (_subscriber, creator) => {
            const company = new Company(creator, "Acme");
            return { company };
        });

        expect(setup.authorization.distributionUserFactTypes()).toEqual([]);
    });
});

function officeSpec(): Specification {
    return model.given(Company).match((c, facts) =>
        facts.ofType(Office).join(o => o.company, c)
    ).specification;
}

function namedStartOfCompany(
    setup: { seeded: { company: Company } },
    specification: Specification
): ReferencesByName {
    const companyRef = dehydrateFact(setup.seeded.company)
        .find(f => f.type === Company.Type)!;
    return { [specification.given[0].label.name]: companyRef };
}

async function givenAuthorizationWithDistribution<T extends Record<string, any>>(
    withDistributionRules: boolean,
    buildFacts: (subscriber: User, creator: User) => Promise<T>
) {
    const storage = new MemoryStore();
    const keystore = new MemoryKeystore();

    const subscriberFact = await keystore.getOrCreateUserFact(subscriberIdentity);
    const creatorFact = await keystore.getOrCreateUserFact(creatorIdentity);
    const subscriber = new User(subscriberFact.fields.publicKey);
    const creator = new User(creatorFact.fields.publicKey);

    const seeded = await buildFacts(subscriber, creator);
    const facts = [
        ...dehydrateFact(subscriber),
        ...dehydrateFact(creator),
        ...Object.values(seeded).flatMap(v => dehydrateFact(v))
    ];
    // Dedupe by hash+type to avoid double-saving the shared predecessors.
    const seenKeys = new Set<string>();
    const uniqueFacts = facts.filter(f => {
        const k = `${f.type}|${f.hash}`;
        if (seenKeys.has(k)) return false;
        seenKeys.add(k);
        return true;
    });
    await storage.save(uniqueFacts.map(f => ({ fact: f, signatures: [] })));

    const fork = new PassThroughFork(storage);
    const observable = new ObservableSource(storage);
    const network = new NetworkNoOp();
    const factManager = new FactManager(fork, observable, storage, network, []);

    const authorizationRules = new AuthorizationRules(model)
        .no(User)
        .any(Company)
        .any(Office)
        .any(Administrator);

    const distributionRules = withDistributionRules
        ? new DistributionRules([])
            .share(model.given(Company).match((c, facts) =>
                facts.ofType(Office).join(o => o.company, c)
            ))
            .with(model.given(Company).match((c, facts) =>
                facts.ofType(Administrator)
                    .join(a => a.company, c)
                    .selectMany(a => facts.ofType(User).join(u => u, a.user))
            ))
        : null;

    const authorization = new AuthorizationKeystore(
        factManager, storage, keystore, authorizationRules, distributionRules);
    return {
        authorization,
        subscriberFact,
        seeded: seeded as T & { company: Company }
    };
}
