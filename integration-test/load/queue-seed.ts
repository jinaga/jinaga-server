// Adds work queues to the restored blog seed: for each history size, queues
// whose every item is completed (so the open-work feed is empty while its
// history grows). Items and completions of all queues interleave on one
// timeline; a completion follows its item by a few items of the same queue.
//
//   npx ts-node --transpile-only queue-seed.ts --sizes 100x10,1000x5,10000x2,50000x2
//
// Normally run by queue-seed.sh, which then templates the database.
import { FactEnvelope, FactRecord } from "jinaga";
import { writeFileSync } from "fs";
import { Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { APP_URI, ref, Rng, SCHEMA } from "./common";
import { mq, QUEUE_MANIFEST, QueueEntry } from "./queue";

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const sizes = arg("sizes", "100x10,1000x5,10000x2,50000x2").split(",").map(s => s.split("x").map(Number));

async function main() {
    const rng = new Rng(7);
    const queues: { record: FactRecord; size: number; made: number; open: FactRecord[] }[] = [];
    for (const [size, count] of sizes) {
        for (let i = 0; i < count; i++) {
            queues.push({ record: mq.queue(`q${size}-${i}`), size, made: 0, open: [] });
        }
    }
    const pool = new Pool({ connectionString: APP_URI, max: 4 });
    const store = new PostgresStore(pool, SCHEMA);
    await store.save(queues.map(q => ({ fact: q.record, signatures: [] })));
    let batch: FactEnvelope[] = [];
    let n = 0, t = 0;
    const flush = async () => { if (batch.length) { await store.save(batch); n += batch.length; batch = []; } };
    // Weighted round robin: a queue is picked in proportion to the work it has left.
    let remaining = queues.reduce((a, q) => a + 2 * q.size, 0);
    while (remaining > 0) {
        let u = rng.next() * remaining, q = queues[0];
        for (const c of queues) { const left = 2 * c.size - 2 * c.made + c.open.length; u -= left; if (u <= 0) { q = c; break; } }
        if (q.made < q.size && (q.open.length < 3 || rng.next() < 0.5)) {
            const item = mq.item(ref(q.record), `t${t++}`);
            batch.push({ fact: item, signatures: [] });
            q.open.push(item);
            q.made++;
            remaining -= 1;
        } else if (q.open.length > 0) {
            batch.push({ fact: mq.completion(ref(q.open.shift()!)), signatures: [] });
            remaining -= 1;
        }
        remaining = queues.reduce((a, c) => a + 2 * (c.size - c.made) + c.open.length, 0);
        if (batch.length >= 2000) { await flush(); if (n % 20000 < 2000) console.log(`${n} facts`); }
    }
    await flush();
    const manifest: QueueEntry[] = queues.map(q => ({ hash: q.record.hash, size: q.size }));
    writeFileSync(QUEUE_MANIFEST, JSON.stringify(manifest));
    console.log(`saved ${n} facts in ${queues.length} queues`);
    await pool.end();
}
main().catch(e => { console.error(e); process.exit(1); });
