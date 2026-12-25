// A jinaga-server instance for the long-poll worker scenario (worker.ts),
// as a process of its own so that the load generator's event loop is not the
// server's. JinagaServer.create with a Postgres store and keystore (so reads
// go through AuthorizationKeystore.feedOnce, the in-flight merging of #249),
// no authorization or distribution rules, the feed log per --mechanism.
//
//   npx ts-node --transpile-only worker-server.ts --port 8123 --mechanism fallback --pool 10
//
// Besides the Jinaga routes under /jinaga it serves /admin for the generator:
//   POST /admin/force   {feeds: [{specification, start}]} pin each to a log
//   POST /admin/reset   zero the counters (start of the measured window)
//   GET  /admin/stats   counters, pool, sockets, CPU, the log's stats
//   POST /admin/trigger set the log's trigger constants (mechanism adapter)
//
// Counters:
//   session queries  - calls of feedWithDistribution, i.e. reads a stream's
//                      query cycle (or a poll) asks for, before merging
//   store reads      - calls of PostgresStore.feed, after merging
//   pool             - every pool.connect: checkouts, wait for a client, and
//                      hold time until release, by what asked: a feed read,
//                      a save (with its afterSave), a store.read (the
//                      inverse listeners' reads) or anything else
import express = require("express");
import { AsyncLocalStorage } from "async_hooks";
import { createServer } from "http";
import { monitorEventLoopDelay, performance } from "perf_hooks";
import { Pool } from "pg";
import { Trace } from "jinaga";
import { JinagaServer } from "../../src/jinaga-server";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { AuthorizationKeystore } from "../../src/authorization/authorization-keystore";
import { APP_URI } from "./common";
import { applyTrigger, describeTrigger } from "./mechanism";

function opt(name: string, def: string): string {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}
const port = Number(opt("--port", "8123"));
const mechanism = opt("--mechanism", "fallback");   // fallback | log-forced | log
const poolMax = Number(opt("--pool", "10"));
const trigger = JSON.parse(opt("--trigger", "{}"));
const cache = opt("--cache", "1") !== "0";                // the watermark cache, where the checkout has one

Trace.off();
process.env.POSTGRES_POOL_MAX = String(poolMax);

// ---------------------------------------------------------------- probes

type Kind = "read" | "write" | "notify" | "other";
const ctx = new AsyncLocalStorage<Kind>();
const blank = () => ({ checkouts: 0, waitMs: 0, holdMs: 0 });
let pool = { read: blank(), write: blank(), notify: blank(), other: blank() } as Record<Kind, ReturnType<typeof blank>>;
let held = 0, heldMax = 0;
const connect = Pool.prototype.connect as any;
(Pool.prototype as any).connect = function (this: Pool, ...args: any[]) {
    if (args.length > 0) return connect.apply(this, args);
    const kind: Kind = ctx.getStore() ?? "other";
    const t0 = performance.now();
    return (connect.call(this) as Promise<any>).then(client => {
        const t1 = performance.now();
        const p = pool[kind];
        p.checkouts++; p.waitMs += t1 - t0;
        held++; heldMax = Math.max(heldMax, held);
        const release = client.release;
        let released = false;
        client.release = function (...a: any[]) {
            if (!released) { released = true; held--; pool[kind].holdMs += performance.now() - t1; }
            client.release = release;
            return release.apply(client, a);
        };
        return client;
    });
};

let counters = { sessionQueries: 0, storeReads: 0, storeReadMs: 0, saves: 0, storeTuples: 0, notifyReads: 0 };
const feed = PostgresStore.prototype.feed;
PostgresStore.prototype.feed = function (this: PostgresStore, ...a: any[]) {
    counters.storeReads++;
    const t0 = performance.now();
    return ctx.run("read", () => (feed as any).apply(this, a)).then((r: any) => {
        counters.storeReadMs += performance.now() - t0;
        counters.storeTuples += r.tuples.length;
        return r;
    });
} as any;
const save = PostgresStore.prototype.save;
PostgresStore.prototype.save = function (this: PostgresStore, ...a: any[]) {
    counters.saves++;
    return ctx.run("write", () => (save as any).apply(this, a));
} as any;
const read = PostgresStore.prototype.read;
PostgresStore.prototype.read = function (this: PostgresStore, ...a: any[]) {
    counters.notifyReads++;
    return ctx.run("notify", () => (read as any).apply(this, a));
} as any;
const fwd = AuthorizationKeystore.prototype.feedWithDistribution;
AuthorizationKeystore.prototype.feedWithDistribution = function (this: AuthorizationKeystore, ...a: any[]) {
    counters.sessionQueries++;
    return (fwd as any).apply(this, a);
} as any;

const loop = monitorEventLoopDelay({ resolution: 10 });
loop.enable();

// ---------------------------------------------------------------- server

const logEnabled = mechanism !== "fallback";
const instance = JinagaServer.create({
    pgStore: APP_URI,
    pgKeystore: APP_URI,
    ...(logEnabled ? { feedLog: { enabled: true } } : {}),
} as any);
const controller: any = (instance as any).feedLog ?? null;
if (logEnabled && !controller) {
    console.error(`mechanism ${mechanism} needs the feed-log controller`);
    process.exit(3);
}
if (controller) {
    applyTrigger(controller, trigger);
    controller.setDefaultMode(mechanism === "log-forced" ? "log" : "auto");
    if (typeof controller.setWatermarkCache === "function") controller.setWatermarkCache(cache);
}

const app = express();
app.use(express.json({ limit: "10mb" }));
app.use(express.text({ limit: "10mb" }));
app.use("/jinaga", instance.handler);

let cpu0 = process.cpuUsage();
let t0 = performance.now();
app.post("/admin/reset", (_req, res) => {
    counters = { sessionQueries: 0, storeReads: 0, storeReadMs: 0, saves: 0, storeTuples: 0, notifyReads: 0 };
    pool = { read: blank(), write: blank(), notify: blank(), other: blank() };
    heldMax = held;
    cpu0 = process.cpuUsage();
    t0 = performance.now();
    loop.reset();
    res.json({ ok: true });
});
app.get("/admin/hwm", async (_req, res) => {
    const { Client } = require("pg");
    const c = new Client({ connectionString: APP_URI });
    await c.connect();
    const { rows } = await c.query("SELECT max(fact_id) AS m FROM public.fact");
    await c.end();
    res.json({ hwm: Number(rows[0].m) });
});
app.post("/admin/force", async (req, res) => {
    const feeds: { specification: any; start: any[] }[] = req.body.feeds;
    const began = performance.now();
    let ok = 0;
    for (const f of feeds) {
        if (await controller.force(f.specification, f.start, "log")) ok++;
    }
    res.json({ ok, ms: performance.now() - began });
});
app.post("/admin/trigger", (req, res) => {
    applyTrigger(controller, req.body);
    res.json(describeTrigger(controller));
});
app.post("/admin/sweep", async (_req, res) => {
    if (controller) await controller.sweep();
    res.json({ ok: true });
});
app.get("/admin/stats", (_req, res) => {
    server.getConnections((_e, sockets) => {
        const st = controller ? controller.stats() : null;
        const cpu = process.cpuUsage(cpu0);
        res.json({
            elapsedMs: performance.now() - t0,
            serverCpuS: (cpu.user + cpu.system) / 1e6,
            loopP99Ms: loop.percentile(99) / 1e6,
            sockets,
            counters,
            pool,
            connectionsHeld: held,
            connectionsHeldMax: heldMax,
            log: st && {
                readyInstances: st.readyInstances, logReads: st.logReads, fallbackReads: st.fallbackReads,
                cachedReads: st.cachedReads ?? 0, watermarkCache: st.watermarkCache ?? null,
                initializations: st.initializations, evictions: st.evictions,
                appendedTuples: st.appendedTuples, removedTuples: st.removedTuples,
                backfilledTuples: st.backfilledTuples, initMsTotal: st.initMsTotal,
                initConnectionMsTotal: st.initConnectionMsTotal ?? 0,
                probes: st.probes ?? 0, probesExceeded: st.probesExceeded ?? 0, probeMsTotal: st.probeMsTotal ?? 0,
                afterSaves: st.write?.saves, afterSaveMs: st.write?.totalMs,
                trigger: describeTrigger(controller),
                instances: st.instances,
            },
            mem: process.memoryUsage().rss,
        });
    });
});

const server = createServer(app);
server.keepAliveTimeout = 0;
server.headersTimeout = 0;
server.requestTimeout = 0;
server.listen(port, "127.0.0.1", () => console.log(`listening ${port} ${mechanism}`));
process.on("SIGTERM", async () => {
    server.close();
    await instance.close();
    process.exit(0);
});
