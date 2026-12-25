import { FactEnvelope, FactReference, PredecessorCollection, computeHash } from "jinaga";
import { ContentVector, FactId, SaveStep, VectorFact, VectorStep, isSaveStep } from "./vectors";

/**
 * Replaying a content vector's saves onto a store.
 *
 * A vector names its facts by small integers, and gives each one a type and
 * its predecessors by role. jinaga identifies a fact by the hash of its fields
 * and predecessors, so two facts of a type with no fields and no predecessors
 * would collide — a vector's three users, or its two groups, would be one
 * fact. The `id` field carries the vector's own identity into the fact and
 * keeps the hashes distinct. A `Jinaga.User` also gets a `publicKey`, the field
 * every user fact in this system carries, or carries that key alone where the
 * runner passes `userPublicKey`, so that the fact is the one its keystore
 * answers with.
 *
 * The `vector` field keeps one vector's facts apart from another's. Two
 * vectors describe their own store, and most of them name a group `1` and a
 * document `10`; without the name in the fields those are one fact, and a
 * `Deleted` one vector saves would answer another vector's read. A store that
 * outlives a single vector — the Postgres store of `npm run integration`, which
 * holds what every earlier test saved — needs that separation. A fact is
 * immutable, so there is no other way to take one back.
 *
 * A batch adds exactly the facts its `new` list names, and only when it is
 * `closed` and `idsUnique`: the oracle answers all three for the store as it
 * stands before the batch, and a batch that is not both is not stored at all
 * (`vectors/README.md`, "content"). So the replayed store holds exactly the
 * facts the model's store holds at each step.
 */
export class VectorReplay {
    private readonly references = new Map<FactId, FactReference>();

    /**
     * @param name The vector's name, which keeps its facts apart from another
     * vector's.
     * @param userPublicKey The public key of the user a vector id names, for a
     * runner that identifies its readers through a keystore: a `Jinaga.User`
     * then carries that key and nothing else, so the fact this builds is the
     * one the keystore answers with. Omitted, a user fact carries the name and
     * the id like every other fact, which is enough to keep the hashes apart
     * where no reader has to be recognized.
     * @param projectedFields Further fields for a fact, for a runner whose
     * vectors project a field by name. A vector states the id of the fact a
     * field is read from and no value for the field itself, so a fact that
     * carries nothing under that name reads as absent however the field was
     * projected, and a runner comparing values cannot tell a field read from
     * the wrong fact, or omitted entirely, from the right answer. A value per
     * fact closes that. It is not applied to a `Jinaga.User` given a
     * `userPublicKey`: that fact is the keystore's, and another field would
     * change its hash and so its identity.
     */
    constructor(
        readonly name: string,
        private readonly userPublicKey?: (id: FactId) => string,
        private readonly projectedFields?: (fact: VectorFact) => { [field: string]: any }
    ) { }

    /** The fact this vector id names, once a stored batch has carried it. */
    reference(id: FactId): FactReference | undefined {
        return this.references.get(id);
    }

    /**
     * The envelopes of a batch, recording each fact's reference.
     *
     * Throws when a fact names a predecessor no stored batch has carried.
     * A `closed` batch cannot do that, so only a caller replaying a batch the
     * vector does not store reaches it.
     */
    envelopes(facts: VectorFact[]): FactEnvelope[] {
        return facts.map(fact => {
            const envelope = this.envelope(fact);
            if (envelope === undefined) {
                const missing = fact.predecessors.find(predecessor => !this.references.has(predecessor.id));
                throw new Error(`Fact ${fact.id} names predecessor ${missing?.id}, which is not in the store.`);
            }
            return envelope;
        });
    }

    /**
     * Record the references of facts without producing their envelopes, for a
     * caller that needs to name a fact the store does not hold.
     *
     * A request names a content key, and a read names its givens, whether or
     * not this replica holds those facts: `fact-missing` writes to a key that
     * has not arrived, `batch-not-fresh` writes to one whose batch the store
     * rejected, and `given-arrives` reads from a given that arrives later. A
     * runner has to spell those references, and they have to be the same ones
     * the fact carries once it is stored, or the read after it arrives would
     * name a different fact.
     *
     * A fact's reference is determined by its declaration, so declaring it is
     * all this takes. Unlike {@link envelopes}, a fact whose predecessors are
     * not yet recorded is skipped rather than reported: a batch that is not
     * `closed` names a predecessor that is not in the store, which is what
     * makes it a batch the store rejects, and a later batch declares it.
     */
    declare(facts: VectorFact[]): void {
        for (const fact of facts) {
            if (this.references.has(fact.id)) {
                // The first declaration of an id wins. A batch that gives one
                // id to two different facts is refused whole
                // (`batch-ids-not-unique`), so the second fact never enters the
                // store and the id goes on naming the first. Letting the later
                // declaration overwrite would make this pass disagree with the
                // store about which fact the id names.
                continue;
            }
            this.envelope(fact);
        }
    }

    /**
     * The envelope of one fact, recording its reference, or `undefined` when
     * it names a predecessor no recorded declaration has carried.
     */
    private envelope(fact: VectorFact): FactEnvelope | undefined {
        const predecessors: PredecessorCollection = {};
        for (const predecessor of fact.predecessors) {
            const reference = this.references.get(predecessor.id);
            if (reference === undefined) {
                return undefined;
            }
            const role = predecessors[predecessor.role];
            predecessors[predecessor.role] = Array.isArray(role) ? [...role, reference] : [reference];
        }
        const fields = fact.type === "Jinaga.User"
            ? (this.userPublicKey === undefined
                ? { vector: this.name, id: fact.id, publicKey: `---PUBLIC KEY ${fact.id}---` }
                : { publicKey: this.userPublicKey(fact.id) })
            : { vector: this.name, id: fact.id, ...this.projectedFields?.(fact) };
        const hash = computeHash(fields, predecessors);
        this.references.set(fact.id, { type: fact.type, hash });
        return { fact: { type: fact.type, hash, predecessors, fields }, signatures: [] };
    }
}

/** A step of a vector, and the store as it stands when that step runs. */
export interface ReplayedStep {
    /** The step's index in the vector, so a failure names the step the vector names. */
    index: number;
    step: VectorStep;
    replay: VectorReplay;
}

/**
 * Replay `vector`'s saves onto `save`, calling `onStep` for every step that is
 * not a save, with the store as it stands at that step.
 *
 * @param until The step to stop before, so that a caller which cannot replay a
 * hold or a tick replays the prefix that asks nothing of them
 * (`firstHeldStep` in `vectors.ts`). It defaults to the whole vector, for a
 * caller that answers every step itself.
 * @param name The name the replayed facts carry, which defaults to the
 * vector's own. A runner whose store outlives one run passes a name of its
 * own, so that a rerun's facts are not the previous run's; it has to be the
 * name the declaration pass used, or the two passes would name different facts.
 */
export async function replayVector(
    vector: ContentVector,
    save: (envelopes: FactEnvelope[]) => Promise<unknown>,
    onStep: (replayed: ReplayedStep) => Promise<void>,
    until: number = vector.steps.length,
    name: string = vector.name
): Promise<void> {
    const replay = new VectorReplay(name);
    for (let index = 0; index < until; index++) {
        const step = vector.steps[index];
        if (isSaveStep(step)) {
            if (step.closed && step.idsUnique) {
                // Exactly the facts `new` names, in the batch's order: a fact
                // the store already holds, or one the batch lists twice, is
                // dropped rather than refused.
                await save(replay.envelopes(step.new.map(id => factOf(step, id))));
            }
            continue;
        }
        await onStep({ index, step, replay });
    }
}

/** The fact of this batch that carries `id`, which `new` names. */
function factOf(step: SaveStep, id: FactId): VectorFact {
    const fact = step.save.find(candidate => candidate.id === id);
    if (fact === undefined) {
        throw new Error(`The batch's new list names fact ${id}, which the batch does not carry.`);
    }
    return fact;
}
