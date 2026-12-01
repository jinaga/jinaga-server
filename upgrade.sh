#!/bin/bash
set -e
set -o pipefail

# Resolve the package's own files relative to this script, so the script
# works from any working directory, including the project root that
# README.md tells a package consumer to run it from.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

JINAGA_ADMIN_CONNECTION_STRING=postgresql://$JINAGA_POSTGRES_ADMIN_USER:$JINAGA_POSTGRES_ADMIN_PASSWORD@$JINAGA_POSTGRES_HOST:$JINAGA_POSTGRES_PORT/$JINAGA_POSTGRES_APP_DATABASE

cat "$SCRIPT_DIR/setup.sql" | psql -v ON_ERROR_STOP=1 $JINAGA_ADMIN_CONNECTION_STRING

# The grants come from grant.sql, the one list every script that grants reads.
psql -v ON_ERROR_STOP=1 -v app_user="$JINAGA_POSTGRES_APP_USER" -f "$SCRIPT_DIR/grant.sql" $JINAGA_ADMIN_CONNECTION_STRING
