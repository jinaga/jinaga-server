# Jinaga Server

Application-agnostic back end for web applications.

Run a Jinaga server in Node to create your own custom Jinaga Replicator.
Serve up or point a Jinaga client at this server to expose the data to the user.
Updates from the application are automatically sent to the server.
Changes needed in the application are automatically fetched from the server.

## Install

Install Jinaga Server from the NPM package.

```bash
npm i jinaga-server
```

See [jinaga.com](https://jinaga.com) for details on how to use this package.

## Running a Database in a Docker Container

The Jinaga server stores its data in a PostgreSQL database.
The easiest way to get a database up and running is to start a Docker container.

```bash
docker run --name jinaga-postgres -p5432:5432 -e POSTGRES_PASSWORD=secretpw -e APP_USERNAME=appuser -e APP_PASSWORD=apppw -e APP_DATABASE=appdb jinaga/jinaga-postgres-fact-keystore
```

## Installing a Database

If you are running Postgres yourself, you can create a Jinaga database on your server.
The setup script is written for Linux.
To run the script, make sure you have the `psql` command [installed](https://www.postgresql.org/download/).
To check, run:

```bash
psql --version
```

If you don't have `psql` installed, install it:

```bash
sudo sh -c 'echo "deb http://apt.postgresql.org/pub/repos/apt $(lsb_release -cs)-pgdg main" > /etc/apt/sources.list.d/pgdg.list'
wget --quiet -O - https://www.postgresql.org/media/keys/ACCC4CF8.asc | sudo apt-key add -
sudo apt-get update
sudo apt-get install postgresql-client
```

Then run the setup script.
To create a new database, you will need to know the following information about your PostgreSQL installation:

- Host name
- Port (probably 5432)
- Admin user name (probably postgres)
- Admin database name (also probably postgres)
- Admin password

Then you will need to decide on the following:

- Application user name
- Application database name
- Application password

Once you have those values, set some environment variables and run the script.
Put each password in single quotes, as shown, so that the shell does not expand
a `$` or other special character inside it:

```bash
export JINAGA_POSTGRES_HOST="localhost"
export JINAGA_POSTGRES_PORT="5432"
export JINAGA_POSTGRES_ADMIN_USER="postgres"
export JINAGA_POSTGRES_ADMIN_DATABASE="postgres"
export JINAGA_POSTGRES_ADMIN_PASSWORD='$ecr3t'
export JINAGA_POSTGRES_APP_USER="appuser"
export JINAGA_POSTGRES_APP_DATABASE="appdb"
export JINAGA_POSTGRES_APP_PASSWORD='apppw'

./setup.sh
```

Or if you are running from the installed package, run the script from `node_modules`:

```bash
./node_modules/jinaga-server/setup.sh
```

## Configuring the connection pool

When you give Jinaga server a connection string, it builds the connection pool
for you, and these environment variables set it up. Each one defaults to the
value below when it is unset or empty, so a deployment that sets none of them
behaves exactly as it did before they existed.

| Variable | Units | Default | Meaning |
| --- | --- | --- | --- |
| `POSTGRES_POOL_MAX` | connections | `10` | The most connections the pool will open. Must be at least 1. |
| `POSTGRES_IDLE_TIMEOUT_MILLIS` | milliseconds | `30000` | How long an idle connection stays in the pool before it is closed. `0` keeps idle connections forever. |
| `POSTGRES_CONNECTION_TIMEOUT_MILLIS` | milliseconds | `0` | How long a query waits for a connection to come free before it fails. `0` waits forever. |

Each must be a whole number of its own unit. A value that is not makes
`JinagaServer.create` throw, naming the variable and the value it received,
rather than starting a server configured with something nobody chose.

These variables apply only to a pool that Jinaga server builds from a
connection string. If you pass your own `pg` `Pool` as `pgStore` or
`pgKeystore`, it is used exactly as you configured it.

## How feed statements are sent

A feed's SQL text depends on the feed and on nothing else, so Jinaga server
sends each feed read under a name derived from that text and asks PostgreSQL
for a generic plan. The statement is then parsed and planned once per
connection instead of once per read, which is most of what a busy replicator
spends on a feed with many joins.

This needs PostgreSQL 12 or later, where `plan_cache_mode` was introduced, and
a connection the server can keep a prepared statement on. Set
`feedStatements: "unnamed"` on `JinagaServerConfig` in either of two cases:

- The server reaches PostgreSQL through a transaction-mode pooler, such as
  pgbouncer, that is not configured to track prepared statements. Such a pooler
  answers a named statement with `prepared statement "feed_..." does not exist`.
- The server is PostgreSQL 11 or older, which has no `plan_cache_mode`.

`"unnamed"` sends each feed read without a name and asks for no generic plan.
Nothing the server can read off its own connection tells it either of these, so
it cannot choose for you. A value other than `"named"` or `"unnamed"` makes
`JinagaServer.create` throw, naming the setting.

## Serving content

A server configured to hold content objects mounts routes under `/content/`.

The upload, `PUT /content/:factType/:factHash`, reads the request body itself:
the bytes are streamed into the object store and bounded by the `maxBytes` the
fact's type declares. **Do not let a body parser cover it.** A parser consumes
the bytes before the route sees them, and the upload is then refused as a hash
mismatch.

The read, `POST /content/:factType/:factHash/read`, is the opposite: its body
is not an object's bytes but a proof, in the same `text/plain` format
`POST /feeds` takes, so `express.text()` is what reads it and must cover it.

`exceptContentRoutes` draws that line for you, so mount the parsers the other
routes need behind it, using the path you mounted the handler at:

```js
const { JinagaServer, exceptContentRoutes } = require('jinaga-server');

const jinagaPath = '/jinaga';

app.use(exceptContentRoutes(jinagaPath), express.json());
app.use(exceptContentRoutes(jinagaPath), express.text());

app.use(jinagaPath, handler);
```

Pass it the handler's full path from the app that mounts the parsers. Where
the handler sits inside a nested router, as in
`app.use('/api', api); api.use('/jinaga', handler)`, that is `/api/jinaga`, the
mount paths joined, and not the `/jinaga` passed to the inner `use`. Nothing
else needs to change if you serve it somewhere other than `/jinaga`. It knows where the
content routes sit beneath that, so you do not have to spell them out, and the
pattern it returns ignores case — Express matches routes case-insensitively, so
a `PUT /JINAGA/CONTENT/...` reaches the content route and has to miss the
parsers too.

Content also requires `pgKeystore`. Without a keystore this server installs no
authorization at all, so every caller could upload an object and every reader
would be served one. `JinagaServer.create` refuses a configuration that names
`contentDirectory` or `contentDeclarations` without it, rather than starting a
server that serves content to anyone.

## Upgrading the database

Run `upgrade.sh` (or `setup.sql` and `grant.sql`, as `setup.sh` does) against
an existing database before a new version of this server uses it. The
schema of a release can add objects the server needs: saves call
`public.jinaga_insert_under_save_lock`, which takes the save lock and inserts
the facts in one call, and fail against a database that lacks it. A store on
a schema other than `public` calls the same function in `public`. A server
with `feedLog.enabled` also calls `public.jinaga_feed_log_append`, `_remove`
and `_evict`, which write a feed log in one call each.

The feed log assumes one serving process per database. A server with
`feedLog.enabled` bumps an epoch in `feed_log_mark` when it starts, and
`jinaga_insert_under_save_lock` refuses a save made under an older epoch, so
two such processes on one database keep refusing each other's saves. The
fence applies only to servers with `feedLog.enabled`: a server without it
passes no epoch, and its saves are never refused.

The server checks for what it needs before it serves. Await `ready()` on the
instance `JinagaServer.create` returns before you start listening:

```js
const { handler, ready } = JinagaServer.create({ pgStore: connectionString });
app.use('/jinaga', handler);
await ready();   // rejects if the database is not set up for this version
server.listen(port);
```

`ready()` reads the catalog as the server's own role and changes nothing. It
rejects with one error that names what is missing: a function `setup.sql`
creates that does not exist, or one the server's role may not `EXECUTE`
(`grant.sql` grants it); and, with `feedLog.enabled`, a feed log table that is
missing, lacks a privilege, or has the shape of an earlier version. The fix is
the same in each case: run `upgrade.sh`, or `setup.sql` as the database owner
and then `grant.sql`. A server that does not await `ready()` fails its first
save with the same error.

## Migrating from version 2

If you are already running a Jinaga database, whether in a container or on your own PostgreSQL server, you will need to upgrade to get it to work with version 3.
The Jinaga server version 2 used a less efficient database schema.
Run the setup script as described above to upgrade the database schema.

Your data is moved to a new Postgres schema called `legacy`.
It is not modified during the process.
Nevertheless, it would be wise to back up your database before running this operation.

## Build

To build Jinaga server, you will need Node 16.

```bash
npm ci
npm run build
npm test
```


## Debugging - Walking through the code
- Adapt the database connection string in src/debug.ts
- Build the code using the instructions above.
- Set breakpoints in the typescript source code.
- Open a "Javascript Debug Terminal" in VSCode and execute:
```bash
npm run debug
```
- Use Postman to "post" facts to http://localhost:8080/jinaga/write or to "post" specifications to  http://localhost:8080/jinaga/read .   
- The debugger will break when it reaches a breakpoint.

## Release

To release a new version of Jinaga server, bump the version number, create a new release
from the generated tag, and let GitHub Actions do the rest.

```bash
git c main
git pull
npm version patch
git push --follow-tags
gh release create v$(node -p "require('./package.json').version") --generate-notes --verify-tag
```
