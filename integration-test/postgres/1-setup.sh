#!/bin/bash
set -e

# The schema comes from the repository's own setup.sql, which
# integration-test/run.sh copies into this image's build context before
# `docker build`, so the integration database is built by the file an
# installation runs rather than from a copy of its statements. Its own
# `\set appdatabase` and `\connect` lines are commented out for that caller, so
# the application database is named here the way 2-grant.sh names it.
#
# Running the whole file also runs the blocks it holds for an existing
# database: the move of pre-ancestor tables to a `legacy` schema, the widening
# of `fact_type.name` and `role.name`, and the re-creation of the foreign keys
# with `ON DELETE CASCADE`. Each is guarded by a condition that an empty
# database does not meet, so each is a no-op here, and a change to one of them
# is exercised by this run rather than skipped.
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$APP_DATABASE" -f /opt/jinaga/setup.sql
