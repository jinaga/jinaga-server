import { FactReference, Specification, UserIdentity } from "jinaga";

import { CreationAuthorizer } from "../authorization/authorization-keystore";
import { ContentPolicy } from "./content-service";

/**
 * The two members of {@link ContentPolicy} that come from the rules the server
 * is configured with, as Phase 1 of #261 answers them.
 *
 * `mayCreate` is already decided elsewhere: it evaluates the configured
 * `AuthorizationRules`, which `AuthorizationKeystore` implements behind
 * {@link CreationAuthorizer} (#274). This policy forwards to it and restates
 * none of it (Constitution, Article 2).
 *
 * `distributes` refuses every read, and reads no rules to do it. There is no
 * rule here for it to ask yet:
 *
 * - Asking the rules about the proof's **feeds** is not the question. A feed
 *   flattens a specification's conditions into matches, so a proof can be
 *   covered by a rule's feeds without being the rule's specification, and a
 *   reader then gets content the rule does not share (#323, item 1).
 * - The rule jinaga-spec proves instead compares whole specifications by
 *   canonical form. This server reaches that comparison through jinaga.js, and
 *   jinaga.js does not have it yet (jinaga/jinaga.js#479).
 *
 * Refusing until that rule lands is what keeps "admitted by a rule jinaga-spec
 * rejected" out of the states this policy can represent (Constitution,
 * Article 3), rather than admitting a read now and narrowing it later. No read
 * route is mounted, so nothing a client can do today reaches this answer. The
 * read rule arrives with #323 and the route with #283.
 *
 * The hash and the size limit are not here. They are derived from the model
 * (#281), not from these rules, and nothing about them is configured
 * (Constitution, Article 2).
 */
export class ConfiguredContentPolicy implements Pick<ContentPolicy, "mayCreate" | "distributes"> {
    constructor(
        private readonly authorization: CreationAuthorizer
    ) { }

    mayCreate(user: UserIdentity, fact: FactReference): Promise<boolean> {
        return this.authorization.mayCreate(user, fact);
    }

    /**
     * Whether the distribution rules send the results of this specification,
     * read from these givens, to this user (RR-3).
     *
     * Always false, for every reader, every specification and every givens,
     * and whether or not distribution rules are configured. The class comment
     * says why there is no rule to ask: the question needs a comparison of
     * whole specifications by canonical form, which jinaga.js does not expose
     * yet (jinaga/jinaga.js#479), and the feeds a proof builds do not answer
     * it (#323, item 1).
     *
     * The parameters stay in the signature because this implements
     * {@link ContentPolicy.distributes}, which is what `ContentService.read`
     * asks. `user` widens to `null` because a caller with no identity is
     * refused here too, though `ContentService.read` answers RR-2 before it
     * ever gets this far.
     */
    async distributes(
        _user: UserIdentity | null,
        _specification: Specification,
        _givens: FactReference[]
    ): Promise<boolean> {
        return false;
    }
}
