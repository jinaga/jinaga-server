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
import { descendants, projectedLabels } from "./proof-confirms";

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
 * One feed per root given the proof's projection names, at any depth of child
 * specification: `(l: T) { } => l`, the question of whether the rules share
 * that fact itself with the reader.
 *
 * Which labels a proof's results name is already derived once, by the pair
 * `confirms` reads to decide whether the proof yields the content key
 * (`proof-confirms.ts`). This reads the same pair rather than walking the
 * projection a second time, so the labels that could yield the key and the
 * labels the rules are asked about are one set and cannot drift apart
 * (Constitution, Article 8).
 *
 * A label bound by a match is left to `buildFeeds`, and a given the projection
 * does not name gets no feed, because it is not in the results. Conditions on
 * the given are not carried onto its feed: the question is about the fact, and
 * `confirms` does not read them either.
 */
function projectedGivenFeeds(specification: Specification): Specification[] {
    const projected = new Set(descendants(specification)
        .flatMap(descendant => projectedLabels(descendant.projection)));
    return specification.given
        .filter(given => projected.has(given.label.name))
        .map(given => ({
            given: [{ label: given.label, conditions: [] }],
            matches: [],
            projection: { type: "fact" as const, label: given.label.name }
        }));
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
     * **`buildFeeds` produces one feed per match, and a given is not a
     * match.** A given the projection names is in the proof's results all the
     * same, so the rules would be asked about everything the proof reaches
     * except that fact. Two shapes reach it, and they are one defect:
     *
     * - `(d: Document) { } => d`, jinaga-spec's `content-fact-as-given`,
     *   yields no feeds at all, and `canDistributeToAll` over no feeds
     *   succeeds vacuously: every rule holds of every member of the empty
     *   set.
     * - A proof whose matches the rules do cover, carrying the content fact
     *   beside them as a projected given, is admitted on those feeds while
     *   nothing is asked about the fact itself. Its feed list is not empty, so
     *   a fallback for the empty one does not reach it.
     *
     * Either way the proof yields the content key, on every store that holds
     * the fact, to a reader the rules were never asked about.
     *
     * So the feeds the rules are asked about are `buildFeeds(specification)`
     * **plus one feed per root given the projection names**, which asks
     * whether the rules share that fact itself with this reader. Every fact in
     * the proof's results is then either covered by a feed or not in the
     * results, so there is no state left for a guard to reject (Constitution,
     * Article 3). The rules answer each feed as they answer any other — a
     * proof no rule covers is denied `no-matching-rule` — and a reader who may
     * have the object proves it through a match, which gains no feed here and
     * is answered exactly as before.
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
        const proofs = [
            ...buildFeeds(specification),
            ...projectedGivenFeeds(specification)
        ];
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
