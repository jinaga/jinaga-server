#!/bin/bash
set -e

# Schemas holding the same tables as `public`, each with sequences of its own:
#
#   - `alt`, so a test can show that saves to two different schemas do not wait
#     on each other (issue #252). Each schema has its own `fact_id` sequence, so
#     the save lock that orders one schema's ids has no reason to order
#     another's.
#   - `newest_first`, which only feed-newest-first.test.js writes to. That test
#     measures the plan of a caught-up feed read, and the store chooses that
#     plan from the schema's `ck_edge_successor_after_predecessor` constraint,
#     which it reads once, and from the schema's high-water mark.
#     feed-bookmark-prune.test.js drops and re-adds that constraint in `public`
#     while other suites run, and every suite saves there, so in `public` the
#     plan measured would depend on what ran beside it.
#
# Every statement that names a table is generated from the catalog, so each
# schema gets a counterpart to whatever tables `1-setup.sql` leaves in `public`,
# including ones added after this script was written. This file names none.
#
# What a copied table carries:
#
#   - Columns, defaults, `NOT NULL` and `CHECK` constraints, and indexes,
#     including the primary key and unique keys, because `LIKE ... INCLUDING
#     ALL` copies all of those.
#   - A sequence of its own behind each serial column. `LIKE` copies the
#     column's default but not the sequence that default reads, so the copy is
#     repointed at a new sequence in the copy's schema: two schemas sharing one sequence
#     would be the thing under test.
#   - Whatever privileges the application user holds on the `public` table of
#     the same name, read back out of `information_schema.role_table_grants`.
#
# What it does not carry:
#
#   - Foreign keys. `LIKE` never copies them and this script adds none, so a
#     row in a copy is not checked against another table of its schema the way the same
#     row in `public` would be. A test of a foreign key's refusal has to run
#     against `public`.

for schema in alt newest_first; do
psql -v ON_ERROR_STOP=1 -v appuser="$APP_USERNAME" -v schema="$schema" --username "$POSTGRES_USER" --dbname "$APP_DATABASE" <<-'EOSQL'
    CREATE SCHEMA :"schema";

    GRANT USAGE ON SCHEMA :"schema" TO :"appuser";

    -- One copy per table in `public`. `LIKE` copies no foreign keys, so no
    -- copy depends on another and any order serves.
    SELECT format('CREATE TABLE %I.%I (LIKE public.%I INCLUDING ALL)',
                  :'schema', tablename, tablename)
    FROM pg_tables
    WHERE schemaname = 'public'
    ORDER BY tablename
    \gexec

    -- A copied serial column still defaults to the sequence in `public`, and
    -- that default's dependency on it is what finds the column here. Each one
    -- gets a sequence of its own under the same local name. Both statements
    -- are generated from one snapshot of the dependency, so the `ALTER` still
    -- reads the sequence that the `CREATE` has not yet replaced.
    WITH serial_column AS (
        SELECT c.relname AS table_name,
               a.attname AS column_name,
               s.relname AS sequence_name
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_attribute a ON a.attrelid = c.oid
        JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
        JOIN pg_depend dep ON dep.classid = 'pg_attrdef'::regclass
                          AND dep.objid = d.oid
        JOIN pg_class s ON s.oid = dep.refobjid AND s.relkind = 'S'
        WHERE n.nspname = :'schema'
          AND c.relkind = 'r'
          AND a.attnum > 0
          AND NOT a.attisdropped
    )
    SELECT statement
    FROM (
        SELECT 1 AS step,
               format('CREATE SEQUENCE %I.%I OWNED BY %I.%I.%I',
                      :'schema', sequence_name, :'schema', table_name, column_name) AS statement
        FROM serial_column
        UNION ALL
        SELECT 2 AS step,
               format('ALTER TABLE %I.%I ALTER COLUMN %I SET DEFAULT nextval(%L)',
                      :'schema', table_name, column_name, format('%I.%I', :'schema', sequence_name))
        FROM serial_column
    ) generated
    ORDER BY step, statement
    \gexec

    -- The privileges the application user holds on each copied table, taken
    -- from the `public` table of the same name. One `GRANT` per table,
    -- carrying every privilege the catalog reports there.
    SELECT format('GRANT %s ON TABLE %I.%I TO %I',
                  string_agg(DISTINCT g.privilege_type, ',' ORDER BY g.privilege_type),
                  :'schema',
                  g.table_name,
                  g.grantee)
    FROM information_schema.role_table_grants g
    JOIN pg_tables t ON t.schemaname = :'schema' AND t.tablename = g.table_name
    WHERE g.table_schema = 'public'
      AND g.grantee = :'appuser'
    GROUP BY g.table_name, g.grantee
    \gexec

    GRANT SELECT,USAGE ON ALL SEQUENCES IN SCHEMA :"schema" TO :"appuser";
EOSQL
done
