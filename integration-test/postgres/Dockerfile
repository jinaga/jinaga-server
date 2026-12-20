FROM postgres:17.2-alpine3.21

COPY ./0-init-app-db.sh /docker-entrypoint-initdb.d/
COPY ./1-setup.sh /docker-entrypoint-initdb.d/
COPY ./2-grant.sh /docker-entrypoint-initdb.d/
COPY ./3-alt-schema.sh /docker-entrypoint-initdb.d/
# The repository's own schema and grant list, which run.sh copies in beside this
# file. They stay out of /docker-entrypoint-initdb.d/ because 1-setup.sh and
# 2-grant.sh run them against the application database, with the application
# user bound for the grants, and the entrypoint would otherwise also run each on
# its own, against the wrong database and with no variable set.
COPY ./setup.sql /opt/jinaga/setup.sql
COPY ./grant.sql /opt/jinaga/grant.sql
