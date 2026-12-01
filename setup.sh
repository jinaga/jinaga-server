#!/bin/bash
set -e
set -o pipefail

# Resolve the package's own files relative to this script, so the script
# works from any working directory, including the project root that
# README.md tells a package consumer to run it from.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# The role and the database are created over a connection to the admin
# database, because the app database does not exist yet.
JINAGA_ADMIN_CONNECTION_STRING=postgresql://$JINAGA_POSTGRES_ADMIN_USER:$JINAGA_POSTGRES_ADMIN_PASSWORD@$JINAGA_POSTGRES_HOST:$JINAGA_POSTGRES_PORT/$JINAGA_POSTGRES_ADMIN_DATABASE

psql -v ON_ERROR_STOP=1 $JINAGA_ADMIN_CONNECTION_STRING <<-EOSQL
    CREATE USER $JINAGA_POSTGRES_APP_USER WITH
        LOGIN
        ENCRYPTED PASSWORD '$JINAGA_POSTGRES_APP_PASSWORD'
        NOSUPERUSER
        INHERIT
        NOCREATEDB
        NOCREATEROLE
        NOREPLICATION
        VALID UNTIL 'infinity';
    CREATE DATABASE $JINAGA_POSTGRES_APP_DATABASE;
EOSQL

# Applying the schema and granting the app user over a connection to the app
# database is exactly what upgrade.sh does, so run it rather than repeating its
# steps here. Apart from the block above, setup.sh is upgrade.sh.
"$SCRIPT_DIR/upgrade.sh"
