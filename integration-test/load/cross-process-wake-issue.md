# A feed stream does not deliver a fact another server process saves

## Summary

When several jinaga-server processes share one Postgres database (replicas behind a load balancer), a feed stream (`GET /feeds/:hash` with `Accept: application/x-jinaga-feed-stream`) held open on process A does not deliver a fact that process B saves, even though the fact matches the feed and is committed to the database A reads. The stream delivers it only when something else wakes it: a matching save made through A itself, or the server closing the stream after five minutes (`getOrStream` in `src/http/router.ts`) and the client reconnecting.

A worker that holds a queue subscription open is told of new work up to five minutes late. A client that never reconnects is never told.

## Cause

`FeedStreamSession` (`src/feeds/feed-stream-session.ts`) wakes its query cycle only from specification listeners registered on the process's `FactManager`: the feed's inverses, the anchor listeners, and the denial wake listeners. `ObservableSource.notify` runs those listeners only for saves made through that same `FactManager`. Nothing tells a process about a commit made by another process. `withSession` saves go through a separate per-request `FactManager`, so they do not wake streams in the same process either.

## Repro

`integration-test/jinaga-test/cross-process-stream.test.js` on branch `claude/lucid-euler-834q9k`. It starts two `JinagaServer` instances on one database, registers a feed on A and opens a stream for it, then saves a matching fact through A and through B. A's own save is delivered. B's save is not delivered within 10 s. This happens on `main` (88fa984) for a positive feed (`Item` of a `Root`) and for a queue's excluding feed (`Task` with `!E { Done }`).

To run it against a local cluster:

```
npm run build
cp -R dist integration-test/jinaga-test/jinaga-server/dist
cd integration-test/jinaga-test
JINAGA_TEST_CONNECTION=postgresql://dev:devpw@localhost:5432/<db> npx jest cross-process-stream.test.js
```

## Expected

A stream answers for the replica's graph, and here that graph is the shared database. A save committed by any process that matches the feed should be delivered within a bounded time while the stream is open.

## Proposed fix

The branch above implements this:

- Every save `pg_notify`s the facts it added on `jinaga_save.<schema>`. The notification is sent inside the transaction when there is no feed log, and after the log appends when there is one.
- Each process `LISTEN`s on one connection, shared with the feed log's channel so the order of the two channels is preserved. It runs the stream sessions' listeners for the notified facts.
- Every session re-reads from its bookmark whenever the listener (re)connects, and every 5 s while it is down.

🤖 Generated with [Claude Code](https://claude.com/claude-code)
