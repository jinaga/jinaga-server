import {
    FactEnvelope,
    FactReference,
    ObservableSourceImpl,
    ProjectedResult,
    Specification,
    SpecificationListener,
    Storage,
    Trace
} from "jinaga";
import { PoolClient } from "pg";

import { NotificationListener } from "./notification-listener";

/**
 * Facts saved by any process that shares this store's database, this one
 * included, told to the listeners of a feed stream.
 *
 * A stream session learns of a save in its own process from the fact
 * manager's observers. Nothing in the process tells it of a save that another
 * process commits, though that save is in the graph the session answers for.
 * Every save therefore notifies, on commit, the facts it added; each process
 * runs the specification listeners registered here for those facts, exactly
 * as its fact manager runs them for its own saves, and a listener that
 * matches wakes its session to read from its bookmark.
 *
 * A wake only starts a read from the session's bookmark, so a spurious one
 * costs a read and a missing one loses liveness. Wakes are therefore made
 * complete, not exact: a process hears its own saves here too, and when it
 * may have missed notifications (before its listener first connects, while
 * it is down, and the moment it listens again) it wakes every session it
 * serves through `onCatchUp`.
 */
export interface FactArrivals {
    addSpecificationListener(specification: Specification, onResult: (results: ProjectedResult[]) => Promise<void>): SpecificationListener;
    removeSpecificationListener(listener: SpecificationListener): void;
    /**
     * Called whenever notifications may have been missed: when the listener
     * starts listening, and every `catchUpMs` while it is not. Returns a
     * function that unsubscribes.
     */
    onCatchUp(handler: () => void): () => void;
}

/** The channel on which every save notifies the facts it added. */
export function saveChannel(schema: string): string {
    return `jinaga_save.${schema}`;
}

/**
 * Postgres refuses a payload of 8000 bytes or more. A save that adds more
 * facts than fit in one notifies several, each a JSON array of
 * `[type, hash]` pairs.
 */
const maxPayloadBytes = 7900;

export function savePayloads(facts: FactReference[]): string[] {
    const payloads: string[] = [];
    let current: string[] = [];
    let bytes = 2;
    for (const fact of facts) {
        const item = JSON.stringify([fact.type, fact.hash]);
        const size = Buffer.byteLength(item) + 1;
        if (current.length > 0 && bytes + size > maxPayloadBytes) {
            payloads.push(`[${current.join(",")}]`);
            current = [];
            bytes = 2;
        }
        current.push(item);
        bytes += size;
    }
    if (current.length > 0) {
        payloads.push(`[${current.join(",")}]`);
    }
    return payloads;
}

/**
 * Notify, on `connection`, that the facts were saved. Inside a transaction
 * the notification is delivered when it commits, and discarded if it rolls
 * back; outside one, at once.
 */
export async function notifySaved(connection: PoolClient, schema: string, facts: FactReference[]): Promise<void> {
    const payloads = savePayloads(facts);
    if (payloads.length > 0) {
        await connection.query('SELECT pg_notify($1, p) FROM unnest($2::text[]) AS p',
            [saveChannel(schema), payloads]);
    }
}

function parsePayload(payload: string): FactReference[] {
    try {
        const pairs = JSON.parse(payload);
        if (Array.isArray(pairs)) {
            return pairs
                .filter(p => Array.isArray(p) && typeof p[0] === "string" && typeof p[1] === "string")
                .map(([type, hash]) => ({ type, hash }));
        }
    }
    catch (error) {
        Trace.warn(`An unreadable save notification was ignored: ${error}`);
    }
    return [];
}

/** How often every session re-reads while the listener is not listening. Default 5000. */
export const defaultCatchUpMs = 5000;

export class PostgresFactArrivals implements FactArrivals {
    /**
     * A source of its own, not the fact manager's: the listeners here are the
     * stream sessions', and a server's own observers already hear its saves
     * once through the fact manager.
     */
    private readonly source: ObservableSourceImpl;
    private readonly catchUpHandlers = new Set<() => void>();
    private catchUpTimer: NodeJS.Timeout | null = null;
    private closed = false;

    constructor(
        private readonly listener: NotificationListener,
        schema: string,
        store: Storage,
        private readonly catchUpMs: number = defaultCatchUpMs
    ) {
        this.source = new ObservableSourceImpl(store);
        listener.subscribe(saveChannel(schema), {
            notification: payload => this.arrived(parsePayload(payload)),
            listening: () => {
                this.stopCatchUpTimer();
                this.catchUp();
            },
            deaf: () => this.startCatchUpTimer(),
            confirm: () => undefined
        });
    }

    addSpecificationListener(specification: Specification, onResult: (results: ProjectedResult[]) => Promise<void>): SpecificationListener {
        this.listen();
        return this.source.addSpecificationListener(specification, onResult);
    }

    removeSpecificationListener(listener: SpecificationListener): void {
        this.source.removeSpecificationListener(listener);
    }

    onCatchUp(handler: () => void): () => void {
        this.catchUpHandlers.add(handler);
        this.listen();
        return () => {
            this.catchUpHandlers.delete(handler);
        };
    }

    close(): void {
        this.closed = true;
        this.stopCatchUpTimer();
    }

    private listen(): void {
        if (this.closed) {
            return;
        }
        if (!this.listener.isListening) {
            this.startCatchUpTimer();
        }
        this.listener.start();
    }

    private arrived(references: FactReference[]): void {
        if (this.closed || references.length === 0) {
            return;
        }
        // The source reads each listener's specification from the saved
        // fact's reference alone, so the reference is all an envelope needs.
        const envelopes: FactEnvelope[] = references.map(reference => ({
            fact: { type: reference.type, hash: reference.hash, fields: {}, predecessors: {} },
            signatures: []
        }));
        this.source.notify(envelopes).catch(error => Trace.error(error));
    }

    private catchUp(): void {
        if (this.closed) {
            return;
        }
        for (const handler of [...this.catchUpHandlers]) {
            try {
                handler();
            }
            catch (error) {
                Trace.error(error);
            }
        }
    }

    private startCatchUpTimer(): void {
        if (this.catchUpTimer || this.closed) {
            return;
        }
        this.catchUpTimer = setInterval(() => this.catchUp(), this.catchUpMs);
        this.catchUpTimer.unref();
    }

    private stopCatchUpTimer(): void {
        if (this.catchUpTimer) {
            clearInterval(this.catchUpTimer);
            this.catchUpTimer = null;
        }
    }
}
