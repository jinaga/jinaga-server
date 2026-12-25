// The work-queue model of the long-poll worker study: items under a queue,
// each eventually excluded by a completion, and the queue specification a
// worker subscribes to. Shared by queue-seed.ts, queue-bench.ts and worker.ts.
import { buildFeeds, FactRecord, FactReference, Specification, SpecificationParser } from "jinaga";
import { existsSync, readFileSync } from "fs";
import { fact, SEED_DIR } from "./common";

export const Q = {
    queue: "Work.Queue",
    item: "Work.Item",
    completion: "Work.Item.Completion",
} as const;

export const mq = {
    queue: (name: string) => fact(Q.queue, { name }, {}),
    item: (queue: FactReference, createdAt: string) => fact(Q.item, { createdAt }, { queue }),
    completion: (item: FactReference) => fact(Q.completion, {}, { item }),
};

function parse(text: string): Specification {
    const p = new SpecificationParser(text);
    p.skipWhitespace();
    return p.parseSpecification();
}

/** Open work: the items of a queue that no completion excludes. */
export const queueSpecification = parse(
    `(q: ${Q.queue}) { i: ${Q.item} [ i->queue: ${Q.queue} = q !E { c: ${Q.completion} [ c->item: ${Q.item} = i ] } ] } => i`);
/** buildFeeds gives two: the completions of the queue's items, and the items with the !E. */
export const queueFeeds = buildFeeds(queueSpecification);
export const feedName = (f: Specification) =>
    f.matches.some(m => m.conditions.some(c => c.type === "existential")) ? "open" : "completions";

export interface QueueEntry { hash: string; size: number; }
export const QUEUE_MANIFEST = `${SEED_DIR}/queue-manifest.json`;
export function loadQueues(): QueueEntry[] {
    if (!existsSync(QUEUE_MANIFEST)) throw new Error(`no ${QUEUE_MANIFEST}: run queue-seed.sh`);
    return JSON.parse(readFileSync(QUEUE_MANIFEST, "utf8"));
}
export const queueRef = (q: QueueEntry): FactReference => ({ type: Q.queue, hash: q.hash });
export type { FactRecord };
