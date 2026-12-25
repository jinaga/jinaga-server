import {
    AuthorizationRuleError,
    AuthorizationRules,
    FactEnvelope,
    FactManager,
    FactRecord,
    FactReference,
    MemoryStore,
    NetworkNoOp,
    ObservableSource,
    PassThroughFork,
    User,
    UserIdentity,
    dehydrateFact,
    hydrate
} from "jinaga";

import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { MemoryKeystore } from "../../src/memory/memory-keystore";
import { Post, Site, SiteDeleted, Title, model } from "../models/blog";

/**
 * `AuthorizationKeystore.mayCreate` answers "may user U create this stored
 * fact" (RW-4), which `save` cannot: the engine answers `Existing` for a fact
 * the store already holds before any rule runs, so `save` admits every
 * caller. The first test below pins that mechanism, and the rest check that
 * `mayCreate` does not inherit it.
 */
describe("mayCreate", () => {
    it("admits any caller through save, because the fact is already stored", async () => {
        const f = await givenBlog();

        // B cannot create a post of their own: the rule admits only the
        // site's creator.
        const unsaved = f.post(new Date("2026-12-02T00:00:00Z"));
        await expect(f.save(f.identityB, unsaved.records)).rejects.toBeDefined();

        // Yet B's save of the post A created is accepted, because the engine
        // answers `Existing` for it without consulting the rule. This is the
        // behavior that makes `save` unusable as the RW-4 question.
        await expect(f.save(f.identityB, f.sitePost.records)).resolves.toBeDefined();
    });

    it("admits the user the rule authorizes", async () => {
        const f = await givenBlog();

        expect(await f.authorization.mayCreate(f.identityA, f.sitePost.reference)).toBe(true);
    });

    it("refuses a user the rule does not authorize", async () => {
        const f = await givenBlog();

        expect(await f.authorization.mayCreate(f.identityB, f.sitePost.reference)).toBe(false);
    });

    it("refuses a user the rule does not authorize, whoever signed the stored fact", async () => {
        const f = await givenBlog();

        // In production the stored envelope carries the signature of the user
        // who did create the fact, so give B's attempt everything it would
        // really meet: an authenticated identity and key of their own, and a
        // stored envelope signed by A. Only A's private key is withheld.
        await f.storage.save([{
            fact: f.sitePost.records.find(record => record.type === Post.Type)!,
            signatures: [{ publicKey: await f.publicKeyOf(f.identityA), signature: "c2lnbmF0dXJl" }]
        }]);
        const stored = await f.storage.load([f.sitePost.reference]);
        expect(stored[0].signatures.map(signature => signature.publicKey))
            .toEqual([ await f.publicKeyOf(f.identityA) ]);

        expect(await f.authorization.mayCreate(f.identityB, f.sitePost.reference)).toBe(false);
    });

    it("refuses a user whose fact carries no public key, whoever signed the stored fact", async () => {
        const f = await givenBlog();
        const keyless = await f.givenKeylessUser();

        // The stored envelope is signed by A, whom the rule does authorize, so
        // A's key reaches the authorized population. The user asking has no key
        // of their own, so the membership test is what has to refuse them.
        await f.storage.save([{
            fact: f.sitePost.records.find(record => record.type === Post.Type)!,
            signatures: [{ publicKey: await f.publicKeyOf(f.identityA), signature: "c2lnbmF0dXJl" }]
        }]);

        expect(await f.authorization.mayCreate(keyless, f.sitePost.reference)).toBe(false);
    });

    it("admits a user whose fact carries no public key for a type the rules open to everyone", async () => {
        const f = await givenBlog();
        const keyless = await f.givenKeylessUser();
        const deleted = await f.saveAsA(dehydrateFact(new SiteDeleted(f.site)), SiteDeleted.Type);

        // `any` consults neither the candidates nor the signatures, so it
        // answers "everyone" however the envelope was built and whether or not
        // the user has a key.
        expect(await f.authorization.mayCreate(keyless, deleted)).toBe(true);
    });

    it("admits any user for a type the rules open to everyone", async () => {
        const f = await givenBlog();
        const deleted = await f.saveAsA(dehydrateFact(new SiteDeleted(f.site)), SiteDeleted.Type);

        expect(await f.authorization.mayCreate(f.identityB, deleted)).toBe(true);
    });

    it("refuses every user for a type the rules do not mention", async () => {
        const f = await givenBlog();
        // No rule admits a title, so nobody may create one. Stored directly,
        // because `save` would refuse it for the same reason.
        const records = dehydrateFact(new Title(f.sitePost.fact, "Twas brillig", []));
        await f.storage.save(records.map(fact => ({ fact, signatures: [] })));
        const title = referenceOf(records, Title.Type);

        expect(await f.authorization.mayCreate(f.identityA, title)).toBe(false);
        expect(await f.authorization.mayCreate(f.identityB, title)).toBe(false);
    });

    it("refuses a fact this replica does not hold", async () => {
        const f = await givenBlog();
        const absent = referenceOf(dehydrateFact(f.post(new Date("2026-12-02T00:00:00Z")).fact), Post.Type);

        expect(await f.authorization.mayCreate(f.identityA, absent)).toBe(false);
    });

    it("admits every user when no authorization rules are configured", async () => {
        const f = await givenBlog({ rules: null });

        expect(await f.authorization.mayCreate(f.identityB, f.sitePost.reference)).toBe(true);
    });

    it("refuses rather than faults when a rule cannot be solved", async () => {
        const f = await givenBlog();
        f.breakRules(new AuthorizationRuleError("The traversal must match a user or device."));

        expect(await f.authorization.mayCreate(f.identityA, f.sitePost.reference)).toBe(false);
    });

    it("reports a failure that is not a rule authoring error", async () => {
        const f = await givenBlog();
        f.breakRules(new Error("the store is unreachable"));

        await expect(f.authorization.mayCreate(f.identityA, f.sitePost.reference))
            .rejects.toThrow("the store is unreachable");
    });
});

function referenceOf(records: FactRecord[], type: string): FactReference {
    const record = records.find(r => r.type === type);
    if (record === undefined) {
        throw new Error(`No ${type} was dehydrated.`);
    }
    return { type: record.type, hash: record.hash };
}

const identityA: UserIdentity = { provider: "mock", id: "a" };
const identityB: UserIdentity = { provider: "mock", id: "b" };

async function givenBlog(options: { rules?: AuthorizationRules | null } = {}) {
    const storage = new MemoryStore();
    const keystore = new MemoryKeystore();
    const factManager = new FactManager(
        new PassThroughFork(storage),
        new ObservableSource(storage),
        storage,
        new NetworkNoOp(),
        []);
    const rules = options.rules === undefined
        ? new AuthorizationRules(model)
            .no(User)
            // A specification rule: the post's authorized population is the
            // creator of the site it belongs to.
            .type(Site, site => site.creator)
            .type(Post, post => post.site.creator)
            .any(SiteDeleted)
        : options.rules;
    const authorization = new AuthorizationKeystore(factManager, storage, keystore, rules, null);

    const userA = hydrate<User>(await authorization.getOrCreateUserFact(identityA));
    // B is a real, authenticated user with a key of their own.
    await authorization.getOrCreateUserFact(identityB);

    const site = new Site(userA, "qedcode.com");
    const post = (createdAt: Date) => {
        const fact = new Post(site, createdAt);
        return { fact, records: dehydrateFact(fact), reference: referenceOf(dehydrateFact(fact), Post.Type) };
    };

    const save = (identity: UserIdentity, records: FactRecord[]) => {
        const envelopes: FactEnvelope[] = records.map(fact => ({ fact, signatures: [] }));
        return authorization.save(identity, envelopes);
    };

    const saveAsA = async (records: FactRecord[], type: string) => {
        await save(identityA, records);
        return referenceOf(records, type);
    };

    // A creates the site and a post on it, through the real save path.
    const sitePost = post(new Date("2026-12-01T00:00:00Z"));
    await save(identityA, sitePost.records);

    return {
        authorization,
        storage,
        identityA,
        identityB,
        site,
        sitePost,
        post,
        save,
        saveAsA,
        publicKeyOf: async (identity: UserIdentity) =>
            (await keystore.getUserFact(identity)).fields.publicKey as string,
        // A user whose fact carries no `publicKey` field, which leaves
        // `mayCreate` with an empty candidate set. `MemoryKeystore` always
        // writes a key, so the keystore is stubbed to model a replica that
        // holds a user fact without one.
        //
        // Both lookups are stubbed, so the double answers the same however the
        // code under test reaches the keystore. `mayCreate` resolves a caller
        // through `getOrCreateUserFact` (#357), and stubbing `getUserFact`
        // alone would leave this user holding the key the stub exists to
        // withhold.
        givenKeylessUser: async () => {
            const identity: UserIdentity = { provider: "mock", id: "keyless" };
            const userFact = await authorization.getOrCreateUserFact(identity);
            const keyless = { ...userFact, fields: {} };
            const getUserFact = keystore.getUserFact.bind(keystore);
            keystore.getUserFact = (requested: UserIdentity) =>
                requested.id === identity.id
                    ? Promise.resolve(keyless)
                    : getUserFact(requested);
            const getOrCreateUserFact = keystore.getOrCreateUserFact.bind(keystore);
            keystore.getOrCreateUserFact = (requested: UserIdentity) =>
                requested.id === identity.id
                    ? Promise.resolve(keyless)
                    : getOrCreateUserFact(requested);
            return identity;
        },
        breakRules: (error: Error) => {
            (rules as AuthorizationRules).getAuthorizedPopulationForEnvelope =
                () => Promise.reject(error);
        }
    };
}
