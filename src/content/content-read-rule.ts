import {
    FactReference,
    Label,
    NamedComponentProjection,
    Prepared,
    Specification,
    Storage,
    assignment,
    correspondencesOf,
    prepare,
    validateSpecification,
    wellFormedErrors
} from "jinaga";

import { Proof } from "./content-service";
import { proofErrors } from "./proof-bound";
import { confirms, descendants } from "./proof-confirms";

// The rule that decides a content read, ported from jinaga-spec's
// `Policy.admits`, `Policy.matches` and `Policy.matchesNamed`
// (`JinagaSpec/Content.lean`; reference port
// `ports/typescript/content-store.ts`, whose `read_returned` proves what it
// serves) at the jinaga-spec commit `test/content/jinaga-spec.ref` names.
//
// A reader may have a fact's content when some rule *returns* it to them
// through their proof (`Rule.returns`). Three questions, in the order the
// rule asks them:
//
// 1. some descendant of the proof's specification has the canonical form of
//    some descendant of the rule's share specification, which fixes a
//    correspondence of the one's givens to the other's (`Rule.contentMatches`);
// 2. under the facts that correspondence gives the rule's givens, the rule
//    names the reader: it shares with everyone, or its user query yields them
//    (`Rule.names`);
// 3. under those same facts, the rule's own descendant has a solution on the
//    current store that binds one of its unknowns to the key
//    (`Specification.keyProof`, checked with `confirms`).
//
// What this replaces is the question whether the rules distribute the proof's
// *feeds*. jinaga-spec#88 showed that question to be unsound for a read: a
// feed flattens a specification's conditions into matches, so a proof whose
// feeds a rule covers can still ask for something the rule does not share.
// Under a rule sharing a group's documents with no `Ban`, the proof
// `(g) { d [d->group = g] b: Ban [b->doc = d] } => d` has the rule's feeds and
// reads a banned document. Comparing whole specifications by canonical form
// asks instead whether the rule shares the shape the reader wrote, conditions
// and tuple included.
//
// Nothing here answers from the proof's projection, from an ancestor of the
// key, or from a given: the key must be bound to an unknown of the *rule's*
// descendant, which is what keeps a reader from naming a fact the rule's own
// specification never yields.
//
// The canonical-form comparison is jinaga.js's (`prepare`,
// `correspondencesOf`, `assignment`, from jinaga 6.19.1), which is the same
// relation its `DistributionEngine` compares a feed with a rule by. This
// module states no part of it again (Constitution, Article 4), and the two
// checks a rule's specifications still get — that the key specification is
// well formed, and that the user query is one a read could be bound with —
// go through `wellFormedErrors` and this server's own `proofErrors`, for the
// same reason.
//
// A rule a loader would refuse is not refused here. jinaga-spec's handlers
// run on any policy and check what they run (`checkPolicy` is the loader's
// job, and jinaga.js's `DistributionRules` already refuses a rule as it is
// built), so a rule whose key specification or user query does not pass
// authorizes nothing and the rest of the policy still answers.

/**
 * One distribution rule, as this rule reads it: what it shares, and the query
 * that says who may have it.
 *
 * `user` is `null` for a rule that shares with everyone. That is the only
 * rule an anonymous reader is ever named by.
 *
 * It is an interface rather than jinaga's `DistributionRules` so that
 * jinaga-spec's conformance vectors, whose rules are data, and production,
 * whose rules come from the configured `DistributionRules`, ask one
 * implementation of the rule (Constitution, Article 4).
 */
export interface ContentDistributionRule {
    readonly share: Specification;
    readonly user: Specification | null;
}

/** One way a rule's share specification matches a proof (`Rule.contentMatches`). */
interface ContentMatch {
    /** The rule's descendant whose canonical form the proof's descendant has. */
    readonly specification: Specification;
    /** Its used givens, which are the givens of its key specification. */
    readonly givens: Label[];
    /** The facts the correspondence gives the rule's givens, by name. */
    readonly facts: Map<string, FactReference>;
}

/** A rule's share specification with every descendant prepared for comparison. */
interface PreparedRule {
    readonly rule: ContentDistributionRule;
    readonly descendants: { specification: Specification; prepared: Prepared }[];
}

/** A descendant of a proof's specification, prepared, with its givens bound. */
interface PreparedRead {
    readonly prepared: Prepared;
    readonly facts: Map<string, FactReference>;
}

/**
 * The content read rule over a set of distribution rules.
 *
 * The rules are prepared once, when the policy is built: `prepare` is the
 * expensive half of the canonical-form comparison, and a server answers reads
 * against one set of rules for as long as it runs.
 */
export class ContentReadRule {
    private readonly rules: PreparedRule[];

    constructor(
        private readonly storage: Storage,
        rules: ContentDistributionRule[]
    ) {
        this.rules = rules.map(rule => ({
            rule,
            descendants: descendants(rule.share).map(specification => ({
                specification,
                prepared: prepare(specification)
            }))
        }));
    }

    /**
     * Some rule's share specification matches the proof (`Policy.matches`).
     *
     * Reads no store and no identity, so it is the same answer for every
     * reader. A read it refuses is refused with `forbidden`, whoever asks:
     * a token cannot make a rule share a shape none of them shares.
     */
    matches(proof: Proof): boolean {
        const reads = this.readsOf(proof);
        return this.rules.some(rule => contentMatches(rule, reads).length > 0);
    }

    /**
     * Some rule **with a user query** matches the proof
     * (`Policy.matchesNamed`): whether a token could help.
     *
     * Reads no store. Where only rules with no user query match, every rule
     * that matches names every reader, so an anonymous reader who is still
     * not admitted is refused for what the proof asks rather than for who
     * they are, and a token would change nothing (`admits_token_useless`).
     */
    matchesNamed(proof: Proof): boolean {
        const reads = this.readsOf(proof);
        return this.rules.some(rule =>
            rule.rule.user !== null && contentMatches(rule, reads).length > 0);
    }

    /**
     * Some rule returns `key` to `reader` through the proof
     * (`Policy.admits`): what a read asks.
     *
     * `reader` is the fact of the reader's identity, or `null` for an
     * anonymous reader, which only a rule with no user query names.
     *
     * Asked of a bound proof (RR-1), which a read establishes first: the
     * theorem that ties `confirms` to what the specification yields is stated
     * for one.
     */
    async admits(reader: FactReference | null, key: FactReference, proof: Proof): Promise<boolean> {
        const reads = this.readsOf(proof);
        for (const rule of this.rules) {
            for (const match of contentMatches(rule, reads)) {
                if (await this.returns(rule.rule, reader, key, match)) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * The rule returns `key` to the reader through this way of matching the
     * proof (`Rule.returns`, for one match).
     */
    private async returns(
        rule: ContentDistributionRule,
        reader: FactReference | null,
        key: FactReference,
        match: ContentMatch
    ): Promise<boolean> {
        if (!await this.names(rule, reader, match)) {
            return false;
        }
        const specification = keySpecification(match);
        // `Specification.isKeyRunnable`: the read evaluates the rule's own
        // descendant, so the specification it evaluates has to be well
        // formed. It is not checked for connectedness, because the read never
        // serves it as feeds (`returns_indistinguishable`).
        if (wellFormedErrors(specification).length > 0) {
            return false;
        }
        const givens = factsOf(match.givens, match.facts);
        if (givens === undefined) {
            // `Specification.keyProof`: the correspondence left one of the
            // rule's givens unbound, so there is no read to run.
            return false;
        }
        return confirms(this.storage, specification, givens, key);
    }

    /**
     * The rule, with its givens given the facts of this match, names the
     * reader (`Rule.names`): it shares with everyone, or the reader is a user
     * its user query yields.
     *
     * An anonymous reader is named only by a rule with no user query. A user
     * query is run as written, never cut into feeds, so it is checked with
     * the same clauses a read's own proof is checked with (`Proof.runnable`);
     * one that does not pass authorizes nobody.
     */
    private async names(
        rule: ContentDistributionRule,
        reader: FactReference | null,
        match: ContentMatch
    ): Promise<boolean> {
        if (rule.user === null) {
            return true;
        }
        if (reader === null) {
            return false;
        }
        const givens = factsOf(rule.share.given.map(given => given.label), match.facts);
        if (givens === undefined) {
            return false;
        }
        if (!runnable(rule.user, givens)) {
            return false;
        }
        return confirms(this.storage, rule.user, givens, reader);
    }

    /** Each descendant of the proof's specification, prepared, with its givens bound. */
    private readsOf(proof: Proof): PreparedRead[] {
        return descendants(proof.specification).map(specification => ({
            prepared: prepare(specification),
            facts: boundGivens(specification, proof.givens)
        }));
    }
}

/**
 * Every way the rule's share specification matches the proof: for each
 * descendant of the proof, each descendant of the share specification, and
 * each correspondence of the one to the other, the rule's descendant and the
 * facts that correspondence gives its givens (`Rule.contentMatches`).
 *
 * Every correspondence counts, not the first: a form's symmetries relate
 * several, and the rule's user query may name the reader under any one of
 * them.
 */
function contentMatches(rule: PreparedRule, reads: PreparedRead[]): ContentMatch[] {
    return reads.flatMap(read => rule.descendants.flatMap(descendant =>
        correspondencesOf(read.prepared, descendant.prepared).map(gamma => ({
            specification: descendant.specification,
            givens: descendant.prepared.givens,
            facts: assignment(gamma, read.facts)
        }))));
}

/**
 * What the read runs of a rule's descendant (`Specification.keySpec`): its
 * matches, over the givens it uses, projecting every unknown.
 *
 * Every unknown, because the rule returns the key when a solution binds *any*
 * of them to it. The rule's own projection says what a feed of it would
 * serve, which is a different question and plays no part here (T5).
 */
function keySpecification(match: ContentMatch): Specification {
    const components: NamedComponentProjection[] = match.specification.matches.map(m => ({
        type: "fact",
        name: m.unknown.name,
        label: m.unknown.name
    }));
    return {
        given: match.givens.map(label => ({ label, conditions: [] })),
        matches: match.specification.matches,
        projection: { type: "composite", components }
    };
}

/**
 * The rule's user query, with these facts for its givens, is one a read could
 * be run with (`Proof.runnable`).
 *
 * A user query is evaluated as it is written, never cut into feeds, so it is
 * checked for the same three properties a read's own proof is checked for —
 * bound givens, well formed, connected — plus rootedness: every match, at
 * every depth, joined to a given or a prior label by a path condition. A
 * query without that is one no replicator can evaluate, so it names nobody and
 * the rule authorizes nobody (`rule-user-query-without-a-path`).
 *
 * Both halves come from decisions this repository already holds:
 * `proofErrors` is the RR-1 check a read's own proof gets, and
 * `validateSpecification` is jinaga.js's own reading of rootedness, which its
 * parser and `DistributionRules` apply to a rule as they build it. Neither is
 * restated here (Constitution, Article 4).
 *
 * `validateSpecification` asks slightly more than jinaga-spec's
 * `isRootedDeep`: it requires the path condition to come *first* among a
 * match's conditions, where jinaga-spec requires only that the match have one.
 * A query that passes one and not the other is one jinaga.js's parser would
 * never have produced, and no conformance vector carries one.
 */
function runnable(user: Specification, givens: FactReference[]): boolean {
    return proofErrors(user, givens).length === 0
        && validateSpecification(user).length === 0;
}

/**
 * The facts for these labels, in order, or `undefined` where one is unbound.
 *
 * A correspondence binds the givens of the rule's descendant that its matches
 * use. A given outside that set is unbound, and a specification that needs one
 * has no read to run (`Rule.userProof`, `Specification.keyProof`).
 */
function factsOf(labels: Label[], facts: Map<string, FactReference>): FactReference[] | undefined {
    const references: FactReference[] = [];
    for (const label of labels) {
        const reference = facts.get(label.name);
        if (reference === undefined) {
            return undefined;
        }
        references.push(reference);
    }
    return references;
}

/**
 * The facts the proof binds to a descendant's givens, by name (`bindGivens`).
 *
 * Positional, as every other reading of a proof's givens is. A specification
 * that declares a name twice binds the first, and RR-1 refuses the read
 * before this is asked of it.
 */
function boundGivens(specification: Specification, givens: FactReference[]): Map<string, FactReference> {
    const facts = new Map<string, FactReference>();
    specification.given.forEach((given, index) => {
        if (index < givens.length && !facts.has(given.label.name)) {
            facts.set(given.label.name, givens[index]);
        }
    });
    return facts;
}
