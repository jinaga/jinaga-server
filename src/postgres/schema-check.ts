import { PoolClient } from "pg";

/**
 * A function the server calls, by the signature `setup.sql` creates it with.
 * `result` is `pg_get_function_result`'s spelling of what it returns, which
 * the call's column list depends on.
 */
type RequiredFunction = {
    signature: string,
    result: string
};

/**
 * A unique index a statement relies on (an `ON CONFLICT` target, or a key
 * that turns a duplicate into an error), by the name `setup.sql` gives it and
 * the columns it covers. It is found by its columns, so a copy of the table
 * whose indexes PostgreSQL named for itself (`CREATE TABLE … LIKE`) passes.
 *
 * Every one must be valid: an index a failed `CREATE INDEX CONCURRENTLY`
 * left behind neither enforces the key nor arbitrates a conflict. An
 * `arbiter` is the target of an `ON CONFLICT (columns)` that names no
 * predicate, which PostgreSQL infers only from an index that is not partial
 * and not deferrable. The others may be partial (`setup.sql` makes the
 * tuple's position index partial on purpose).
 */
type RequiredIndex = {
    name: string,
    columns: string[],
    arbiter: boolean
};

/**
 * A table the server writes, by the columns it names, the unique indexes its
 * statements rely on, and the privileges it uses.
 */
type RequiredTable = {
    name: string,
    columns: string[],
    indexes: RequiredIndex[],
    privileges: string[]
};

const saveFunctions: RequiredFunction[] = [
    {
        signature: "public.jinaga_insert_under_save_lock(integer, text, text, text[], bigint, uuid)",
        result: "TABLE(fact_id integer, fact_type_id integer, hash character varying)"
    }
];

const feedLogFunctions: RequiredFunction[] = [
    {
        signature: "public.jinaga_revoke_save(integer, text, uuid, text[], text[])",
        result: "TABLE(fact_id integer, name character varying, hash character varying)"
    },
    { signature: "public.jinaga_feed_log_append(text, integer[], integer[], jsonb)", result: "bigint" },
    { signature: "public.jinaga_feed_log_remove(text, integer[], integer[], jsonb)", result: "bigint" },
    {
        signature: "public.jinaga_feed_log_evict(text, integer[], text[], integer[])",
        result: "TABLE(instance_id integer, specification text)"
    }
];

const feedLogTables: RequiredTable[] = [
    {
        name: "feed_log_instance",
        columns: ["instance_id", "instance_key", "shape_key", "specification", "givens", "labels",
            "fact_types", "generation", "state", "watermark"],
        indexes: [{ name: "ux_feed_log_instance_key", columns: ["instance_key"], arbiter: true }],
        privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"]
    },
    {
        name: "feed_log_tuple",
        columns: ["instance_id", "generation", "position", "hashes", "fact_bookmark", "removed"],
        indexes: [
            { name: "ux_feed_log_tuple", columns: ["instance_id", "hashes"], arbiter: true },
            { name: "ux_feed_log_tuple_position", columns: ["instance_id", "position"], arbiter: false }
        ],
        privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"]
    },
    {
        name: "feed_log_mark",
        columns: ["id", "high", "epoch"],
        indexes: [{ name: "feed_log_mark_pkey", columns: ["id"], arbiter: true }],
        privileges: ["SELECT", "INSERT", "UPDATE"]
    },
    {
        name: "feed_log_revoked",
        columns: ["token"],
        // Its insert is ON CONFLICT DO NOTHING, with no target.
        indexes: [{ name: "feed_log_revoked_pkey", columns: ["token"], arbiter: false }],
        privileges: ["SELECT", "INSERT", "DELETE"]
    }
];

/**
 * What a store that keeps no feed log needs of the mark, when the database
 * has the table: a purge clears it (`clearFeedLogMark`), so that the logs an
 * earlier store left are evicted when a store that keeps them next starts.
 * A database without the table holds no logs, and needs nothing.
 */
const purgeMark: RequiredTable = {
    name: "feed_log_mark",
    columns: ["id", "high", "epoch"],
    indexes: [],
    privileges: ["UPDATE"]
};

const fix = "Run setup.sql (or upgrade.sh) against this database as its owner, then grant.sql for the server's role.";

/**
 * What the database lacks that this server's statements need, as one message
 * per missing thing, or none.
 *
 * It reads the catalog only, as the server's own role: it creates and grants
 * nothing, because that role holds neither right (`grant.sql` gives it only
 * what it uses). The feed log's functions and tables are checked only for a store
 * that keeps feed logs. Another store touches only the mark, which its purges
 * clear, and only when the table exists (`purgeMark`).
 */
export async function schemaErrors(connection: PoolClient, schema: string, feedLog: boolean): Promise<string[]> {
    const errors: string[] = [];
    for (const required of feedLog ? [...saveFunctions, ...feedLogFunctions] : saveFunctions) {
        const { rows: [found] } = await connection.query(
            `SELECT p.oid IS NOT NULL AS present,` +
            ` p.oid IS NOT NULL AND pg_get_function_result(p.oid) = $2 AS returns,` +
            ` p.oid IS NOT NULL AND has_function_privilege(p.oid, 'EXECUTE') AS executable` +
            ` FROM (SELECT to_regprocedure($1)::oid AS oid) p`,
            [required.signature, required.result]);
        if (!found.present) {
            errors.push(`The function ${required.signature} does not exist in this database.`);
        }
        else if (!found.returns) {
            errors.push(`The function ${required.signature} does not return ${required.result}: it is from another version of setup.sql.`);
        }
        else if (!found.executable) {
            errors.push(`The function ${required.signature} exists, but the role ${await currentUser(connection)} may not EXECUTE it.`);
        }
    }
    if (feedLog) {
        for (const table of feedLogTables) {
            errors.push(...await tableErrors(connection, schema, table));
        }
    }
    else if (await tableExists(connection, `${schema}.${purgeMark.name}`)) {
        errors.push(...await tableErrors(connection, schema, purgeMark));
    }
    return errors;
}

async function tableErrors(connection: PoolClient, schema: string, table: RequiredTable): Promise<string[]> {
    const qualified = `${schema}.${table.name}`;
    if (!await tableExists(connection, qualified)) {
        return [`The feed log table ${qualified} does not exist in this database.`];
    }
    const errors: string[] = [];
    // The columns of the table that are not dropped, with whether an insert
    // that does not name one fails: NOT NULL with no default.
    const { rows: columns } = await connection.query(
        `SELECT attname AS name, attnotnull AND NOT atthasdef AND attidentity = '' AS required` +
        ` FROM pg_attribute WHERE attrelid = $1::regclass AND attnum > 0 AND NOT attisdropped`,
        [qualified]);
    const names = new Set(columns.map(c => c.name as string));
    const missing = table.columns.filter(c => !names.has(c));
    if (missing.length > 0) {
        errors.push(`The feed log table ${qualified} has no column ${missing.join(", ")}.`);
    }
    // A column this server does not name, which an insert cannot leave out,
    // is one an earlier shape of the log had (such as next_position).
    const extra = columns
        .filter(c => c.required && !table.columns.includes(c.name))
        .map(c => c.name as string);
    if (extra.length > 0) {
        errors.push(`The feed log table ${qualified} has the column ${extra.join(", ")}, which this server does not write: ` +
            `the table is from an earlier version of setup.sql. Its rows can be rebuilt from the facts, so drop the feed log tables before running setup.sql.`);
    }
    for (const index of table.indexes) {
        const { rows: [{ found }] } = await connection.query(
            `SELECT EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = $1::regclass AND i.indisunique AND i.indisvalid` +
            ` AND (NOT $3 OR (i.indpred IS NULL AND i.indimmediate))` +
            ` AND array(SELECT a.attname::text FROM unnest(i.indkey) WITH ORDINALITY AS k (attnum, ord)` +
            `   JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum ORDER BY k.ord) = $2::text[]) AS found`,
            [qualified, index.columns, index.arbiter]);
        if (!found) {
            errors.push(`The feed log table ${qualified} has no index ${index.name}.`);
        }
    }
    const { rows: [{ denied }] } = await connection.query(
        `SELECT array(SELECT p FROM unnest($2::text[]) AS p WHERE NOT has_table_privilege($1::regclass, p)) AS denied`,
        [qualified, table.privileges]);
    if (denied.length > 0) {
        errors.push(`The role ${await currentUser(connection)} lacks ${denied.join(", ")} on the feed log table ${qualified}.`);
    }
    // An insert that leaves a serial column to its default calls nextval on
    // the sequence the default reads, which needs USAGE on that sequence as
    // well as INSERT on the table. Found through the default's dependency,
    // so a copy whose default reads a sequence of its own is checked against
    // that one. (An identity column's sequence needs no privilege.)
    const { rows: sequences } = await connection.query(
        `SELECT DISTINCT n.nspname || '.' || c.relname AS name, has_sequence_privilege(d.refobjid, 'USAGE') AS usable` +
        ` FROM pg_attrdef ad` +
        ` JOIN pg_depend d ON d.classid = 'pg_attrdef'::regclass AND d.objid = ad.oid AND d.refclassid = 'pg_class'::regclass` +
        ` JOIN pg_class c ON c.oid = d.refobjid AND c.relkind = 'S'` +
        ` JOIN pg_namespace n ON n.oid = c.relnamespace` +
        ` WHERE ad.adrelid = $1::regclass`,
        [qualified]);
    for (const sequence of sequences.filter(s => !s.usable)) {
        errors.push(`The role ${await currentUser(connection)} lacks USAGE on the sequence ${sequence.name}, ` +
            `which the feed log table ${qualified} takes its ids from.`);
    }
    return errors;
}

async function tableExists(connection: PoolClient, qualified: string): Promise<boolean> {
    const { rows: [{ present }] } = await connection.query(
        `SELECT to_regclass($1) IS NOT NULL AS present`, [qualified]);
    return present;
}

async function currentUser(connection: PoolClient): Promise<string> {
    const { rows: [{ name }] } = await connection.query(`SELECT current_user AS name`);
    return name;
}

/**
 * Throw one error naming everything the database lacks, and how to supply it.
 */
export async function checkSchema(connection: PoolClient, schema: string, feedLog: boolean): Promise<void> {
    const errors = await schemaErrors(connection, schema, feedLog);
    if (errors.length > 0) {
        throw new Error(`This database is not set up for this version of jinaga-server. ${errors.join(" ")} ${fix}`);
    }
}
