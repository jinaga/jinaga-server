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
        return this.with(connection => inTransaction(connection, 'BEGIN', () => callback(connection)));
    }

    /**
     * Run `callback` inside a transaction that is always rolled back, so the
     * rows it writes are visible to it and to nothing else.
     *
     * A `ROLLBACK` that fails after `callback` failed is reported by
     * `rollbackAfterFailure` rather than thrown. One that fails after
     * `callback` succeeded is the only thing that went wrong, so the caller
     * hears it.
     */
    withRolledBackTransaction<T>(callback: (connection: PoolClient) => Promise<T>): Promise<T> {
        return this.with(async connection => {
            await connection.query('BEGIN');
            let result: T;
            try {
                result = await callback(connection);
            }
            catch (e) {
                await rollbackAfterFailure(connection);
                throw e;
            }
            await connection.query('ROLLBACK');
            return result;
        });
    }

    /**
     * Run `callback` outside a transaction block, so that each statement it
     * sends commits on its own, then run `then` on the same connection before
     * releasing it, so that the work after it checks out no second
     * connection. A transient error retries `callback` until it succeeds;
     * `then` runs once, after the success, and an error it throws is the
     * caller's.
     */
    async withThen<T, U>(
        callback: (connection: PoolClient) => Promise<T>,
        then: (connection: PoolClient, result: T) => Promise<U>
    ): Promise<U> {
        let succeeded: { result: T } | null = null;
        return this.with(async connection => {
            if (succeeded === null) {
                succeeded = { result: await callback(connection) };
            }
            return await then(connection, succeeded.result);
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

/**
 * The `BEGIN` of a transaction whose statements all read one snapshot, taken
 * by the first of them.
 */
export const beginSnapshot = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';

/**
 * Run `operation` in a transaction on a connection the caller already holds.
 *
 * `COMMIT` is sent only after `operation` succeeds. When it fails, the
 * transaction ends through `rollbackAfterFailure`, so the caller hears the
 * error that ended the operation.
 */
export async function inTransaction<T>(
    connection: PoolClient,
    begin: string,
    operation: () => Promise<T>
): Promise<T> {
    try {
        await connection.query(begin);
        const result = await operation();
        await connection.query('COMMIT');
        return result;
    }
    catch (e) {
        await rollbackAfterFailure(connection);
        throw e;
    }
}

/**
 * End a transaction whose operation has already failed.
 *
 * Whatever ended the operation has usually ended the connection as well, and
 * then `ROLLBACK` fails too, reporting only that the client is no longer
 * queryable. Throwing that would replace the error that ended the operation,
 * which is the one the caller needs in order to say what went wrong, so it is
 * logged instead. The failed statement left no transaction behind to leak: a
 * connection that cannot run `ROLLBACK` is one the pool discards on release.
 *
 * This is the only place that decides what a failed `ROLLBACK` means, so a
 * rollback after an operation that *succeeded* does not come through here.
 * There the rollback's own error is the only error there is.
 */
export async function rollbackAfterFailure(connection: PoolClient): Promise<void> {
    try {
        await connection.query('ROLLBACK');
    }
    catch (rollbackError) {
        Trace.error(rollbackError);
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
