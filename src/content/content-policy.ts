import { DistributionRules, FactReference, Storage, UserIdentity } from "jinaga";

import { CreationAuthorizer } from "../authorization/authorization-keystore";
import { Keystore } from "../keystore";
import { ContentDistributionRule, ContentReadRule } from "./content-read-rule";
import { ContentPolicy, Proof } from "./content-service";

/**
 * The members of {@link ContentPolicy} that come from the rules the server is
 * configured with, as Phase 1 of #261 answers them.
 *
 * `mayCreate` is already decided elsewhere: it evaluates the configured
 * `AuthorizationRules`, which `AuthorizationKeystore` implements behind
 * {@link CreationAuthorizer} (#274). This policy forwards to it and restates
 * none of it (Constitution, Article 2).
 *
 * `matches`, `matchesNamed` and `admits` are the three questions jinaga-spec's
 * read rule asks (`Policy.matches`, `Policy.matchesNamed`, `Policy.admits`),
 * and they are asked of the configured `DistributionRules`: each rule's share
 * specification and its user query, read as they were configured. The rule
 * itself is stated once, in {@link ContentReadRule}, which jinaga-spec's
 * conformance vectors ask as well (Constitution, Article 4). Nothing about it
 * is restated here; this class supplies the rules, the store the rule reads,
 * and the fact that stands for the reader.
 *
 * They replace `distributes`, which refused every read. That refusal was
 * deliberate: the question it would otherwise have asked, whether the rules
 * distribute the proof's *feeds*, is unsound for a read (jinaga-spec#88), and
 * the comparison the sound rule needs was not published. jinaga 6.19.1
 * publishes it, so the rule is asked now rather than deferred.
 *
 * **A server with no distribution rules shares no content.** `matches` reads
 * the configured rules, and an empty set matches no proof, so every read is
 * `forbidden`. That is jinaga-spec's answer, and it is the answer `distributes`
 * already gave. It is not the convention `POST /read` follows, where no rules
 * configured means no page is refused
 * (`src/authorization/authorization-keystore.ts`): a reader of an object
 * learns the bytes of a fact rather than which facts exist, so the two differ
 * on purpose rather than by oversight.
 *
 * The hash and the size limit are not here. They are derived from the model
 * (#281), not from these rules, and nothing about them is configured
 * (Constitution, Article 2).
 */
export class ConfiguredContentPolicy
    implements Pick<ContentPolicy, "mayCreate" | "matches" | "matchesNamed" | "admits"> {
    private readonly rule: ContentReadRule;

    constructor(
        private readonly authorization: CreationAuthorizer,
        storage: Storage,
        private readonly keystore: Keystore,
        distributionRules: DistributionRules | null
    ) {
        this.rule = new ContentReadRule(storage, rulesOf(distributionRules));
    }

    mayCreate(user: UserIdentity, fact: FactReference): Promise<boolean> {
        return this.authorization.mayCreate(user, fact);
    }

    /** Whether some configured rule's share specification matches the proof (RR-3). */
    matches(proof: Proof): boolean {
        return this.rule.matches(proof);
    }

    /** Whether some configured rule with a user query matches the proof. */
    matchesNamed(proof: Proof): boolean {
        return this.rule.matchesNamed(proof);
    }

    /**
     * Whether some configured rule returns `key` to this reader through the
     * proof (RR-3 and RR-4).
     *
     * A rule's user query yields facts, so the reader enters it as the fact
     * their identity stands for. That fact is the keystore's, as it is for
     * every other decision this server makes about a caller
     * (`AuthorizationKeystore.mayCreate`), rather than derived a second way
     * from the identity (Constitution, Article 2). An anonymous reader has
     * none, and is named only by a rule that shares with everyone.
     */
    async admits(user: UserIdentity | null, key: FactReference, proof: Proof): Promise<boolean> {
        const reader = user === null ? null : await this.readerFact(user);
        return this.rule.admits(reader, key, proof);
    }

    /**
     * The fact the reader's identity stands for, creating their key pair if
     * this server has not issued one yet.
     *
     * `getOrCreateUserFact` rather than `getUserFact`, for the reason
     * `AuthorizationKeystore.readerFact` states: the caller is authenticated,
     * and their key pair is derived from that identity wherever it is needed
     * rather than only on the routes that create it (Constitution, Article 2).
     * A reader who never called `GET /login` is otherwise refused with a 500
     * from this lookup instead of the answer the rules give them (#357). It is
     * idempotent, so a reader who has logged in is answered as before.
     */
    private async readerFact(user: UserIdentity): Promise<FactReference> {
        const fact = await this.keystore.getOrCreateUserFact(user);
        return { type: fact.type, hash: fact.hash };
    }
}

/**
 * The configured distribution rules, as the read rule reads them.
 *
 * `DistributionRules` carries each rule's feeds beside its specification. The
 * read rule reads neither: it compares whole specifications, which is the
 * point of jinaga-spec#88. No rules configured is an empty set, not an
 * exemption.
 */
function rulesOf(distributionRules: DistributionRules | null): ContentDistributionRule[] {
    return (distributionRules?.rules ?? []).map(rule => ({
        share: rule.specification,
        user: rule.user
    }));
}
