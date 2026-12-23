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
 * A table the server writes, by the columns it names, the unique indexes its
 * statements rely on, and the privileges it uses.
 */
type RequiredTable = {
    name: string,
    columns: string[],
    indexes: string[],
    privileges: string[]
};

const saveFunctions: RequiredFunction[] = [
    {
        signature: "public.jinaga_insert_under_save_lock(integer, text, text, text[])",
        result: "TABLE(fact_id integer, fact_type_id integer, hash character varying)"
    }
];

const feedLogFunctions: RequiredFunction[] = [
    { signature: "public.jinaga_feed_log_append(text, integer[], jsonb)", result: "bigint" },
    { signature: "public.jinaga_feed_log_remove(text, integer[], jsonb)", result: "bigint" },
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
        indexes: ["ux_feed_log_instance_key"],
        privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"]
    },
    {
        name: "feed_log_tuple",
        columns: ["instance_id", "generation", "position", "hashes", "fact_bookmark", "removed"],
        indexes: ["ux_feed_log_tuple", "ux_feed_log_tuple_position"],
        privileges: ["SELECT", "INSERT", "UPDATE", "DELETE"]
    }
];

const fix = "Run setup.sql (or upgrade.sh) against this database as its owner, then grant.sql for the server's role.";

/**
 * What the database lacks that this server's statements need, as one message
 * per missing thing, or none.
 *
 * It reads the catalog only, as the server's own role: it creates and grants
 * nothing, because that role holds neither right (`grant.sql` gives it only
 * what it uses). The feed log's functions and tables are checked only for a store
 * that keeps feed logs, since no other store touches them.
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
    return errors;
}

async function tableErrors(connection: PoolClient, schema: string, table: RequiredTable): Promise<string[]> {
    const qualified = `${schema}.${table.name}`;
    const { rows: [{ present }] } = await connection.query(
        `SELECT to_regclass($1) IS NOT NULL AS present`, [qualified]);
    if (!present) {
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
            `SELECT to_regclass($1) IS NOT NULL AS found`, [`${schema}.${index}`]);
        if (!found) {
            errors.push(`The feed log table ${qualified} has no index ${index}.`);
        }
    }
    const { rows: [{ denied }] } = await connection.query(
        `SELECT array(SELECT p FROM unnest($2::text[]) AS p WHERE NOT has_table_privilege($1::regclass, p)) AS denied`,
        [qualified, table.privileges]);
    if (denied.length > 0) {
        errors.push(`The role ${await currentUser(connection)} lacks ${denied.join(", ")} on the feed log table ${qualified}.`);
    }
    return errors;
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
