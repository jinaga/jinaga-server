#!/bin/bash
set -e

# The grants come from the repository's own grant.sql, which
# integration-test/run.sh copies into this image's build context before
# `docker build`, so the integration database is granted from the file setup.sh
# and upgrade.sh run rather than from a copy of their statements.
psql -v ON_ERROR_STOP=1 -v app_user="$APP_USERNAME" --username "$POSTGRES_USER" --dbname "$APP_DATABASE" -f /opt/jinaga/grant.sql
