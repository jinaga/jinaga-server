#!/bin/bash
# Create (once) and start the PostgreSQL 16 cluster the load test runs against,
# then apply jinaga-server's setup.sql and grant.sql to the app database.
#
# Idempotent: an existing cluster is reused, a running one is left running, an
# existing role/database is kept, and setup.sql / grant.sql are written to be
# re-applied (setup.sql guards every object with to_regclass checks).
#
# Environment (all optional):
#   LOAD_PGDATA   data directory   (default: /var/lib/postgresql/loadtest/data)
#   LOAD_PGPORT   port             (default: 5432)
#   LOAD_DB       app database     (default: loadtest)
#   LOAD_APP_USER app role         (default: dev, password devpw)
#
# The cluster is tuned for a 4 CPU / 15 GB container: shared_buffers is ~25% of
# RAM (computed from /proc/meminfo), pg_stat_statements is preloaded, and
# max_connections is 600.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "$SCRIPT_DIR/../.." && pwd)"
PGBIN=/usr/lib/postgresql/16/bin
LOAD_SCRATCH="${LOAD_SCRATCH:-/tmp/claude-0/s/920025926980/scratchpad}"
# Not under the scratchpad: /tmp/claude-0 is reset to mode 700 from time to
# time, which takes the postgres user's path to its data directory away and
# makes the checkpointer PANIC. Large files (dump, manifest) stay in scratch.
PGROOT="${LOAD_PGROOT:-/var/lib/postgresql/loadtest}"
PGDATA="${LOAD_PGDATA:-$PGROOT/data}"
PGPORT="${LOAD_PGPORT:-5432}"
DB="${LOAD_DB:-loadtest}"
APP_USER="${LOAD_APP_USER:-dev}"
APP_PASSWORD="${LOAD_APP_PASSWORD:-devpw}"

run_pg() { runuser -u postgres -- "$@"; }
psql_admin() { run_pg env PGOPTIONS="-c client_min_messages=warning" "$PGBIN/psql" -h "$PGROOT" -p "$PGPORT" -v ON_ERROR_STOP=1 -X -q "$@"; }

if [ ! -x "$PGBIN/postgres" ]; then
    apt-get update -q && DEBIAN_FRONTEND=noninteractive apt-get install -y -q postgresql-16 postgresql-contrib
fi

mkdir -p "$PGROOT"
chown postgres "$PGROOT"
# The postgres user must be able to traverse every parent of the data
# directory. Grant traversal (x) only, never listing, on any parent that lacks it.
d="$PGROOT"
while [ "$d" != "/" ]; do
    d="$(dirname "$d")"
    if ! runuser -u postgres -- test -x "$d"; then chmod o+x "$d"; fi
done

if [ ! -f "$PGDATA/PG_VERSION" ]; then
    run_pg "$PGBIN/initdb" -D "$PGDATA" -U postgres --auth=trust --encoding=UTF8 --locale=C.UTF-8 >/dev/null
    mem_kb=$(awk '/MemTotal/ {print $2}' /proc/meminfo)
    sb_mb=$(( mem_kb / 1024 / 4 ))
    ecs_mb=$(( mem_kb / 1024 * 3 / 4 ))
    cat >> "$PGDATA/postgresql.conf" <<EOF

# --- jinaga-server load test ---
listen_addresses = 'localhost'
port = $PGPORT
unix_socket_directories = '$PGROOT'
max_connections = 600
shared_buffers = ${sb_mb}MB
effective_cache_size = ${ecs_mb}MB
work_mem = 16MB
maintenance_work_mem = 512MB
random_page_cost = 1.1
effective_io_concurrency = 200
wal_buffers = 16MB
max_wal_size = 4GB
checkpoint_timeout = 15min
shared_preload_libraries = 'pg_stat_statements'
pg_stat_statements.max = 10000
pg_stat_statements.track = top
track_io_timing = on
logging_collector = off
EOF
    echo "initialized cluster at $PGDATA (shared_buffers=${sb_mb}MB)"
fi

if ! run_pg "$PGBIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
    run_pg "$PGBIN/pg_ctl" -D "$PGDATA" -l "$PGROOT/log" -w -t 60 start >/dev/null
    echo "started postgres on port $PGPORT"
fi

if [ -z "$(psql_admin -d postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname = '$APP_USER'")" ]; then
    psql_admin -d postgres -c "CREATE USER $APP_USER WITH LOGIN ENCRYPTED PASSWORD '$APP_PASSWORD' NOSUPERUSER INHERIT NOCREATEDB NOCREATEROLE NOREPLICATION VALID UNTIL 'infinity'"
fi
if [ -z "$(psql_admin -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = '$DB'")" ]; then
    psql_admin -d postgres -c "CREATE DATABASE $DB"
fi

# Same steps as upgrade.sh: the real setup.sql, then the real grant.sql.
psql_admin -d "$DB" -f "$REPO_DIR/setup.sql" >/dev/null
psql_admin -d "$DB" -v app_user="$APP_USER" -f "$REPO_DIR/grant.sql" >/dev/null
psql_admin -d "$DB" -c "CREATE EXTENSION IF NOT EXISTS pg_stat_statements" >/dev/null
# The harness reads pg_stat_statements and resets it per run as the admin
# (superuser) connection; the app role only needs what grant.sql gives it.

echo "postgres ready: postgresql://$APP_USER:$APP_PASSWORD@localhost:$PGPORT/$DB (admin: postgres@localhost:$PGPORT, trust)"
