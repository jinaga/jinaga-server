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

const saveFunctions: RequiredFunction[] = [
    {
        signature: "public.jinaga_insert_under_save_lock(integer, text, text, text[])",
        result: "TABLE(fact_id integer, fact_type_id integer, hash character varying)"
    }
];

const fix = "Run setup.sql (or upgrade.sh) against this database as its owner, then grant.sql for the server's role.";

/**
 * What the database lacks that this server's statements need, as one message
 * per missing thing, or none.
 *
 * It reads the catalog only, as the server's own role: it creates and grants
 * nothing, because that role holds neither right (`grant.sql` gives it only
 * what it uses).
 */
export async function schemaErrors(connection: PoolClient): Promise<string[]> {
    const errors: string[] = [];
    for (const required of saveFunctions) {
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
    return errors;
}

async function currentUser(connection: PoolClient): Promise<string> {
    const { rows: [{ name }] } = await connection.query(`SELECT current_user AS name`);
    return name;
}

/**
 * Throw one error naming everything the database lacks, and how to supply it.
 */
export async function checkSchema(connection: PoolClient): Promise<void> {
    const errors = await schemaErrors(connection);
    if (errors.length > 0) {
        throw new Error(`This database is not set up for this version of jinaga-server. ${errors.join(" ")} ${fix}`);
    }
}
