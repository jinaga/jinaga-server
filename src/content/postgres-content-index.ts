import { FactReference } from "jinaga";
import { Pool } from "pg";

import { ConnectionFactory } from "../postgres/connection";
import { ContentIndex } from "./content-index";

/**
 * A `ContentIndex` stored in the `content` table of the configured schema.
 *
 * The table holds `fact_id` and `date_stored` and nothing else. A content key
 * reaches its row through `fact` and `fact_type`, so the key is the fact
 * itself rather than any hash the fact's fields carry. With no content hash
 * column, no row can name a hash that differs from its fact's.
 */
export class PostgresContentIndex implements ContentIndex {
    private readonly connectionFactory: ConnectionFactory;

    constructor(pool: Pool, private readonly schema: string) {
        this.connectionFactory = new ConnectionFactory(pool);
    }

    async has(fact: FactReference): Promise<boolean> {
        const { rows } = await this.connectionFactory.with(connection =>
            connection.query(
                `SELECT 1 ` +
                `FROM ${this.schema}.content c ` +
                `JOIN ${this.schema}.fact f ON f.fact_id = c.fact_id ` +
                `JOIN ${this.schema}.fact_type t ON t.fact_type_id = f.fact_type_id ` +
                `WHERE t.name = $1 AND f.hash = $2`,
                [fact.type, fact.hash]));
        return rows.length > 0;
    }

    async insert(fact: FactReference): Promise<"inserted" | "existing"> {
        // The fact id is a scalar subquery rather than a joined SELECT, so a
        // key that names no stored fact yields NULL and the database refuses
        // the row. An `INSERT ... SELECT` would insert nothing instead, and a
        // row count of zero would be indistinguishable from the key already
        // being recorded.
        const result = await this.connectionFactory.with(connection =>
            connection.query(
                `INSERT INTO ${this.schema}.content (fact_id) ` +
                `VALUES ((` +
                    `SELECT f.fact_id ` +
                    `FROM ${this.schema}.fact f ` +
                    `JOIN ${this.schema}.fact_type t ON t.fact_type_id = f.fact_type_id ` +
                    `WHERE t.name = $1 AND f.hash = $2` +
                `)) ` +
                `ON CONFLICT DO NOTHING`,
                [fact.type, fact.hash]));
        return result.rowCount === 1 ? "inserted" : "existing";
    }
}
