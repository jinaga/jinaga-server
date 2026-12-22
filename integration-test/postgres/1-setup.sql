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

\set appdatabase `echo "$APP_DATABASE"`

\connect :appdatabase

DO
$do$
BEGIN

CREATE EXTENSION IF NOT EXISTS intarray;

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
            REFERENCES fact (fact_id),
        date_stored timestamp NOT NULL
            DEFAULT (now() at time zone 'utc')
    );


    ALTER TABLE public.content OWNER TO postgres;

END IF;

--
-- Feed log (JinagaServerConfig.feedLog, off by default).
--
-- A log per feed instance (jinaga/jinaga-spec#158). The instance row holds
-- the published watermark W and next_position = W + 1; a tuple row is one
-- tuple of the feed at its position, and the positions of a log are 1 to W.
-- An append locks the instance row, inserts at W + 1, W + 2, ... and moves W,
-- in one transaction. Readers see only positions at or below W. Every row can
-- be rebuilt from the facts, so deleting the tables' rows loses nothing: the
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
        next_position bigint NOT NULL,
        watermark bigint NOT NULL,
        CONSTRAINT ck_feed_log_instance_state
            CHECK (state IN ('initializing', 'ready', 'evicted')),
        CONSTRAINT ck_feed_log_instance_watermark
            CHECK (watermark < next_position)
    );

    CREATE UNIQUE INDEX ux_feed_log_instance_key ON public.feed_log_instance USING btree (instance_key);

    ALTER TABLE public.feed_log_instance OWNER TO postgres;

END IF;

IF (SELECT to_regclass('public.feed_log_shape') IS NULL) THEN

    -- The shapes with a feed log initializing or ready, in any process, with
    -- the number of such instances. A save reads it to decide which inverses
    -- to run; step 1 of an initialization counts its instance in the same
    -- transaction that inserts the instance row, and an eviction uncounts it
    -- in the transaction that marks the row evicted.
    CREATE TABLE public.feed_log_shape (
        text_md5 text PRIMARY KEY,
        specification text NOT NULL,
        fact_types text[] NOT NULL,
        instances integer NOT NULL,
        CONSTRAINT ck_feed_log_shape_instances
            CHECK (instances >= 0)
    );

    ALTER TABLE public.feed_log_shape OWNER TO postgres;

END IF;

IF (SELECT to_regclass('public.feed_log_reservation') IS NULL) THEN

    -- Reservations of #158's three-transaction append. The append in one
    -- transaction writes none; an eviction still deletes an instance's rows,
    -- to fence a writer of the earlier protocol during an upgrade.

    CREATE TABLE public.feed_log_reservation (
        instance_id integer NOT NULL,
        generation integer NOT NULL,
        first_position bigint NOT NULL,
        last_position bigint NOT NULL,
        status text NOT NULL,
        reserved_at timestamp NOT NULL
            DEFAULT (now() at time zone 'utc'),
        CONSTRAINT pk_feed_log_reservation
            PRIMARY KEY (instance_id, generation, first_position),
        CONSTRAINT ck_feed_log_reservation_status
            CHECK (status IN ('pending', 'committed'))
    );

    ALTER TABLE public.feed_log_reservation OWNER TO postgres;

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

    ALTER TABLE public.feed_log_tuple OWNER TO postgres;

END IF;

IF (SELECT to_regclass('public.ux_feed_log_tuple_position') IS NULL) THEN

    -- One row per position of a log. An append holds the instance row's lock
    -- and takes the positions after the watermark, so no two rows share one;
    -- the index makes any other route to a shared position an error, which
    -- evicts the log, rather than a tuple a reader's page can skip. A
    -- tombstone has no position until an append gives it one. Replaces the
    -- non-unique index of the same columns. An instance that holds two rows
    -- at one position, which neither protocol writes, is evicted first so
    -- that the index can be built; its log is rebuilt on demand.
    WITH dup AS (
        SELECT DISTINCT instance_id FROM public.feed_log_tuple
        WHERE position IS NOT NULL
        GROUP BY instance_id, position HAVING count(*) > 1),
    evicted AS (
        UPDATE public.feed_log_instance i SET state = 'evicted'
        FROM dup WHERE i.instance_id = dup.instance_id AND i.state <> 'evicted'
        RETURNING md5(i.specification) AS text_md5),
    released AS (
        UPDATE public.feed_log_shape sh SET instances = sh.instances - e.n
        FROM (SELECT text_md5, count(*)::integer AS n FROM evicted GROUP BY text_md5) e
        WHERE sh.text_md5 = e.text_md5)
    DELETE FROM public.feed_log_tuple t USING dup WHERE t.instance_id = dup.instance_id;

    -- A running server may hold an evicted log's watermark in its cache, and
    -- no append will ever notify for an evicted log. Tell every listener to
    -- drop its whole cache when this commits.
    PERFORM pg_notify('jinaga_feed_log.public', '*');

    CREATE UNIQUE INDEX ux_feed_log_tuple_position ON public.feed_log_tuple USING btree (instance_id, position)
        WHERE position IS NOT NULL;

    DROP INDEX IF EXISTS public.ix_feed_log_tuple_position;

END IF;

--
-- Every edge runs from a lower fact id to a higher one. Kept in step with the
-- block of the same name at the end of ../../setup.sql, which this file is a
-- trimmed copy of: it holds the table creation and not the migrations, because
-- it builds a fresh database for the integration suite rather than upgrading
-- one. A database built here therefore has nothing to repair, and the
-- constraint is validated on the empty table.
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
$do$
