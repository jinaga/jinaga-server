// Deterministic seed of ~100k blog facts, saved through PostgresStore.save
// (the server's real save path, without signing or authorization).
//
//   npx ts-node --transpile-only seed.ts [--seed 42] [--posts 20000] [--sites 300]
//
// Normally run by seed.sh, which also dumps and templates the result.
import { FactEnvelope, FactRecord } from "jinaga";
import { mkdirSync, writeFileSync } from "fs";
import { Pool } from "pg";
import { PostgresStore } from "../../src/postgres/postgres-store";
import { APP_URI, Manifest, MANIFEST_PATH, mk, PostEntry, ref, Rng, SCHEMA, SEED_DIR, SiteEntry, Zipf } from "./common";

function arg(name: string, def: number): number {
    const i = process.argv.indexOf(`--${name}`);
    return i >= 0 ? Number(process.argv[i + 1]) : def;
}

const SEED = arg("seed", 42);
const USERS = arg("users", 100);
const SITES = arg("sites", 300);
const POSTS = arg("posts", 20000);
const COMMENTS_PER_POST = arg("comments-per-post", 2.33);
const DELETE_FRACTION = arg("delete-fraction", 0.10);
const BATCH = arg("batch", 1000);

async function main() {
    const rng = new Rng(SEED);
    const users = Array.from({ length: USERS }, (_, i) => mk.user(`load-user-${i}`));
    const sites = Array.from({ length: SITES }, (_, i) => mk.site(ref(users[i % USERS]), `site${i}.example.com`));
    const siteZipf = new Zipf(SITES, 1.0);
    const base = Date.UTC(2025, 0, 1);

    // Each fact gets a time on one timeline so saves interleave across sites
    // and posts, as a real history would; children always come after parents.
    type Ev = { t: number, seq: number, record: FactRecord };
    const events: Ev[] = [];
    let seq = 0;
    const siteEntries: SiteEntry[] = sites.map(s => ({ hash: s.hash, postCount: 0, posts: [] }));
    const postEntries: PostEntry[] = [];

    for (let p = 0; p < POSTS; p++) {
        const siteIndex = siteZipf.sample(rng);
        const t = p;
        const post = mk.post(ref(sites[siteIndex]), new Date(base + p * 60000).toISOString());
        events.push({ t, seq: seq++, record: post });
        siteEntries[siteIndex].postCount++;
        siteEntries[siteIndex].posts.push(p);

        const titleCount = 1 + (rng.next() < 0.4 ? 1 : 0) + (rng.next() < 0.15 ? 1 : 0);
        let tt = t, prior: FactRecord | null = null;
        for (let k = 0; k < titleCount; k++) {
            tt += 0.01 + rng.exp(50);
            const title = mk.title(ref(post), `Title ${p}.${k}`, prior ? [ref(prior)] : []);
            events.push({ t: tt, seq: seq++, record: title });
            prior = title;
        }
        const commentCount = rng.geometric(COMMENTS_PER_POST);
        for (let k = 0; k < commentCount; k++) {
            const author = users[rng.int(USERS)];
            const comment = mk.comment(ref(post), ref(author), `comment ${p}.${k}`,
                new Date(base + p * 60000 + (k + 1) * 1000).toISOString());
            events.push({ t: t + 0.01 + rng.exp(300), seq: seq++, record: comment });
        }
        const deleted = rng.next() < DELETE_FRACTION;
        if (deleted) {
            events.push({ t: t + 0.01 + rng.exp(500), seq: seq++, record: mk.postDeleted(ref(post)) });
        }
        postEntries.push({ hash: post.hash, site: siteIndex, deleted, comments: commentCount, lastTitle: prior!.hash });
    }
    events.sort((a, b) => a.t - b.t || a.seq - b.seq);

    const ordered: FactRecord[] = [...users, ...sites, ...events.map(e => e.record)];
    console.log(`generated ${ordered.length} facts: ${USERS} users, ${SITES} sites, ${POSTS} posts, ` +
        `${events.filter(e => e.record.type === "Blog.Post.Title").length} titles, ` +
        `${events.filter(e => e.record.type === "Blog.Post.Comment").length} comments, ` +
        `${events.filter(e => e.record.type === "Blog.Post.Deleted").length} deletions`);

    const pool = new Pool({ connectionString: APP_URI, max: 4 });
    const store = new PostgresStore(pool, SCHEMA);
    const started = Date.now();
    let saved = 0;
    for (let i = 0; i < ordered.length; i += BATCH) {
        const batch: FactEnvelope[] = ordered.slice(i, i + BATCH).map(fact => ({ fact, signatures: [] }));
        saved += (await store.save(batch)).length;
        if ((i / BATCH) % 10 === 0) process.stdout.write(`\r${i + batch.length}/${ordered.length}`);
    }
    const seedSeconds = (Date.now() - started) / 1000;
    console.log(`\nsaved ${saved} new facts in ${seedSeconds.toFixed(1)} s ` +
        `(${(saved / seedSeconds).toFixed(0)} facts/s, batches of ${BATCH})`);
    await pool.end();

    const manifest: Manifest = {
        seed: SEED,
        users: users.map(u => u.hash),
        sites: siteEntries,
        posts: postEntries,
        factCount: ordered.length,
        seedSeconds,
    };
    mkdirSync(SEED_DIR, { recursive: true });
    writeFileSync(MANIFEST_PATH, JSON.stringify(manifest));
    console.log(`manifest: ${MANIFEST_PATH}`);
}

main().catch(e => { console.error(e); process.exit(1); });
