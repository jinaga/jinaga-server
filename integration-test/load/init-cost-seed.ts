// Adds the feed instances of the init-cost study to the restored blog seed:
// queues whose every item is completed (the completions feed returns every
// item, the open feed none of them), queues whose items are all open (the
// reverse), large sites (posts with 10% deleted) and posts with many
// comments. Each instance's facts are written in its own order (a completion
// a few items after its item, a deletion after its post) and the instances
// interleave on one timeline, weighted by what each has left, so every
// feed's tuples are scattered through fact-id order among the blog seed's.
//
//   npx ts-node --transpile-only init-cost-seed.ts
//
// Normally run by init-cost-seed.sh, which then templates the database. The
// instances it made are in <seed dir>/init-cost-manifest.json.
import { FactEnvelope, FactRecord } from "jinaga";
import { writeFileSync } from "fs";
import { Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { APP_URI, loadManifest, mk, ref, Rng, SCHEMA, SEED_DIR } from "./common";
import { mq } from "./queue";

const arg = (n: string, d: string) => { const i = process.argv.indexOf(`--${n}`); return i >= 0 ? process.argv[i + 1] : d; };
const done = arg("done", "100,100,1000,1000,10000,10000,50000,100000").split(",").map(Number);
const open = arg("open", "1000,10000,50000").split(",").map(Number);
const sites = arg("sites", "10000,50000").split(",").map(Number);
const commented = arg("comments", "1000,10000").split(",").map(Number);

export const INIT_COST_MANIFEST = `${SEED_DIR}/init-cost-manifest.json`;
export interface InitCostEntry { kind: "queue-done" | "queue-open" | "site" | "post"; hash: string; size: number; }

async function main() {
    const rng = new Rng(11);
    const users = loadManifest().users;
    const creator = { type: "Jinaga.User", hash: users[0] };
    const roots: FactRecord[] = [];
    const entries: InitCostEntry[] = [];
    const lists: FactRecord[][] = [];

    done.forEach((size, n) => {
        const q = mq.queue(`ic-done-${size}-${n}`);
        roots.push(q); entries.push({ kind: "queue-done", hash: q.hash, size });
        const list: FactRecord[] = [], pending: FactRecord[] = [];
        for (let i = 0; i < size; i++) {
            const item = mq.item(ref(q), `ic${n}-${i}`);
            list.push(item); pending.push(item);
            while (pending.length > 3 || (pending.length > 0 && rng.next() < 0.5)) list.push(mq.completion(ref(pending.shift()!)));
        }
        pending.forEach(item => list.push(mq.completion(ref(item))));
        lists.push(list);
    });
    open.forEach((size, n) => {
        const q = mq.queue(`ic-open-${size}-${n}`);
        roots.push(q); entries.push({ kind: "queue-open", hash: q.hash, size });
        lists.push(Array.from({ length: size }, (_, i) => mq.item(ref(q), `io${n}-${i}`)));
    });
    sites.forEach((size, n) => {
        const site = mk.site(creator, `ic-site-${size}-${n}.example`);
        roots.push(site); entries.push({ kind: "site", hash: site.hash, size });
        const list: FactRecord[] = [];
        for (let i = 0; i < size; i++) {
            const post = mk.post(ref(site), `ic-site${n}-${i}`);
            list.push(post);
            if (rng.next() < 0.1) list.push(mk.postDeleted(ref(post)));
        }
        lists.push(list);
    });
    commented.forEach((size, n) => {
        const site = mk.site(creator, `ic-comments-${size}-${n}.example`);
        const post = mk.post(ref(site), `ic-commented-${n}`);
        roots.push(site, post); entries.push({ kind: "post", hash: post.hash, size });
        lists.push(Array.from({ length: size }, (_, i) =>
            mk.comment(ref(post), { type: "Jinaga.User", hash: users[i % users.length] }, `c${i}`, `ic-c${n}-${i}`)));
    });

    const pool = new Pool({ connectionString: APP_URI, max: 4 });
    const store = new PostgresStore(pool, SCHEMA);
    await store.save(roots.map(fact => ({ fact, signatures: [] })));
    const at = lists.map(() => 0);
    let remaining = lists.reduce((a, l) => a + l.length, 0), n = 0;
    let batch: FactEnvelope[] = [];
    while (remaining > 0) {
        let u = rng.next() * remaining, k = 0;
        for (; k < lists.length; k++) { u -= lists[k].length - at[k]; if (u <= 0) break; }
        k = Math.min(k, lists.length - 1);
        while (at[k] >= lists[k].length) k = (k + 1) % lists.length;
        batch.push({ fact: lists[k][at[k]++], signatures: [] });
        remaining--;
        if (batch.length >= 2000) {
            await store.save(batch); n += batch.length; batch = [];
            if (n % 50000 < 2000) console.log(`${n} facts`);
        }
    }
    if (batch.length) { await store.save(batch); n += batch.length; }
    writeFileSync(INIT_COST_MANIFEST, JSON.stringify(entries));
    console.log(`saved ${n + roots.length} facts in ${entries.length} instances`);
    await pool.end();
}
if (require.main === module) main().catch(e => { console.error(e); process.exit(1); });
