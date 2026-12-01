FROM postgres:17.2-alpine3.21

COPY ./0-init-app-db.sh /docker-entrypoint-initdb.d/
COPY ./1-setup.sql /docker-entrypoint-initdb.d/
COPY ./2-grant.sh /docker-entrypoint-initdb.d/
COPY ./3-alt-schema.sh /docker-entrypoint-initdb.d/
# The repository's grant list, which run.sh copies in beside this file. It stays
# out of /docker-entrypoint-initdb.d/ because 2-grant.sh runs it against the
# application database with the application user bound, and the entrypoint would
# otherwise also run it on its own, against the wrong database and with no
# variable set.
COPY ./grant.sql /opt/jinaga/grant.sql
