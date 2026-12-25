import { EventEmitter } from "events";
import { Trace, Tracer } from "jinaga";
import { Pool } from "pg";

import { tracePool } from "../../src/jinaga-server";
import { FakeClock } from "../util/fake-clock";

const windowMilliseconds = 10000;

interface Counts {
    total: number;
    idle: number;
    waiting: number;
}

interface MetricLine {
    message: string;
    measurements: { [key: string]: number };
}

class RecordingTracer implements Tracer {
    public readonly info_: string[] = [];
    public readonly warnings: string[] = [];
    public readonly errors: any[] = [];
    public readonly metrics: MetricLine[] = [];

    info(message: string): void {
        this.info_.push(message);
    }

    warn(message: string): void {
        this.warnings.push(message);
    }

    error(error: any): void {
        this.errors.push(error);
    }

    dependency<T>(name: string, data: string, operation: () => Promise<T>): Promise<T> {
        return operation();
    }

    metric(message: string, measurements: { [key: string]: number }): void {
        this.metrics.push({ message, measurements });
    }

    counter(name: string, value: number): void {
    }

    linesNamed(message: string): MetricLine[] {
        return this.metrics.filter(m => m.message === message);
    }
}

// Stands in for a pg Pool. It reports the counts a test chooses and emits the
// events a real pool emits, so tracePool can be driven through a storm without
// a database.
class PoolDouble extends EventEmitter {
    public totalCount = 0;
    public idleCount = 0;
    public waitingCount = 0;
    public ended = false;

    asPool(): Pool {
        return this as unknown as Pool;
    }

    acquire(counts: Counts) {
        this.report(counts);
        this.emit('acquire', {});
    }

    release(counts: Counts) {
        this.report(counts);
        this.emit('release', undefined, {});
    }

    connect(counts: Counts) {
        this.report(counts);
        // A real pool hands the `connect` handler the client it just made,
        // and the handler listens on it, so the double hands over something
        // that can be listened to.
        this.emit('connect', new EventEmitter());
    }

    remove(counts: Counts) {
        this.report(counts);
        this.emit('remove', {});
    }

    fail(error: Error) {
        this.emit('error', error, {});
    }

    private report(counts: Counts) {
        this.totalCount = counts.total;
        this.idleCount = counts.idle;
        this.waitingCount = counts.waiting;
    }
}

describe('tracePool', () => {
    let tracer: RecordingTracer;
    let pool: PoolDouble;
    let clock: FakeClock;

    beforeEach(() => {
        clock = new FakeClock();
        clock.install();
        tracer = new RecordingTracer();
        Trace.configure(tracer);
        pool = new PoolDouble();
    });

    afterEach(() => {
        jest.restoreAllMocks();
        Trace.off();
    });

    it('should write one line for a window of a thousand acquires', () => {
        tracePool(pool.asPool());

        for (let i = 0; i < 1000; i++) {
            pool.acquire({ total: 10, idle: 0, waiting: 0 });
            pool.release({ total: 10, idle: 1, waiting: 0 });
        }

        expect(tracer.metrics).toHaveLength(0);

        clock.advance(windowMilliseconds);

        expect(tracer.linesNamed('Postgres pool')).toHaveLength(1);
        expect(tracer.metrics).toHaveLength(1);
    });

    it('should write no line per acquire', () => {
        tracePool(pool.asPool());

        pool.acquire({ total: 10, idle: 0, waiting: 0 });
        pool.acquire({ total: 10, idle: 0, waiting: 1 });

        expect(tracer.metrics).toHaveLength(0);
        expect(tracer.linesNamed('Postgres acquired')).toHaveLength(0);

        clock.advance(windowMilliseconds);

        expect(tracer.linesNamed('Postgres acquired')).toHaveLength(0);
    });

    it('should carry the peak waiting count of a spike that came and went', () => {
        tracePool(pool.asPool());

        pool.acquire({ total: 10, idle: 0, waiting: 0 });
        pool.acquire({ total: 10, idle: 0, waiting: 349 });
        pool.release({ total: 10, idle: 0, waiting: 120 });
        pool.release({ total: 10, idle: 3, waiting: 0 });

        clock.advance(windowMilliseconds);

        const lines = tracer.linesNamed('Postgres pool');
        expect(lines).toHaveLength(1);
        expect(lines[0].measurements).toEqual({
            total: 10,
            idle: 3,
            waiting: 0,
            peakWaiting: 349
        });
    });

    it('should warn about a window whose peak waiting count was above zero', () => {
        tracePool(pool.asPool());

        pool.acquire({ total: 10, idle: 0, waiting: 349 });
        pool.release({ total: 10, idle: 3, waiting: 0 });

        clock.advance(windowMilliseconds);

        expect(tracer.warnings).toHaveLength(1);
        expect(tracer.warnings[0]).toContain('349');
    });

    it('should not warn about a window that never had a request waiting', () => {
        tracePool(pool.asPool());

        pool.acquire({ total: 10, idle: 2, waiting: 0 });

        clock.advance(windowMilliseconds);

        expect(tracer.linesNamed('Postgres pool')).toHaveLength(1);
        expect(tracer.warnings).toHaveLength(0);
    });

    it('should write nothing for a window with no acquires', () => {
        tracePool(pool.asPool());

        clock.advance(windowMilliseconds * 3);

        expect(tracer.metrics).toHaveLength(0);
        expect(tracer.warnings).toHaveLength(0);
    });

    it('should write nothing for a window in which only a release happened', () => {
        tracePool(pool.asPool());

        pool.release({ total: 10, idle: 10, waiting: 0 });

        clock.advance(windowMilliseconds);

        expect(tracer.metrics).toHaveLength(0);
    });

    it('should report a storm that stopped in the middle of a window', () => {
        tracePool(pool.asPool());

        for (let i = 0; i < 200; i++) {
            pool.acquire({ total: 10, idle: 0, waiting: 349 });
        }
        pool.release({ total: 10, idle: 0, waiting: 0 });

        // The storm is over, and nothing touches the pool again. Only the
        // window's own close can report it.
        clock.advance(windowMilliseconds);

        const lines = tracer.linesNamed('Postgres pool');
        expect(lines).toHaveLength(1);
        expect(lines[0].measurements.peakWaiting).toBe(349);

        clock.advance(windowMilliseconds * 2);

        expect(tracer.linesNamed('Postgres pool')).toHaveLength(1);
    });

    it('should start each window with a fresh peak', () => {
        tracePool(pool.asPool());

        pool.acquire({ total: 10, idle: 0, waiting: 349 });
        clock.advance(windowMilliseconds);

        pool.acquire({ total: 10, idle: 4, waiting: 0 });
        clock.advance(windowMilliseconds);

        const lines = tracer.linesNamed('Postgres pool');
        expect(lines).toHaveLength(2);
        expect(lines[0].measurements.peakWaiting).toBe(349);
        expect(lines[1].measurements.peakWaiting).toBe(0);
        expect(tracer.warnings).toHaveLength(1);
    });

    it('should not hold the process open with the timer it schedules', () => {
        tracePool(pool.asPool());

        expect(clock.only().hasRef()).toBe(false);
    });

    it('should stop reporting once the pool has ended', () => {
        tracePool(pool.asPool());

        pool.acquire({ total: 10, idle: 0, waiting: 0 });
        clock.advance(windowMilliseconds);
        expect(tracer.linesNamed('Postgres pool')).toHaveLength(1);

        pool.acquire({ total: 10, idle: 0, waiting: 0 });
        pool.ended = true;

        clock.advance(windowMilliseconds * 5);

        expect(tracer.linesNamed('Postgres pool')).toHaveLength(1);
        expect(clock.live()).toHaveLength(0);
    });

    it('should still report each physical connection as it is made and removed', () => {
        tracePool(pool.asPool());

        pool.connect({ total: 1, idle: 0, waiting: 0 });
        pool.remove({ total: 0, idle: 0, waiting: 0 });

        expect(tracer.linesNamed('Postgres connected')).toEqual([{
            message: 'Postgres connected',
            measurements: { total: 1, idle: 0, waiting: 0 }
        }]);
        expect(tracer.linesNamed('Postgres disconnected')).toEqual([{
            message: 'Postgres disconnected',
            measurements: { total: 0, idle: 0, waiting: 0 }
        }]);
    });

    it('should still report a pool error', () => {
        tracePool(pool.asPool());

        const error = new Error('connection terminated unexpectedly');
        pool.fail(error);

        expect(tracer.errors).toEqual([error]);
    });
});

// Stands in for a pg Client inside a real pool, so that the pool checks it
// out, releases it and removes it exactly as it does a real one. A test can
// then end its connection at the moment the pool has stopped listening.
class ClientDouble extends EventEmitter {
    public _queryable = true;
    public _ending = false;
    public endedConnection = false;

    connect(callback: (err?: Error) => void) {
        process.nextTick(() => callback());
    }

    async query(): Promise<{ rows: never[], rowCount: number }> {
        return { rows: [], rowCount: 0 };
    }

    async end(): Promise<void> {
        this.endedConnection = true;
    }

    /**
     * What `pg` does to a client whose connection ends: the client is no
     * longer queryable, and it emits `error`.
     */
    loseConnection(error: Error) {
        this._queryable = false;
        this.emit('error', error);
    }
}

// A real pg Pool over client doubles. Only the clients are fake, so the
// pool's own listener bookkeeping is the production one.
function poolOfDoubles(): { pool: Pool, clients: ClientDouble[] } {
    const clients: ClientDouble[] = [];
    class CountedClientDouble extends ClientDouble {
        constructor() {
            super();
            clients.push(this);
        }
    }
    const pool = new Pool({
        Client: CountedClientDouble,
        max: 10,
        idleTimeoutMillis: 0,
        connectionTimeoutMillis: 0
    } as any);
    return { pool, clients };
}

describe('a connection lost while its client is checked out', () => {
    let tracer: RecordingTracer;

    beforeEach(() => {
        tracer = new RecordingTracer();
        Trace.configure(tracer);
    });

    afterEach(() => {
        Trace.off();
    });

    it('should be logged rather than reach the process', async () => {
        const { pool } = poolOfDoubles();
        tracePool(pool);

        const checkedOut = await pool.connect() as unknown as ClientDouble;
        const error = new Error('Connection terminated unexpectedly');

        // With no listener of its own on the client, this emit throws, and
        // nothing between here and the event loop catches it.
        checkedOut.loseConnection(error);

        expect(tracer.errors).toContain(error);

        (checkedOut as any).release();
        await pool.end();
    });

    it('should leave the next operation a connection of its own', async () => {
        const { pool, clients } = poolOfDoubles();
        tracePool(pool);

        const lost = await pool.connect() as unknown as ClientDouble;
        lost.loseConnection(new Error('Connection terminated unexpectedly'));
        (lost as any).release();

        const replacement = await pool.connect() as unknown as ClientDouble;

        expect(replacement).not.toBe(lost);
        expect(lost.endedConnection).toBe(true);
        expect(clients).toHaveLength(2);

        (replacement as any).release();
        await pool.end();
    });

    it('should log an idle client error once the pool has handed it back', async () => {
        const { pool } = poolOfDoubles();
        tracePool(pool);

        const checkedOut = await pool.connect() as unknown as ClientDouble;
        (checkedOut as any).release();
        const error = new Error('Connection terminated unexpectedly');

        checkedOut.loseConnection(error);

        expect(tracer.errors).toContain(error);

        await pool.end();
    });
});
