import { Trace } from "jinaga";
import { Client } from "pg";

/** How often the listener proves it still delivers, and how long it may go unproven. */
export interface ListenerTiming {
    /** How often a heartbeat query is sent. */
    heartbeatMs: number;
    /** How long a heartbeat may go unanswered before the connection is dropped. */
    maxSilenceMs: number;
}

/** What one channel's subscriber is told. */
export interface ChannelSubscriber {
    /** A notification on the channel, in the order the listening session received it. */
    notification(payload: string): void;
    /** The connection is listening: every notification committed from now on will arrive. */
    listening(): void;
    /** The connection is gone: notifications may be lost until `listening` is called again. */
    deaf(): void;
    /**
     * A heartbeat sent at `sentAt` was answered: every notification committed
     * before then has been delivered.
     */
    confirm(sentAt: number): void;
}

/**
 * One connection, outside the pool, that LISTENs on a fixed set of channels
 * for the notifications other processes' transactions send on commit.
 *
 * One connection rather than one per purpose, because Postgres orders the
 * notifications a session receives by commit, and only within that session.
 * A subscriber that must see one channel's notification before another's
 * (the feed log's invalidation before a save's wake, so that a woken read is
 * not answered from a stale watermark) can rely on that order only if both
 * arrive here.
 *
 * Postgres delivers to a listening session every notification committed
 * after its LISTEN. When the connection drops, every subscriber hears
 * `deaf`, and the listener connects again a second later; `listening` then
 * tells them that notifications flow again, so that each can make up for
 * what it may have missed. A connection can also die without closing (a NAT
 * that drops an idle connection leaves both ends open), so a heartbeat query
 * every `heartbeatMs` proves delivery, and one unanswered for `maxSilenceMs`
 * drops the connection.
 */
export class NotificationListener {
    private readonly subscribers = new Map<string, ChannelSubscriber[]>();
    private client: Client | null = null;
    private live = false;
    private heartbeat: NodeJS.Timeout | null = null;
    private closed = false;

    constructor(
        private readonly newClient: () => Client,
        private readonly timing: () => ListenerTiming,
        private readonly now: () => number = Date.now
    ) { }

    /**
     * Subscribe to a channel. Subscribe before the listener starts: a
     * channel added after it connects is listened to from its next connection.
     */
    subscribe(channel: string, subscriber: ChannelSubscriber): void {
        const list = this.subscribers.get(channel) ?? [];
        list.push(subscriber);
        this.subscribers.set(channel, list);
        if (this.live) {
            // Already listening on a set of channels that may not include
            // this one; start over so that it is listened to as well.
            this.drop(this.client!);
        }
    }

    /** Whether the connection is listening now. */
    get isListening(): boolean {
        return this.live;
    }

    /** Connect and listen, unless already connecting, listening or closed. */
    start(): void {
        if (this.client || this.closed) {
            return;
        }
        const client = this.newClient();
        this.client = client;
        const fail = (error?: unknown) => {
            if (this.client !== client) {
                return;
            }
            if (error) {
                Trace.warn(`The notification listener failed: ${error}`);
            }
            this.drop(client);
        };
        client.on("error", fail);
        client.on("end", () => fail());
        client.on("notification", message => {
            if (this.client !== client || !message.payload) {
                return;
            }
            for (const subscriber of this.subscribers.get(message.channel) ?? []) {
                subscriber.notification(message.payload);
            }
        });
        const channels = [...this.subscribers.keys()];
        client.connect()
            .then(() => client.query(channels.map(c => `LISTEN "${c.replace(/"/g, '""')}";`).join(" ")))
            .then(() => {
                if (this.client === client) {
                    // A listening socket does not keep the process alive.
                    (client as any).connection?.stream?.unref?.();
                    this.live = true;
                    this.startHeartbeat(client, fail);
                    this.each(s => s.listening());
                }
            }, fail);
    }

    /** Stop listening for good. */
    async close(): Promise<void> {
        this.closed = true;
        const client = this.client;
        if (client) {
            this.client = null;
            this.stopHeartbeat();
            const wasLive = this.live;
            this.live = false;
            if (wasLive) {
                this.each(s => s.deaf());
            }
            await client.end().catch(() => undefined);
        }
    }

    private drop(client: Client): void {
        this.client = null;
        this.stopHeartbeat();
        this.live = false;
        this.each(s => s.deaf());
        client.end().catch(() => undefined);
        // A connection that went silent never answers the end; let go of
        // its socket rather than wait.
        (client as any).connection?.stream?.destroy?.();
        if (!this.closed) {
            setTimeout(() => this.start(), 1000).unref();
        }
    }

    private each(action: (subscriber: ChannelSubscriber) => void): void {
        for (const list of this.subscribers.values()) {
            for (const subscriber of list) {
                action(subscriber);
            }
        }
    }

    /**
     * Prove, every `heartbeatMs`, that the listening connection still
     * delivers: an answered query confirms every notification committed
     * before it was sent, since Postgres sends a pending notification before
     * the result of a later query on the same connection.
     */
    private startHeartbeat(client: Client, fail: (error?: unknown) => void): void {
        let pending: number | null = null;
        const beat = () => {
            if (this.client !== client) {
                return;
            }
            const at = this.now();
            if (pending !== null) {
                if (at - pending > this.timing().maxSilenceMs) {
                    fail(new Error(`no answer to a heartbeat in ${at - pending} ms`));
                }
                return;
            }
            pending = at;
            client.query('SELECT 1').then(() => {
                if (this.client === client) {
                    this.each(s => s.confirm(at));
                }
                pending = null;
            }, fail);
        };
        this.stopHeartbeat();
        this.heartbeat = setInterval(beat, this.timing().heartbeatMs);
        this.heartbeat.unref();
    }

    private stopHeartbeat(): void {
        if (this.heartbeat) {
            clearInterval(this.heartbeat);
            this.heartbeat = null;
        }
    }
}
