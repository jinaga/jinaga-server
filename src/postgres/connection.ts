import { Trace } from 'jinaga';
import { Pool, PoolClient } from 'pg';
import { delay } from "../util/promise";

export type Row = { [key: string]: any };

export class ConnectionFactory {
    constructor (private postgresPool: Pool) {
    }

    withTransaction<T>(callback: (connection: PoolClient) => Promise<T>) {
        return this.withTransactionInternal(callback);
    }

    private async withTransactionInternal<T>(callback: (connection: PoolClient) => Promise<T>) {
        return this.with(async connection => {
            try {
                await connection.query('BEGIN');
                const result = await callback(connection);
                await connection.query('COMMIT');
                return result;
            }
            catch (e) {
                await connection.query('ROLLBACK');
                throw e;
            }
        });
    }

    /**
     * Run a transaction, then, once it has committed, run `then` on the same
     * connection before releasing it, so that the work after the commit
     * checks out no second connection. A transient error retries the
     * transaction until it commits; `then` runs once per commit, and an error
     * it throws is the caller's.
     */
    async withTransactionThen<T, U>(
        callback: (connection: PoolClient) => Promise<T>,
        then: (connection: PoolClient, result: T) => Promise<U>
    ): Promise<U> {
        let committed: { result: T } | null = null;
        return this.with(async connection => {
            if (committed === null) {
                try {
                    await connection.query('BEGIN');
                    const result = await callback(connection);
                    await connection.query('COMMIT');
                    committed = { result };
                }
                catch (e) {
                    await connection.query('ROLLBACK');
                    throw e;
                }
            }
            return await then(connection, committed.result);
        });
    }

    async with<T>(callback: (connection: PoolClient) => Promise<T>) : Promise<T> {
        let attempt = 0;
        const maxAttempts = 4;
        const baseDelay = 10;
        while (attempt < maxAttempts) {
            try {
                const client = await this.createClient();
                try {
                    return await callback(client);
                }
                finally {
                    client.release();
                }
            }
            catch (e) {
                if (!isTransientError(e)) {
                    Trace.error(e);
                    throw e;
                }
                Trace.warn("Postgres transient error: " + describeError(e));
                attempt++;
                if (attempt === maxAttempts) {
                    Trace.error("Postgres error after max attempts: " + describeError(e));
                    throw e;
                }
            }
            const delayTime = baseDelay * Math.pow(2, attempt-1);
            Trace.warn("Attempt number " + attempt + ". Postgres retrying in " + delayTime + "ms");
            await delay(delayTime);
        }
        throw new Error("Number of attempts exceeded");
    }

    private createClient() {
        return this.postgresPool.connect();
    }
}

function isTransientError(e: any) {
    if (e.code === 'ECONNREFUSED' || e.code === '23505') { // 23505 is the code for unique_violation
        return true;
    }
    return false;
}

function describeError(e: any) {
    const error = {
        code: e.code,
        message: e.message,
    };
    return JSON.stringify(error);
}
