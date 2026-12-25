import express = require("express");
import * as http from "http";
import { exceptContentRoutes, JinagaServer } from "../src";
import process = require("process");

process.on('SIGINT', () => {
  console.log("\n\nStopping replicator\n");
  process.exit(0);
});

const app = express();
const server = http.createServer(app);

app.set('port', process.env.PORT || 8080);
// Where this host serves the replicator, named once: the body parsers below
// derive the paths they must leave alone from it.
const jinagaPath = '/jinaga';
// The content upload (#282) reads the request body itself: it is streamed
// into the object store and bounded by the fact's declared `maxBytes`. A body
// parser in front of it would consume those bytes before the route saw them,
// and the upload would be refused as a hash mismatch. So mount the parsers
// everywhere except there, rather than having the route try to recover a body
// that has already been read. The content read (#283) is not excluded: its
// body is a text proof, which the parsers are what read.
// `exceptContentRoutes` knows which routes sit where under the mount point,
// so this host does not.
app.use(exceptContentRoutes(jinagaPath), express.json());
app.use(exceptContentRoutes(jinagaPath), express.text());

const pgConnection = process.env.JINAGA_POSTGRESQL ||
  'postgresql://appuser:apppw@localhost:5432/appdb';
const { handler, ready } = JinagaServer.create({
  pgStore: pgConnection
});

app.use(jinagaPath, handler);

// Accept no traffic until the database has what this version needs. A
// database that has not run this version's setup.sql and grant.sql stops the
// replicator here, with what it lacks, rather than failing every save.
ready().then(() => {
  server.listen(app.get('port'), () => {
    console.log(`  Replicator is running at http://localhost:${app.get('port')} in ${app.get('env')} mode`);
    console.log('  Press CTRL-C to stop\n');
  });
}, (error: Error) => {
  console.error(error.message);
  process.exit(1);
});
