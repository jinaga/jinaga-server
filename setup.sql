--
-- Create tables for a Jinaga database
--
-- Before executing, be sure you have created the database and the dev role.
--
-- CREATE DATABASE myapplication;
-- \connect myapplication
--
-- CREATE USER dev WITH
--   LOGIN
--   ENCRYPTED PASSWORD 'devpassword'
--   NOSUPERUSER
--   INHERIT
--   NOCREATEDB
--   NOCREATEROLE
--   NOREPLICATION
--   VALID UNTIL 'infinity';
--

-- \set appdatabase `echo "$APP_DATABASE"`

-- \connect :appdatabase

DO
$do$
BEGIN

CREATE EXTENSION IF NOT EXISTS intarray;

IF ((SELECT to_regclass('public.ancestor') IS NULL) AND
	(SELECT to_regclass('public.fact') IS NOT NULL)) THEN
	
	-- Move the legacy tables to the legacy schema

	CREATE SCHEMA legacy;

	ALTER TABLE public.edge
		SET SCHEMA legacy;

	ALTER TABLE public.fact
		SET SCHEMA legacy;

	ALTER TABLE public.signature
		SET SCHEMA legacy;

	ALTER TABLE public."user"
		SET SCHEMA legacy;

END IF;

--
-- Fact Type
--

IF (SELECT to_regclass('public.fact_type')) IS NULL THEN

    CREATE TABLE fact_type (
        fact_type_id serial PRIMARY KEY,
        name character varying(200) NOT NULL
    );


    ALTER TABLE public.fact_type OWNER TO postgres;

    CREATE UNIQUE INDEX ux_fact_type ON fact_type (name);

END IF;

--
-- Role
--

IF (SELECT to_regclass('public.role')) IS NULL THEN

    CREATE TABLE role (
        role_id serial PRIMARY KEY,
        defining_fact_type_id integer NOT NULL,
        CONSTRAINT fk_defining_fact_type_id
            FOREIGN KEY (defining_fact_type_id)
            REFERENCES fact_type (fact_type_id),
        name character varying(200) NOT NULL
    );


    ALTER TABLE public.role OWNER TO postgres;

    CREATE UNIQUE INDEX ux_role ON public.role USING btree (defining_fact_type_id, name);

END IF;

--
-- Fact
--

IF (SELECT to_regclass('public.fact') IS NULL) THEN

    CREATE TABLE public.fact (
        fact_id SERIAL PRIMARY KEY,
        fact_type_id integer NOT NULL,
        CONSTRAINT fk_fact_type_id
            FOREIGN KEY (fact_type_id)
            REFERENCES fact_type (fact_type_id),
        hash character varying(100),
        data jsonb,
        date_learned timestamp NOT NULL
            DEFAULT (now() at time zone 'utc')
    );


    ALTER TABLE public.fact OWNER TO postgres;

    CREATE UNIQUE INDEX ux_fact ON public.fact USING btree (hash, fact_type_id);

END IF;

--
-- Edge
--

IF (SELECT to_regclass('public.edge') IS NULL) THEN

    CREATE TABLE public.edge (
        role_id integer NOT NULL,
        CONSTRAINT fk_role_id
            FOREIGN KEY (role_id)
            REFERENCES role (role_id),
        successor_fact_id integer NOT NULL,
        CONSTRAINT fk_successor_fact_id
            FOREIGN KEY (successor_fact_id)
            REFERENCES fact (fact_id)
            ON DELETE CASCADE,
        predecessor_fact_id integer NOT NULL,
        CONSTRAINT fk_predecessor_fact_id
            FOREIGN KEY (predecessor_fact_id)
            REFERENCES fact (fact_id)
            ON DELETE CASCADE
    );


    ALTER TABLE public.edge OWNER TO postgres;

    -- Most unique first, for fastest uniqueness check on insert.
    CREATE UNIQUE INDEX ux_edge ON public.edge USING btree (successor_fact_id, predecessor_fact_id, role_id);
    -- Covering index based on successor, favoring most likely members of WHERE clause.
    CREATE INDEX ix_successor ON public.edge USING btree (successor_fact_id, role_id, predecessor_fact_id);
    -- Covering index based on predecessor, favoring most likely members of WHERE clause.
    CREATE INDEX ix_predecessor ON public.edge USING btree (predecessor_fact_id, role_id, successor_fact_id);

END IF;

--
-- Ancestor
--

IF (SELECT to_regclass('public.ancestor') IS NULL) THEN

    CREATE TABLE public.ancestor (
        fact_id integer NOT NULL,
        CONSTRAINT fk_fact_id
            FOREIGN KEY (fact_id)
            REFERENCES fact (fact_id)
            ON DELETE CASCADE,
        ancestor_fact_id integer NOT NULL,
        CONSTRAINT fk_ancestor_fact_id
            FOREIGN KEY (ancestor_fact_id)
            REFERENCES fact (fact_id)
            ON DELETE CASCADE
    );


    ALTER TABLE public.ancestor OWNER TO postgres;

    CREATE UNIQUE INDEX ux_ancestor ON public.ancestor USING btree (fact_id, ancestor_fact_id);

END IF;

--
-- Public Key
--

IF (SELECT to_regclass('public.public_key') IS NULL) THEN

    CREATE TABLE public.public_key (
        public_key_id serial PRIMARY KEY,
        public_key character varying(500) NOT NULL
    );


    ALTER TABLE public.public_key OWNER TO postgres;

    CREATE UNIQUE INDEX ux_public_key ON public.public_key (public_key);

END IF;

--
-- Signature
--

IF (SELECT to_regclass('public.signature') IS NULL) THEN

    CREATE TABLE public."signature" (
        fact_id integer NOT NULL,
        CONSTRAINT fk_fact_id
            FOREIGN KEY (fact_id)
            REFERENCES fact (fact_id)
            ON DELETE CASCADE,
        public_key_id integer NOT NULL,
        CONSTRAINT fk_public_key_id
            FOREIGN KEY (public_key_id)
            REFERENCES public_key (public_key_id),
        signature character varying(400),
        date_learned timestamp NOT NULL
            DEFAULT (now() at time zone 'utc')
    );


    ALTER TABLE public."signature" OWNER TO postgres;

    CREATE UNIQUE INDEX ux_signature ON public."signature" USING btree (fact_id, public_key_id);

END IF;

--
-- User
--

IF (SELECT to_regclass('public.user') IS NULL) THEN

    CREATE TABLE public."user" (
        provider character varying(100),
        user_identifier character varying(50),
        private_key character varying(1800),
        public_key character varying(500)
    );


    ALTER TABLE public."user" OWNER TO postgres;

    CREATE UNIQUE INDEX ux_user ON public."user" USING btree (user_identifier, provider);
    CREATE UNIQUE INDEX ux_user_public_key ON public."user" (public_key);

END IF;

--
-- Bookmark
--

IF (SELECT to_regclass('public.bookmark') IS NULL) THEN

    CREATE TABLE public.bookmark (
        feed character varying(100) PRIMARY KEY,
        bookmark text NOT NULL
    );

    ALTER TABLE public.bookmark OWNER TO postgres;

END IF;

--
-- Content
--
-- One row per content key whose upload was verified. A content key is a
-- content-bearing fact, so the row is identified by the fact and nothing else.
--
-- The only independent fact about a key is that its own upload was verified,
-- and that is what a row records. Everything else about the object is
-- determined elsewhere: the content hash by the content fact's own hash field,
-- the object's location by that hash, the size by the object, and the media
-- type by the fact's declared metadata. None of them is stored here, so with
-- no content hash column no row can name a hash that differs from its fact's,
-- and an object is reachable only through the key whose upload was verified.
--
-- date_stored serves the content metrics and determines no other column.
--

IF (SELECT to_regclass('public.content') IS NULL) THEN

    CREATE TABLE public.content (
        fact_id integer PRIMARY KEY,
        CONSTRAINT fk_fact_id
            FOREIGN KEY (fact_id)
            REFERENCES fact (fact_id)
            ON DELETE CASCADE,
        date_stored timestamp NOT NULL
            DEFAULT (now() at time zone 'utc')
    );


    ALTER TABLE public.content OWNER TO postgres;

END IF;

--
-- If the foreign key on the content table is not set to cascade delete, then
-- set it.
--
-- Purge deletes rows from fact alone and leaves every table that references
-- fact to cascade. A database whose content table was created before the
-- cascade above holds fk_fact_id with no delete action, so a purge that
-- reaches a fact with a content row raises a foreign key violation and no
-- target of that root type is purged. The guard has to read this constraint
-- rather than the edge block's: a database created today already has edge
-- cascading, so that block is skipped and would never reach content.
--

IF (SELECT confdeltype
    FROM pg_constraint
    WHERE conname = 'fk_fact_id'
    AND conrelid = 'public.content'::regclass) != 'c' THEN

    ALTER TABLE public.content
        DROP CONSTRAINT fk_fact_id;
    ALTER TABLE public.content
        ADD CONSTRAINT fk_fact_id
        FOREIGN KEY (fact_id)
        REFERENCES public.fact (fact_id)
        ON DELETE CASCADE;

END IF;

--
-- Feed log (JinagaServerConfig.feedLog, off by default).
--
-- A log per feed instance (jinaga/jinaga-spec#158). The instance row holds
-- the published watermark W; a tuple row is one tuple of the feed at its
-- position, and the positions of a log are 1 to W. An append locks the
-- instance row, inserts at W + 1, W + 2, ... and moves W, in one
-- transaction. Readers see only positions at or below W. Every row can be
-- rebuilt from the facts, so deleting the tables' rows loses nothing: the
-- server falls back to the feed query and rebuilds logs on demand.
--
-- A tuple whose negative condition later becomes true is marked removed and
-- keeps its position, which readers pass over. A tuple row with no position
-- is a tombstone written before its append arrived; the unique key on the
-- tuple's facts is what makes the later append land on it rather than beside
-- it, and the append gives it a position and leaves it removed.
--

IF (SELECT to_regclass('public.feed_log_instance') IS NULL) THEN

    CREATE TABLE public.feed_log_instance (
        instance_id serial PRIMARY KEY,
        instance_key text NOT NULL,
        shape_key text NOT NULL,
        specification text NOT NULL,
        givens jsonb NOT NULL,
        labels jsonb NOT NULL,
        fact_types text[] NOT NULL,
        generation integer NOT NULL,
        state text NOT NULL,
        watermark bigint NOT NULL,
        CONSTRAINT ck_feed_log_instance_state
            CHECK (state IN ('initializing', 'ready', 'evicted'))
    );

    CREATE UNIQUE INDEX ux_feed_log_instance_key ON public.feed_log_instance USING btree (instance_key);

    ALTER TABLE public.feed_log_instance OWNER TO postgres;

END IF;

IF (SELECT to_regclass('public.feed_log_tuple') IS NULL) THEN

    CREATE TABLE public.feed_log_tuple (
        instance_id integer NOT NULL,
        generation integer NOT NULL,
        position bigint,
        hashes text[] NOT NULL,
        fact_bookmark integer[] NOT NULL,
        removed boolean NOT NULL DEFAULT false
    );

    CREATE UNIQUE INDEX ux_feed_log_tuple ON public.feed_log_tuple USING btree (instance_id, hashes);

    -- One row per position of a log. An append holds the instance row's
    -- lock and takes the positions after the watermark, so no two rows share
    -- one; the index makes any other route to a shared position an error,
    -- which evicts the log, rather than a tuple a reader's page can skip. A
    -- tombstone has no position until an append gives it one.
    CREATE UNIQUE INDEX ux_feed_log_tuple_position ON public.feed_log_tuple USING btree (instance_id, position)
        WHERE position IS NOT NULL;

    ALTER TABLE public.feed_log_tuple OWNER TO postgres;

END IF;

--
-- The feed log's durable high-water mark m and the epoch of the process that
-- keeps the logs (jinaga-spec's FeedLogRecovery.lean). One row. Every
-- committed fact with fact_id <= high has had its log work committed, so a
-- restarted server reruns the work of the facts above it. high is null until
-- the first server that keeps feed logs has evicted every log it finds and set
-- it to the largest fact_id: a database written before this table existed
-- holds logs nothing vouches for. A server that keeps no feed log sets high to
-- null in the transaction of each purge, because a log does not follow a
-- purge, so the next server that keeps feed logs evicts every log.
--
-- A server bumps epoch under the save lock when it starts, before it reads the
-- largest fact_id, and every save it makes passes the epoch it read to
-- jinaga_insert_under_save_lock, which refuses a stale one. So a save of a
-- process that died, still waiting at the lock in its backend, cannot commit a
-- fact the next process's recovery did not count.
--

IF (SELECT to_regclass('public.feed_log_mark') IS NULL) THEN

    CREATE TABLE public.feed_log_mark (
        id boolean PRIMARY KEY DEFAULT true,
        high bigint,
        epoch bigint NOT NULL DEFAULT 0,
        CONSTRAINT ck_feed_log_mark_one CHECK (id)
    );

    ALTER TABLE public.feed_log_mark OWNER TO postgres;

END IF;

--
-- The tokens of saves the feed log's process has given up on. A save that
-- keeps feed logs passes a token of its own to jinaga_insert_under_save_lock,
-- which refuses it, after taking the save lock, once the token is here. When a
-- save fails on the client, perhaps after its insert committed and its reply
-- was lost, perhaps while its backend still waits at the lock,
-- jinaga_revoke_save inserts its token under the same lock and looks its facts
-- up: the insert committed before, and the lookup finds its facts, or it is
-- refused after. A server empties the table under the save lock when it starts,
-- once it has bumped the epoch, which fences every earlier token.
--

IF (SELECT to_regclass('public.feed_log_revoked') IS NULL) THEN

    CREATE TABLE public.feed_log_revoked (
        token uuid PRIMARY KEY
    );

    ALTER TABLE public.feed_log_revoked OWNER TO postgres;

END IF;

--
-- If the fact_type.name column is less than 200 characters, then increase it.
--

IF (SELECT character_maximum_length
    FROM information_schema.columns
    WHERE table_schema = 'public'
    AND table_name = 'fact_type'
    AND column_name = 'name') < 200 THEN

    ALTER TABLE fact_type
        ALTER COLUMN name TYPE character varying(200);

END IF;

--
-- If the role.name column is less than 200 characters, then increase it.
--

IF (SELECT character_maximum_length
    FROM information_schema.columns
    WHERE table_schema = 'public'
    AND table_name = 'role'
    AND column_name = 'name') < 200 THEN

    ALTER TABLE role
        ALTER COLUMN name TYPE character varying(200);

END IF;

--
-- If the foreign keys on the edge table are not set to cascade delete, then set them.
--

IF (SELECT confdeltype
    FROM pg_constraint
    WHERE conname = 'fk_predecessor_fact_id'
    AND conrelid = 'public.edge'::regclass) != 'c' THEN

    -- Configure cascade delete from fact to edge
    ALTER TABLE public.edge
        DROP CONSTRAINT fk_predecessor_fact_id;
    ALTER TABLE public.edge
        ADD CONSTRAINT fk_predecessor_fact_id
        FOREIGN KEY (predecessor_fact_id)
        REFERENCES public.fact (fact_id)
        ON DELETE CASCADE;
    ALTER TABLE public.edge
        DROP CONSTRAINT fk_successor_fact_id;
    ALTER TABLE public.edge
        ADD CONSTRAINT fk_successor_fact_id
        FOREIGN KEY (successor_fact_id)
        REFERENCES public.fact (fact_id)
        ON DELETE CASCADE;

    -- Configure cascade delete from fact to signature
    ALTER TABLE public.signature
        DROP CONSTRAINT fk_fact_id;
    ALTER TABLE public.signature
        ADD CONSTRAINT fk_fact_id
        FOREIGN KEY (fact_id)
        REFERENCES public.fact (fact_id)
        ON DELETE CASCADE;

    -- Configure cascade delete from fact to ancestor
    ALTER TABLE public.ancestor
        DROP CONSTRAINT fk_fact_id;
    ALTER TABLE public.ancestor
        ADD CONSTRAINT fk_fact_id
        FOREIGN KEY (fact_id)
        REFERENCES public.fact (fact_id)
        ON DELETE CASCADE;
    ALTER TABLE public.ancestor
        DROP CONSTRAINT fk_ancestor_fact_id;
    ALTER TABLE public.ancestor
        ADD CONSTRAINT fk_ancestor_fact_id
        FOREIGN KEY (ancestor_fact_id)
        REFERENCES public.fact (fact_id)
        ON DELETE CASCADE;

END IF;

IF (SELECT to_regclass('legacy.fact') IS NOT NULL) THEN

	INSERT INTO public."user"
		(provider, user_identifier, private_key, public_key)
	SELECT provider, user_id, private_key, public_key
	FROM legacy."user"
	ON CONFLICT DO NOTHING;

	INSERT INTO public.fact_type
		(name)
	SELECT DISTINCT type
	FROM legacy.fact
    WHERE type IS NOT NULL
	ON CONFLICT DO NOTHING;
	
	INSERT INTO public.role
		(defining_fact_type_id, name)
	SELECT DISTINCT f.fact_type_id, e.role
	FROM legacy.edge e
	JOIN public.fact_type f
	  ON f.name = e.successor_type
	ON CONFLICT DO NOTHING;
	
	INSERT INTO public.fact
		(fact_type_id, hash, data, date_learned)
	SELECT
		t.fact_type_id,
		f.hash,
		('{"fields":' || (('{"a":' || f.fields::text || '}')::json ->> 'a') ||
		 ',"predecessors":' || (('{"a":' || f.predecessors::text || '}')::json ->> 'a') || '}')::jsonb,
		f.date_learned
	FROM legacy.fact f
	JOIN public.fact_type t
	  ON t.name = f.type
	ON CONFLICT DO NOTHING;
	
	INSERT INTO public.edge
	  (role_id, successor_fact_id, predecessor_fact_id)
	SELECT r.role_id, s.fact_id, p.fact_id
	FROM legacy.edge e
	JOIN public.fact_type st
	  ON st.name = e.successor_type
	JOIN public.fact s
	  ON s.fact_type_id = st.fact_type_id
	  AND s.hash = e.successor_hash
	JOIN public.fact_type pt
	  ON pt.name = e.predecessor_type
	JOIN public.fact p
	  ON p.fact_type_id = pt.fact_type_id
	  AND p.hash = e.predecessor_hash
	JOIN public.role r
	  ON r.defining_fact_type_id = st.fact_type_id
	  AND r.name = e.role
	-- This block runs on every run of this file while the legacy schema
	-- exists, and PostgreSQL checks ck_edge_successor_after_predecessor
	-- before ON CONFLICT, so re-inserting an edge already migrated would fail
	-- the run on any inverted one. Insert only the edges not yet present.
	WHERE NOT EXISTS (SELECT 1
	    FROM public.edge pe
	    WHERE pe.successor_fact_id = s.fact_id
	    AND pe.predecessor_fact_id = p.fact_id
	    AND pe.role_id = r.role_id)
	ON CONFLICT DO NOTHING;
	
	INSERT INTO public.ancestor
		(fact_id, ancestor_fact_id)
	WITH RECURSIVE a(fact_id, ancestor_fact_id) AS (
		SELECT e.successor_fact_id, e.predecessor_fact_id
		FROM public.edge e
		UNION ALL
		SELECT e.successor_fact_id, a.ancestor_fact_id
		FROM public.edge e
		JOIN a ON a.fact_id = e.predecessor_fact_id
	)
	SELECT DISTINCT a.fact_id, a.ancestor_fact_id
	FROM a
	ON CONFLICT DO NOTHING;
	
	INSERT INTO public.public_key
		(public_key)
	SELECT DISTINCT public_key
	FROM legacy.signature
	ON CONFLICT DO NOTHING;
	
	INSERT INTO public.signature
		(fact_id, public_key_id, signature, date_learned)
	SELECT f.fact_id, pk.public_key_id, s.signature, s.date_learned
	FROM legacy.signature s
	JOIN public.fact_type t
	  ON t.name = s.type
	JOIN public.fact f
	  ON f.fact_type_id = t.fact_type_id AND f.hash = s.hash
	JOIN public.public_key pk
	  ON pk.public_key = s.public_key
	ON CONFLICT DO NOTHING;

END IF;

--
-- Every edge runs from a lower fact id to a higher one, because a fact is
-- saved after the predecessors it names. A feed page's bookmark bound rests on
-- that: the output fact carrying a tuple's largest id is the one that no other
-- output is a predecessor of, so the bounds on the others add nothing. The
-- server reads this constraint's convalidated flag to decide whether it may
-- drop them, so the database itself, rather than configuration, says whether
-- the order holds.
--
-- Add it NOT VALID, which enforces it on new and updated rows without scanning
-- the existing ones, so no writer can add an inverted edge from here on, this
-- server version or another sharing the database. A database written before
-- the facts of one save were ordered may already hold an inverted edge, so
-- validate only when no row violates it; repair-edge-order.sql restores the
-- order of a database that does, and validates the constraint itself.
--
-- This comes last, after the migration above has inserted the legacy edges,
-- which were written with no order to their fact ids.
--

IF NOT EXISTS (SELECT 1
    FROM pg_constraint
    WHERE conname = 'ck_edge_successor_after_predecessor'
    AND conrelid = 'public.edge'::regclass) THEN

    ALTER TABLE public.edge
        ADD CONSTRAINT ck_edge_successor_after_predecessor
        CHECK (successor_fact_id > predecessor_fact_id) NOT VALID;

END IF;

IF EXISTS (SELECT 1
    FROM pg_constraint
    WHERE conname = 'ck_edge_successor_after_predecessor'
    AND conrelid = 'public.edge'::regclass
    AND NOT convalidated)
    AND NOT EXISTS (SELECT 1
    FROM public.edge
    WHERE successor_fact_id < predecessor_fact_id) THEN

    ALTER TABLE public.edge
        VALIDATE CONSTRAINT ck_edge_successor_after_predecessor;

END IF;

END
$do$;

--
-- The statement that inserts a save's facts, run under the save lock.
--
-- `fact.fact_id` is a SERIAL, handed out when a save inserts rather than when
-- it commits, so the saves that insert facts take a transaction-scoped
-- advisory lock first, which puts their ids in commit order
-- (`PostgresStore.save`). The lock is keyed by the schema, folded to lower
-- case as PostgreSQL folds the unquoted identifier every statement names it
-- by.
--
-- One call takes the lock and runs the insert, so the client sends both in
-- one message. Called outside a transaction block, the call is its own
-- transaction, which commits when the call completes, so the lock is held
-- only while PostgreSQL works: never while the backend waits on its client.
--
-- The insert is a separate query of this VOLATILE function, so under
-- READ COMMITTED it takes a snapshot of its own when it starts, after the lock
-- is granted, and sees every fact a save holding the lock before it
-- committed. A lock taken inside the insert statement would wait within a
-- snapshot taken before that commit.
--
-- `statement` reads its values from `parameters`, its `$1`. The function
-- runs with its caller's privileges.
--
-- `fence_epoch` is null for a store that keeps no feed log. Otherwise it is
-- the epoch the store read from feed_log_mark when it started, and the call
-- raises JF001, rolling back, when the row holds another: a later process has
-- started and recovered since (see feed_log_mark). The check reads the row
-- after the lock is granted, so an insert that waited at the lock behind the
-- bump sees it. Its query names the table unqualified with `lock_schema` alone
-- on the search path, so its plan is kept per connection.
--
-- `save_token`, null when `fence_epoch` is, names the save: the call raises
-- JF002, rolling back, when feed_log_revoked holds it, read after the lock is
-- granted as the epoch is (see jinaga_revoke_save).
--
DROP FUNCTION IF EXISTS public.jinaga_insert_under_save_lock(integer, text, text, text[]);
DROP FUNCTION IF EXISTS public.jinaga_insert_under_save_lock(integer, text, text, text[], bigint);
CREATE OR REPLACE FUNCTION public.jinaga_insert_under_save_lock(
    lock_key integer,
    lock_schema text,
    statement text,
    parameters text[],
    fence_epoch bigint,
    save_token uuid)
RETURNS TABLE (fact_id integer, fact_type_id integer, hash character varying)
LANGUAGE plpgsql
VOLATILE
AS $function$
DECLARE
    caller_path text;
    current_epoch bigint;
    revoked boolean;
BEGIN
    PERFORM pg_advisory_xact_lock(lock_key, hashtext(lower(lock_schema)));
    IF fence_epoch IS NOT NULL THEN
        caller_path := current_setting('search_path');
        PERFORM set_config('search_path', quote_ident(lock_schema), true);
        SELECT m.epoch INTO current_epoch FROM feed_log_mark m;
        SELECT EXISTS (SELECT 1 FROM feed_log_revoked r WHERE r.token = save_token) INTO revoked;
        PERFORM set_config('search_path', caller_path, true);
        IF current_epoch IS DISTINCT FROM fence_epoch THEN
            RAISE EXCEPTION 'The save is fenced: schema % is kept by feed log epoch %, not %.',
                lock_schema, current_epoch, fence_epoch
                USING ERRCODE = 'JF001';
        END IF;
        IF revoked THEN
            RAISE EXCEPTION 'The save is revoked: its client gave up on it.'
                USING ERRCODE = 'JF002';
        END IF;
    END IF;
    RETURN QUERY EXECUTE statement USING parameters;
END
$function$;

--
-- Settle a save its client gave up on, so it can no longer commit, and look
-- its facts up (jinaga-spec's FeedLogRecovery.lean, assumption 9). Under the
-- save lock, insert its token into feed_log_revoked, then return the fact_id
-- of each of the save's facts, by type name and hash, that is stored. An
-- insert of the save that held the lock first committed, and its facts are
-- returned; one that takes the lock after is refused with JF002. One call,
-- its own transaction, so the lock is held only while PostgreSQL works.
--
CREATE OR REPLACE FUNCTION public.jinaga_revoke_save(
    lock_key integer,
    lock_schema text,
    save_token uuid,
    type_names text[],
    hashes text[])
RETURNS TABLE (fact_id integer, name character varying, hash character varying)
LANGUAGE plpgsql
VOLATILE
AS $function$
DECLARE
    caller_path text;
BEGIN
    PERFORM pg_advisory_xact_lock(lock_key, hashtext(lower(lock_schema)));
    caller_path := current_setting('search_path');
    PERFORM set_config('search_path', quote_ident(lock_schema), true);
    INSERT INTO feed_log_revoked AS r (token) VALUES (save_token) ON CONFLICT DO NOTHING;
    RETURN QUERY SELECT f.fact_id, t.name, f.hash FROM fact f
        JOIN fact_type t ON t.fact_type_id = f.fact_type_id
        JOIN unnest(type_names, hashes) AS v (name, hash) ON v.name = t.name AND v.hash = f.hash;
    PERFORM set_config('search_path', caller_path, true);
END
$function$;

--
-- The feed log's writes (JinagaServerConfig.feedLog), each one call.
--
-- Every writer of a log locks the instance rows it writes, in instance_id
-- order, before it writes any row, and holds the locks to its commit
-- (jinaga-spec's FeedLog.lean). Each function below takes those locks in a
-- query of its own and then writes in a second. Called outside a transaction
-- block, the call is its own transaction and commits as it completes, so the
-- locks are held only while PostgreSQL works: never while the backend waits
-- for its client to send the next statement. An error in the call rolls all of
-- it back.
--
-- The write is a separate query of a VOLATILE function, so under
-- READ COMMITTED it takes a snapshot of its own when it starts, after the
-- locks are granted. It sees the rows and the watermark of every writer that
-- held one of the locks before. One statement that both locked and wrote would
-- read the tuples, and the watermark it does not lock, in a snapshot taken
-- before it waited.
--
-- The write touches only the instances the first query locked: an instance
-- that was evicted when the lock was taken is not locked, and neither is one
-- whose generation is not the one `generations` names beside its id in
-- `instance_ids`. The caller notes each instance's generation before it runs
-- the inverse queries whose tuples it writes, so a tuple queried against one
-- generation of a log never lands in a later one, whose backfill read a later
-- graph (jinaga-spec's FeedLogRecovery.lean, `stale-generation`).
--
-- `log_schema` names the schema of the store's tables, as
-- `jinaga_insert_under_save_lock`'s `lock_schema` does. Each function puts it
-- alone on the search path for the call, and names the tables unqualified, so
-- its queries are planned once per connection and the plans kept, as the
-- named statements they replace were: a plan is remade only when the search
-- path differs from the one it was made under. The caller's search path is
-- put back before the function returns. The parameters are read by position,
-- `$1` to `$5`, because some share a name with a column. The functions run
-- with their caller's privileges.
--

-- Append tuples to logs at the positions after their watermarks, and move the
-- watermarks past them. `tuples` holds one object per tuple:
-- `{ instance_id, ordinal, hashes, fact_bookmark }`. Fresh tuples (those with
-- no positioned row in their log, each once) take the next positions in
-- `ordinal` order; a tombstone of a tuple removed before its append is the only
-- row the insert can meet, and it takes the position and stays removed.
-- Returns the number of fresh tuples.
--
-- Sequential scans, hash joins and merge joins are off for the call. A plan
-- made while the log tables are nearly empty would otherwise scan them whole,
-- and a connection keeps the plan it makes; with these settings the plan
-- probes the unique indexes whatever the size of the tables.
DROP FUNCTION IF EXISTS public.jinaga_feed_log_append(text, integer[], jsonb);
CREATE OR REPLACE FUNCTION public.jinaga_feed_log_append(
    log_schema text,
    instance_ids integer[],
    generations integer[],
    tuples jsonb)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
SET enable_seqscan = off
SET enable_hashjoin = off
SET enable_mergejoin = off
AS $function$
DECLARE
    caller_path text := current_setting('search_path');
    locked integer[];
    fresh_count bigint;
    inserted_count bigint;
BEGIN
    PERFORM set_config('search_path', quote_ident($1), true);
    SELECT coalesce(array_agg(l.instance_id), '{}') INTO locked FROM (
        SELECT i.instance_id FROM feed_log_instance i
        JOIN unnest($2, $3) AS g (instance_id, generation)
            ON g.instance_id = i.instance_id AND g.generation = i.generation
        WHERE i.state <> 'evicted'
        ORDER BY i.instance_id FOR UPDATE OF i) AS l;
    WITH x AS (
        SELECT DISTINCT ON (r.instance_id, r.hashes) r.instance_id, r.ordinal, r.hashes, r.fact_bookmark
        FROM jsonb_to_recordset($4) AS r(instance_id integer, ordinal integer, hashes text[], fact_bookmark integer[])
        WHERE r.instance_id = ANY(locked)
        ORDER BY r.instance_id, r.hashes, r.ordinal),
    fresh AS (
        SELECT x.instance_id, i.generation, x.hashes, x.fact_bookmark,
            i.watermark + row_number() OVER (PARTITION BY x.instance_id ORDER BY x.ordinal) AS position
        FROM x JOIN feed_log_instance i ON i.instance_id = x.instance_id
        WHERE NOT EXISTS (SELECT 1 FROM feed_log_tuple t
            WHERE t.instance_id = x.instance_id AND t.hashes = x.hashes AND t.position IS NOT NULL)),
    inserted AS (
        INSERT INTO feed_log_tuple AS t (instance_id, generation, position, hashes, fact_bookmark)
        SELECT f.instance_id, f.generation, f.position, f.hashes, f.fact_bookmark FROM fresh f
        ORDER BY f.instance_id, f.hashes
        ON CONFLICT (instance_id, hashes) DO UPDATE SET position = EXCLUDED.position
        WHERE t.position IS NULL
        RETURNING t.instance_id),
    counted AS (SELECT ins.instance_id, count(*) AS n FROM inserted ins GROUP BY ins.instance_id),
    moved AS (
        UPDATE feed_log_instance i SET watermark = i.watermark + c.n
        FROM counted c WHERE i.instance_id = c.instance_id)
    SELECT (SELECT count(*) FROM fresh), (SELECT coalesce(sum(c.n), 0) FROM counted c)
    INTO fresh_count, inserted_count;
    IF inserted_count <> fresh_count THEN
        -- Only a positioned row could have refused a fresh tuple, and the
        -- locks rule that out. Roll back rather than leave a hole below the
        -- watermark.
        RAISE EXCEPTION 'The feed log inserted % of % fresh tuples.', inserted_count, fresh_count;
    END IF;
    PERFORM set_config('search_path', caller_path, true);
    RETURN fresh_count;
END
$function$;

-- Mark tuples removed. `tuples` holds one object per tuple:
-- `{ instance_id, hashes, fact_bookmark }`. A tuple not yet appended gets a
-- tombstone row with no position, which the append that meets it later
-- positions and leaves removed. Returns the number of tuples marked.
DROP FUNCTION IF EXISTS public.jinaga_feed_log_remove(text, integer[], jsonb);
CREATE OR REPLACE FUNCTION public.jinaga_feed_log_remove(
    log_schema text,
    instance_ids integer[],
    generations integer[],
    tuples jsonb)
RETURNS bigint
LANGUAGE plpgsql
VOLATILE
AS $function$
DECLARE
    caller_path text := current_setting('search_path');
    locked integer[];
    removed_count bigint;
BEGIN
    PERFORM set_config('search_path', quote_ident($1), true);
    SELECT coalesce(array_agg(l.instance_id), '{}') INTO locked FROM (
        SELECT i.instance_id FROM feed_log_instance i
        JOIN unnest($2, $3) AS g (instance_id, generation)
            ON g.instance_id = i.instance_id AND g.generation = i.generation
        WHERE i.state <> 'evicted'
        ORDER BY i.instance_id FOR UPDATE OF i) AS l;
    INSERT INTO feed_log_tuple AS t (instance_id, generation, position, hashes, fact_bookmark, removed)
    SELECT r.instance_id, i.generation, NULL, r.hashes, r.fact_bookmark, true
    FROM jsonb_to_recordset($4) AS r(instance_id integer, hashes text[], fact_bookmark integer[])
    JOIN feed_log_instance i ON i.instance_id = r.instance_id
    WHERE r.instance_id = ANY(locked)
    ORDER BY r.instance_id, r.hashes
    ON CONFLICT (instance_id, hashes) DO UPDATE SET removed = true;
    GET DIAGNOSTICS removed_count = ROW_COUNT;
    PERFORM set_config('search_path', caller_path, true);
    RETURN removed_count;
END
$function$;

-- Evict logs: mark the live instances selected evicted and drop their tuples.
-- An instance is selected when it is live and every given filter holds
-- (`instance_ids` names it, its `fact_types` overlap `fact_types`; a null
-- filter holds for every instance), and the tuples of `also_ids` are dropped
-- even when they were evicted already. Returns the instances moved out of a
-- live state, with the text of each one's shape.
--
-- The delete takes the tuple rows in whatever order it scans them. That
-- cannot deadlock: every other writer of a tuple row (an append, a removal)
-- holds its instance's row lock first, and this call holds it now.
CREATE OR REPLACE FUNCTION public.jinaga_feed_log_evict(
    log_schema text,
    instance_ids integer[],
    fact_types text[],
    also_ids integer[])
RETURNS TABLE (instance_id integer, specification text)
LANGUAGE plpgsql
VOLATILE
AS $function$
#variable_conflict use_column
DECLARE
    caller_path text := current_setting('search_path');
    locked integer[];
BEGIN
    PERFORM set_config('search_path', quote_ident($1), true);
    SELECT coalesce(array_agg(l.instance_id), '{}') INTO locked FROM (
        SELECT i.instance_id FROM feed_log_instance i
        WHERE (($2 IS NULL OR i.instance_id = ANY($2))
            AND ($3 IS NULL OR i.fact_types && $3)
            AND i.state <> 'evicted')
            OR i.instance_id = ANY($4)
        ORDER BY i.instance_id FOR UPDATE) AS l;
    RETURN QUERY
    WITH live AS (
        SELECT i.instance_id, i.specification FROM feed_log_instance i
        WHERE i.instance_id = ANY(locked) AND i.state <> 'evicted'),
    marked AS (
        UPDATE feed_log_instance i SET state = 'evicted'
        FROM live WHERE i.instance_id = live.instance_id),
    dropped AS (
        DELETE FROM feed_log_tuple t WHERE t.instance_id = ANY(locked))
    SELECT live.instance_id, live.specification FROM live;
    PERFORM set_config('search_path', caller_path, true);
END
$function$;
