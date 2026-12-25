import { NoOpTracer, SpecificationParser, Trace, Tracer } from "jinaga";
import { Pool, PoolClient } from "pg";

import { ConnectionFactory } from "../../src/postgres/connection";
import { PostgresStore } from "../../src/postgres/postgres-store";

// The error `pg` reports when the connection under a running statement ends,
// and the one it reports for every statement sent afterwards, including the
// `ROLLBACK` that ends the transaction.
const connectionLost = 'Connection terminated unexpectedly';
const notQueryable = 'Client has encountered a connection error and is not queryable';

class CapturingTracer extends NoOpTracer implements Tracer {
    public readonly errors: any[] = [];

    error(error: any): void {
        this.errors.push(error);
    }
}

/**
 * Stands in for a `pg` client on a connection that ends while a statement is
 * running. `BEGIN` succeeded before the connection was lost; the statement
 * that was running fails with the error that ended it; and the `COMMIT` or
 * `ROLLBACK` after it fails because the client is no longer queryable.
 */
class LostClientDouble {
    public readonly statements: string[] = [];
    public released = false;

    async query(text: string): Promise<{ rows: never[], rowCount: number }> {
        this.statements.push(text);
        if (text.startsWith('BEGIN')) {
            return { rows: [], rowCount: 0 };
        }
        if (text === 'ROLLBACK' || text === 'COMMIT') {
            throw new Error(notQueryable);
        }
        throw new Error(connectionLost);
    }

    release() {
        this.released = true;
    }
}

/**
 * Stands in for a client whose statements all succeed and whose `ROLLBACK`
 * alone fails. Nothing else went wrong, so the rollback's own error is the
 * only one there is.
 */
class RollbackOnlyFailsClientDouble {
    public readonly statements: string[] = [];
    public released = false;

    async query(text: string): Promise<{ rows: never[], rowCount: number }> {
        this.statements.push(text);
        if (text === 'ROLLBACK') {
            throw new Error(notQueryable);
        }
        return { rows: [], rowCount: 0 };
    }

    release() {
        this.released = true;
    }
}

function poolOf(client: { query: Function, release: Function }): Pool {
    return {
        connect: () => Promise.resolve(client as unknown as PoolClient)
    } as unknown as Pool;
}

function parseSpecification(input: string) {
    const parser = new SpecificationParser(input);
    parser.skipWhitespace();
    return parser.parseSpecification();
}

// A specification the store can plan without a database. The store resolves
// its fact types first, which is the statement the lost connection fails.
const postsOfSite = parseSpecification(`
    (site: Blog.Site) {
        post: Blog.Post [
            post->site: Blog.Site = site
        ]
    }`);

const siteReference = { type: 'Blog.Site', hash: 'SITE HASH' };

describe('a rollback that fails after the operation failed', () => {
    let tracer: CapturingTracer;

    beforeEach(() => {
        tracer = new CapturingTracer();
        Trace.configure(tracer);
    });

    afterEach(() => {
        Trace.off();
    });

    it('should leave a transaction rejecting with the error that ended it', async () => {
        const client = new LostClientDouble();
        const factory = new ConnectionFactory(poolOf(client));

        await expect(factory.withTransaction(async connection => {
            await connection.query('DELETE FROM public.fact WHERE fact_id = 1');
        })).rejects.toThrow(connectionLost);

        expect(client.statements).toEqual([
            'BEGIN',
            'DELETE FROM public.fact WHERE fact_id = 1',
            'ROLLBACK'
        ]);
        expect(client.released).toBe(true);
    });

    it('should log the rollback that failed after a transaction', async () => {
        const client = new LostClientDouble();
        const factory = new ConnectionFactory(poolOf(client));

        await expect(factory.withTransaction(async connection => {
            await connection.query('DELETE FROM public.fact WHERE fact_id = 1');
        })).rejects.toThrow(connectionLost);

        expect(tracer.errors.map(e => e.message)).toContain(notQueryable);
    });

    it('should leave read rejecting with the error that ended it', async () => {
        const client = new LostClientDouble();
        const store = new PostgresStore(poolOf(client), 'public');

        await expect(store.read([siteReference], postsOfSite))
            .rejects.toThrow(connectionLost);

        expect(client.statements[client.statements.length - 1]).toBe('ROLLBACK');
        expect(client.released).toBe(true);
        expect(tracer.errors.map(e => e.message)).toContain(notQueryable);
    });

    it('should leave readAsIfSaved rejecting with the error that ended it', async () => {
        const client = new LostClientDouble();
        const store = new PostgresStore(poolOf(client), 'public');

        await expect(store.readAsIfSaved(
            [{
                fact: { type: 'Blog.Post', hash: 'POST HASH', predecessors: {}, fields: {} },
                signatures: []
            }],
            [siteReference],
            postsOfSite
        )).rejects.toThrow(connectionLost);

        expect(client.statements[0]).toBe('BEGIN');
        expect(client.statements[client.statements.length - 1]).toBe('ROLLBACK');
        expect(client.released).toBe(true);
    });

    it('should log the rollback that failed after readAsIfSaved', async () => {
        const client = new LostClientDouble();
        const store = new PostgresStore(poolOf(client), 'public');

        await expect(store.readAsIfSaved(
            [{
                fact: { type: 'Blog.Post', hash: 'POST HASH', predecessors: {}, fields: {} },
                signatures: []
            }],
            [siteReference],
            postsOfSite
        )).rejects.toThrow(connectionLost);

        expect(tracer.errors.map(e => e.message)).toContain(notQueryable);
    });
});

describe('a rollback that fails after the operation succeeded', () => {
    beforeEach(() => {
        Trace.configure(new CapturingTracer());
    });

    afterEach(() => {
        Trace.off();
    });

    it('should leave readAsIfSaved rejecting with the rollback error', async () => {
        const client = new RollbackOnlyFailsClientDouble();
        const store = new PostgresStore(poolOf(client), 'public');

        await expect(store.readAsIfSaved([], [siteReference], postsOfSite))
            .rejects.toThrow(notQueryable);

        expect(client.statements).toContain('ROLLBACK');
    });
});
