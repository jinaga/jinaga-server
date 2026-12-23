--
-- The application user's privileges, in one place.
--
-- Every script that grants reads this file: `setup.sh` and `upgrade.sh` run it
-- against the application database, and `integration-test/postgres/2-grant.sh`
-- runs this same file inside the integration image, which
-- `integration-test/run.sh` copies it into. There is no second list to keep in
-- step, so a table added to `setup.sql` is granted everywhere by one edit here.
--
-- The application user arrives as a psql variable:
--
--     psql -v app_user="$JINAGA_POSTGRES_APP_USER" -f ./grant.sql <connection>
--
-- `:app_user` substitutes the value as SQL text, so an unquoted role name folds
-- to lower case exactly as it did when each script spelled its own GRANT out.
-- Left unset, it stays literal and the first statement fails, rather than
-- granting to the wrong role.
--

GRANT SELECT,INSERT ON TABLE public.fact_type TO :app_user;
GRANT SELECT, USAGE ON SEQUENCE fact_type_fact_type_id_seq TO :app_user;
GRANT SELECT,INSERT ON TABLE public.role TO :app_user;
GRANT SELECT, USAGE ON SEQUENCE role_role_id_seq TO :app_user;
GRANT SELECT,INSERT,DELETE ON TABLE public.fact TO :app_user;
GRANT SELECT, USAGE ON SEQUENCE fact_fact_id_seq TO :app_user;
GRANT SELECT,INSERT,DELETE ON TABLE public.edge TO :app_user;
GRANT SELECT,INSERT,DELETE ON TABLE public.ancestor TO :app_user;
GRANT SELECT,INSERT ON TABLE public.public_key TO :app_user;
GRANT SELECT, USAGE ON SEQUENCE public_key_public_key_id_seq TO :app_user;
GRANT SELECT,INSERT,DELETE ON TABLE public.signature TO :app_user;
GRANT SELECT,INSERT ON TABLE public.user TO :app_user;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.bookmark TO :app_user;
GRANT SELECT,INSERT ON TABLE public.content TO :app_user;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.feed_log_instance TO :app_user;
GRANT SELECT, USAGE ON SEQUENCE feed_log_instance_instance_id_seq TO :app_user;
GRANT SELECT,INSERT,UPDATE,DELETE ON TABLE public.feed_log_tuple TO :app_user;
GRANT SELECT,INSERT,UPDATE ON TABLE public.feed_log_mark TO :app_user;
GRANT SELECT,INSERT,DELETE ON TABLE public.feed_log_revoked TO :app_user;
GRANT EXECUTE ON FUNCTION public.jinaga_insert_under_save_lock(integer, text, text, text[], bigint, uuid) TO :app_user;
GRANT EXECUTE ON FUNCTION public.jinaga_revoke_save(integer, text, uuid, text[], text[]) TO :app_user;
GRANT EXECUTE ON FUNCTION public.jinaga_feed_log_append(text, integer[], integer[], jsonb) TO :app_user;
GRANT EXECUTE ON FUNCTION public.jinaga_feed_log_remove(text, integer[], integer[], jsonb) TO :app_user;
GRANT EXECUTE ON FUNCTION public.jinaga_feed_log_evict(text, integer[], text[], integer[]) TO :app_user;
