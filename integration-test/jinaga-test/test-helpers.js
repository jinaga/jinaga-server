const { SpecificationParser, SpecificationOf } = require("jinaga");

function parseSpecification(input) {
  const parser = new SpecificationParser(input);
  parser.skipWhitespace();
  const spec = parser.parseSpecification();
  return new SpecificationOf(spec);
}

// Runs EXPLAIN (ANALYZE, FORMAT JSON) in a session that follows the join order
// the generator wrote, which is the order a feed read actually runs in since
// issue #325: `PostgresStore.feed` collapses both limits to 1 for the length of
// its own transaction. A plan measured under the server defaults is a plan no
// feed reader ever gets, so the plan-size bounds the feed tests assert have to
// be measured here.
//
// `SET LOCAL` ends with the transaction, so the client goes back to the pool
// carrying nothing.
async function explainWithWrittenJoinOrder(pool, sql, parameters) {
  const client = await pool.connect();
  try {
    try {
      await client.query('BEGIN');
      await client.query('SET LOCAL join_collapse_limit = 1');
      await client.query('SET LOCAL from_collapse_limit = 1');
      const { rows } = await client.query(
        `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, parameters);
      await client.query('COMMIT');
      return rows[0]['QUERY PLAN'][0];
    }
    catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    }
  }
  finally {
    client.release();
  }
}

// A pool that records what each client is sent, one list per client, so a test
// can read back what reached PostgreSQL and on which connection.
// `ConnectionFactory` only ever calls `connect()`, so that is the only method a
// store needs from what it is given.
//
// `calls` holds, per client, one `{ name, text, parameters }` per statement:
// `name` is the prepared-statement name the driver was given, or `undefined`
// for a statement sent unnamed (issue #382), and `parameters` the values bound
// to it, so a test can run again what was sent. `sessions` is the text-only view, derived from
// `calls` rather than collected beside it, so the two cannot disagree about
// what was sent.
//
// `reset()` drops the recorded sessions, which is how a test skips the
// connections a warm-up read used and reads only the ones it is measuring.
function recordingPool(pool) {
  const calls = [];
  return {
    calls,
    get sessions() {
      return calls.map(session => session.map(call => call.text));
    },
    reset() {
      calls.length = 0;
    },
    async connect() {
      const client = await pool.connect();
      const statements = [];
      calls.push(statements);
      return {
        query(sql, parameters) {
          statements.push(typeof sql === 'string'
            ? { name: undefined, text: sql, parameters }
            : { name: sql.name, text: sql.text, parameters });
          return client.query(sql, parameters);
        },
        release(err) {
          return client.release(err);
        }
      };
    }
  };
}

module.exports = {
  parseSpecification,
  explainWithWrittenJoinOrder,
  recordingPool
};
