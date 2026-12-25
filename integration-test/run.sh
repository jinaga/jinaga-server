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
# The feed-log crash-recovery vectors, which feed-log-recovery.test.js drives
# against the server, pinned by test/feeds/feed-log-recovery/jinaga-spec.ref.
cp -R ../test/feeds/feed-log-recovery ./jinaga-test/jinaga-server/feed-log-recovery
# The replay and the vector policy, compiled, so the Postgres run reads a vector
# the same way the Jest run does rather than through a second copy of that code
# written in JavaScript. The vendored vectors and the pin go beside the compiled
# loader, which finds them relative to itself, so this run checks the files
# test/content/jinaga-spec.ref pins rather than a second copy of them.
(cd .. && npx tsc --project tsconfig.integration.json)
mkdir -p ./jinaga-test/jinaga-server/content
cp -R ../dist-integration/test/content/. ./jinaga-test/jinaga-server/content/
cp -R ../test/content/vectors ./jinaga-test/jinaga-server/content/vectors
cp ../test/content/jinaga-spec.ref ./jinaga-test/jinaga-server/content/jinaga-spec.ref
docker build -t jinaga-test ./jinaga-test

cleanup() {
    docker compose down -v
}

trap cleanup EXIT

docker compose up --exit-code-from jinaga-test --renew-anon-volumes
