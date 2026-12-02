import {
    FactReference,
    Forbidden,
    ReferencesByName,
    Specification,
    UserIdentity,
    buildFeeds
} from "jinaga";

import { CreationAuthorizer, namedStartOf } from "../authorization/authorization-keystore";
import { ContentPolicy } from "./content-service";

/**
 * What the production content policy asks of the rest of the replicator.
 *
 * Both members are already decided elsewhere: `mayCreate` evaluates the
 * configured `AuthorizationRules`, and `verifyDistribution` evaluates the
 * configured `DistributionRules`. `AuthorizationKeystore` implements both, and
 * this policy restates neither (Constitution, Article 2). What it decides is
 * which specifications the distribution rules are asked about, which is the
 * one thing neither of those answers.
 *
 * `mayCreate` comes from `CreationAuthorizer`, the interface the router
 * already holds for it (#274), rather than being spelled a second time here.
 */
export interface ContentAuthorization extends CreationAuthorizer {
    /**
     * Resolves when the distribution rules send every one of `feeds`, read
     * from `namedStart`, to this user, and throws {@link Forbidden} when they
     * do not.
     */
    verifyDistribution(
        userIdentity: UserIdentity | null,
        feeds: Specification[],
        namedStart: ReferencesByName
    ): Promise<void>;
}

/**
 * The two members of {@link ContentPolicy} that come from the rules the server
 * is configured with, as Phase 1 of #261 answers them.
 *
 * `distributes` is a black box in Phase 1: it asks the configured
 * `DistributionRules` whether this reader may have the results of the proof
 * they presented, which is what `POST /read` asks of the same rules today.
 * Phase 2 replaces it with rule proofs.
 *
 * The hash and the size limit are not here. They are derived from the model
 * (#281), not from these rules, and nothing about them is configured
 * (Constitution, Article 2).
 */
export class ConfiguredContentPolicy implements Pick<ContentPolicy, "mayCreate" | "distributes"> {
    constructor(
        private readonly authorization: ContentAuthorization
    ) { }

    mayCreate(user: UserIdentity, fact: FactReference): Promise<boolean> {
        return this.authorization.mayCreate(user, fact);
    }

    /**
     * Whether the distribution rules send the results of this specification,
     * read from these givens, to this user (RR-3).
     *
     * The specification is broken into feeds, as `POST /read` breaks the one
     * it is given, and every feed must be distributable to this reader.
     *
     * **A specification with no matches yields no feeds**, and
     * `canDistributeToAll` over no feeds succeeds vacuously: every rule holds
     * of every member of the empty set. The proof jinaga-spec calls
     * `content-fact-as-given`, `(d: Document) { } => d`, is exactly that
     * shape, and it yields the content key it is given on every store that
     * holds the fact. A policy that passed the empty list on would therefore
     * serve any object to anyone who could name its fact, authenticated or
     * not.
     *
     * So the empty list is never formed: a specification that yields no feeds
     * is asked about as itself, which is the reader's own question and the
     * narrowest thing the rules can be asked. `feedWithDistribution` passes a
     * specification to the same call for the same reason. The rules then
     * answer it as they answer any other specification — a proof no rule
     * covers is denied `no-matching-rule` — so no guard rejects the empty list
     * and none has anything left to reject (Constitution, Article 3).
     *
     * A reader is admitted where the rules are silent, which is to say where
     * no distribution rules are configured at all. That is what `POST /read`
     * answers today for the same configuration, and it is the one place this
     * method inherits rather than decides.
     */
    async distributes(
        user: UserIdentity | null,
        specification: Specification,
        givens: FactReference[]
    ): Promise<boolean> {
        const feeds = buildFeeds(specification);
        const proofs = feeds.length > 0 ? feeds : [specification];
        const namedStart = namedStartOf(specification, givens);
        try {
            await this.authorization.verifyDistribution(user, proofs, namedStart);
            return true;
        }
        catch (error) {
            if (error instanceof Forbidden) {
                // Which rule refused, and why, is not carried out of here. A
                // content read answers 403 with nothing about the object
                // behind it (RR-5, SEC-5), so the reason has no reader.
                return false;
            }
            throw error;
        }
    }
}
