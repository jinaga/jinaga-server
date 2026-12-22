// What the feed log's listener and heartbeat cost Postgres, per process.
//
// One process, one store. With a log mechanism it pins n instances of
// sitePosts (n >= 1 starts the listener, which then sends `SELECT 1` every
// heartbeatMs); with fallback there is no listener. Then, for each phase,
// it measures over a window: Postgres CPU of the whole cluster (/proc), CPU
// of the listening backend alone, client backends connected, and the
// heartbeat's statements in pg_stat_statements.
//
//   idle  - nothing else runs
//   load  - one writer saves posts to the pinned sites at --rate per second
//           (each append NOTIFYs; the listener receives each one)
//
//   npx ts-node --transpile-only heartbeat.ts --mechanism log --cache 1 --window 60
//   npx ts-node --transpile-only heartbeat.ts --mechanism fallback
import { readFileSync, appendFileSync, existsSync, mkdirSync } from "fs";
import { performance } from "perf_hooks";
import { Client, Pool } from "pg";
import { ADMIN_URI, APP_URI, loadManifest, mk, postgresCpuSeconds, round, SHAPES, sleep, T } from "./common";
import { createMechanism, MechanismName } from "./mechanism";

function opt(name: string, def: string): string {
    const i = process.argv.indexOf(name);
    return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1] : def;
}
const O = {
    mechanism: opt("--mechanism", "log") as MechanismName,
    cache: opt("--cache", "1") !== "0",
    pinned: Number(opt("--pinned", "10")),
    window: Number(opt("--window", "60")),
    rate: Number(opt("--rate", "20")),
    heartbeatMs: Number(opt("--heartbeat-ms", "0")),
    rep: Number(opt("--rep", "1")),
    out: opt("--out", `${__dirname}/results`),
};

function pidCpu(pids: number[]): number {
    let t = 0;
    for (const pid of pids) {
        try {
            const f = readFileSync(`/proc/${pid}/stat`, "utf8");
            const rest = f.slice(f.lastIndexOf(")") + 2).split(" ");
            t += Number(rest[11]) + Number(rest[12]);
        } catch { /* gone */ }
    }
    return t / 100;
}

async function main() {
    const manifest = loadManifest();
    const pool = new Pool({ connectionString: APP_URI, max: 4, idleTimeoutMillis: 0 });
    const admin = new Client({ connectionString: ADMIN_URI });
    await admin.connect();
    const mech = createMechanism(pool, O.mechanism === "fallback" ? "fallback" : "log-forced");
    const controller: any = (mech.store as any).feedLogController;
    if (controller) controller.setWatermarkCache(O.cache, O.heartbeatMs > 0 ? { heartbeatMs: O.heartbeatMs, maxSilenceMs: O.heartbeatMs * 5 } : undefined);
    const sites = manifest.sites.map((s, i) => i).sort((a, b) => manifest.sites[b].postCount - manifest.sites[a].postCount).slice(0, O.pinned);
    const shape = SHAPES.sitePosts;
    for (const s of sites) {
        const start = [{ type: T.site, hash: manifest.sites[s].hash }];
        await mech.force(shape.feeds[0], start, "log");
        await mech.store.feed(shape.feeds[0], start, "");      // a read, so the cache has an entry
    }
    await sleep(3000);   // listener connected, heartbeat running

    const { rows: lr } = await admin.query(`SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND (query ILIKE 'LISTEN%' OR query = 'SELECT 1')`);
    const listeners = lr.map(r => Number(r.pid));

    let counter = 0;
    for (const phase of ["idle", "load"]) {
        let stop = false;
        let writes = 0;
        const writer = phase === "load" ? (async () => {
            const period = 1000 / O.rate;
            let next = performance.now();
            while (!stop) {
                const s = sites[counter % sites.length];
                const post = mk.post({ type: T.site, hash: manifest.sites[s].hash }, new Date(Date.now() + counter++).toISOString());
                await mech.store.save([{ fact: post, signatures: [] }]);
                writes++;
                next += period;
                const wait = next - performance.now();
                if (wait > 0) await sleep(wait);
            }
        })() : Promise.resolve();
        await sleep(1000);
        await admin.query("SELECT pg_stat_statements_reset()");
        writes = 0;
        const { rows: conns } = await admin.query(`SELECT count(*) AS n FROM pg_stat_activity
            WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()`);
        const pg0 = postgresCpuSeconds(), l0 = pidCpu(listeners), t0 = performance.now();
        await sleep(O.window * 1000);
        const pg = postgresCpuSeconds() - pg0, l = pidCpu(listeners) - l0, el = (performance.now() - t0) / 1000;
        const w = writes;
        stop = true;
        await writer;
        const { rows: hb } = await admin.query(`SELECT coalesce(sum(calls), 0) AS calls, coalesce(sum(total_exec_time), 0) AS ms
            FROM pg_stat_statements s JOIN pg_database d ON d.oid = s.dbid
            WHERE d.datname = current_database() AND s.query = 'SELECT 1'`);
        const row = {
            at: new Date().toISOString(), rep: O.rep, mechanism: O.mechanism, cache: O.mechanism === "fallback" ? "" : O.cache ? 1 : 0,
            heartbeat_ms: O.mechanism === "fallback" ? "" : (controller?.watermarks?.timing?.heartbeatMs ?? O.heartbeatMs) || 1000,
            pinned: O.mechanism === "fallback" ? 0 : sites.length, phase, window_s: round(el, 1), writes: w, writes_per_s: round(w / el, 2),
            client_backends: Number(conns[0].n), listeners: listeners.length,
            pg_cpu_ms_per_s: round(pg * 1000 / el, 3), pg_cpu_ms_per_write: w ? round(pg * 1000 / w, 3) : "",
            listener_cpu_ms_per_s: round(l * 1000 / el, 3), listener_cpu_ms_per_write: w ? round(l * 1000 / w, 4) : "",
            heartbeat_calls: Number(hb[0].calls), heartbeat_exec_ms: round(Number(hb[0].ms), 2),
        };
        console.log(JSON.stringify(row));
        mkdirSync(O.out, { recursive: true });
        const path = `${O.out}/heartbeat.csv`;
        if (!existsSync(path)) appendFileSync(path, Object.keys(row).join(",") + "\n");
        appendFileSync(path, Object.values(row).join(",") + "\n");
    }
    await controller?.close?.();
    await pool.end();
    await admin.end();
}
main().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
