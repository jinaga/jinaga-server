#!/bin/bash
set -e

# The schema and the application user's grants, so the integration database is
# built and granted from the real files rather than from copies of their
# statements. The Dockerfile copies them into the image from this build context,
# and 1-setup.sh and 2-grant.sh run them there.
cp ../setup.sql ./postgres/setup.sql
cp ../grant.sql ./postgres/grant.sql

docker build -t jinaga-postgres-fact-keystore ./postgres

mkdir -p ./jinaga-test/jinaga-server
cp -R ../dist ./jinaga-test/jinaga-server/dist
cp ../package.json ./jinaga-test/jinaga-server/package.json
# The schema, the grants and the repair script, so a test can run the real files rather
# than a copy of their statements. They go inside jinaga-server/, which the
# image already copies and `npm run clean` already removes.
cp ../setup.sql ./jinaga-test/jinaga-server/setup.sql
cp ../repair-edge-order.sql ./jinaga-test/jinaga-server/repair-edge-order.sql
cp ../grant.sql ./jinaga-test/jinaga-server/grant.sql
# The content vectors, so the Postgres run checks the files test/content/jinaga-spec.ref
# pins rather than a second copy of them.
cp -R ../test/content ./jinaga-test/jinaga-server/content
# The feed-log crash-recovery vectors, which feed-log-recovery.test.js drives
# against the server, pinned by test/feeds/feed-log-recovery/jinaga-spec.ref.
cp -R ../test/feeds/feed-log-recovery ./jinaga-test/jinaga-server/feed-log-recovery
docker build -t jinaga-test ./jinaga-test

cleanup() {
    docker compose down -v
}

trap cleanup EXIT

docker compose up --exit-code-from jinaga-test --renew-anon-volumes
