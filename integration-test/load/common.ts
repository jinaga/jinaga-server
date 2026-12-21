// Shared pieces of the feed load test: configuration, deterministic RNG, the
// blog model's facts as FactRecords, the feed shapes, and small statistics.
import { buildFeeds, computeHash, FactRecord, FactReference, Specification, SpecificationParser } from "jinaga";
import { existsSync, readdirSync, readFileSync } from "fs";

export const SCRATCH = process.env.LOAD_SCRATCH ?? "/tmp/claude-0/s/920025926980/scratchpad";
export const PGPORT = process.env.LOAD_PGPORT ?? "5432";
export const DB = process.env.LOAD_DB ?? "loadtest";
export const APP_URI = process.env.LOAD_APP_URI ?? `postgresql://dev:devpw@localhost:${PGPORT}/${DB}`;
export const ADMIN_URI = process.env.LOAD_ADMIN_URI ?? `postgresql://postgres@localhost:${PGPORT}/${DB}`;
export const PGDATA = process.env.LOAD_PGDATA ?? "/var/lib/postgresql/loadtest/data";
export const SEED_DIR = process.env.LOAD_SEED_DIR ?? `${SCRATCH}/loadseed`;
export const MANIFEST_PATH = `${SEED_DIR}/manifest.json`;
export const SCHEMA = "public";

// ---------------------------------------------------------------- RNG

/** mulberry32: small, fast, deterministic. */
export class Rng {
    private state: number;
    constructor(seed: number) { this.state = seed >>> 0; }
    next(): number {
        let t = (this.state = (this.state + 0x6D2B79F5) >>> 0);
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    int(n: number): number { return Math.floor(this.next() * n); }
    pick<T>(xs: T[]): T { return xs[this.int(xs.length)]; }
    exp(mean: number): number { return -Math.log(1 - this.next()) * mean; }
    /** Geometric count with the given mean (0, 1, 2, ...). */
    geometric(mean: number): number {
        const p = 1 / (1 + mean);
        return Math.floor(Math.log(1 - this.next()) / Math.log(1 - p));
    }
}

/** Sampler over indices 0..n-1 with weight 1/(i+1)^s. */
export class Zipf {
    private cdf: number[] = [];
    constructor(n: number, s: number) {
        let sum = 0;
        for (let i = 0; i < n; i++) { sum += 1 / Math.pow(i + 1, s); this.cdf.push(sum); }
        this.cdf = this.cdf.map(c => c / sum);
    }
    weight(i: number): number { return this.cdf[i] - (i > 0 ? this.cdf[i - 1] : 0); }
    sample(rng: Rng): number {
        const u = rng.next();
        let lo = 0, hi = this.cdf.length - 1;
        while (lo < hi) { const mid = (lo + hi) >> 1; if (this.cdf[mid] < u) lo = mid + 1; else hi = mid; }
        return lo;
    }
}

// ---------------------------------------------------------------- Facts

export function fact(type: string, fields: {}, predecessors: FactRecord["predecessors"]): FactRecord {
    return { type, hash: computeHash(fields, predecessors), fields, predecessors };
}
export const ref = (f: { type: string, hash: string }): FactReference => ({ type: f.type, hash: f.hash });

export const T = {
    user: "Jinaga.User",
    site: "Blog.Site",
    post: "Blog.Post",
    title: "Blog.Post.Title",
    postDeleted: "Blog.Post.Deleted",
    // Not in test/models/blog.ts; a comment is the natural high-volume child of
    // a post, so the load model adds it.
    comment: "Blog.Post.Comment",
} as const;

export const mk = {
    user: (publicKey: string) => fact(T.user, { publicKey }, {}),
    site: (creator: FactReference, domain: string) => fact(T.site, { domain }, { creator }),
    post: (site: FactReference, createdAt: string) => fact(T.post, { createdAt }, { site }),
    title: (post: FactReference, value: string, prior: FactReference[]) => fact(T.title, { value }, { post, prior }),
    comment: (post: FactReference, author: FactReference, text: string, createdAt: string) =>
        fact(T.comment, { text, createdAt }, { post, author }),
    postDeleted: (post: FactReference) => fact(T.postDeleted, {}, { post }),
};

// ---------------------------------------------------------------- Shapes

function parse(input: string): Specification {
    const p = new SpecificationParser(input);
    p.skipWhitespace();
    return p.parseSpecification();
}

export type ShapeName = "sitePosts" | "postComments" | "siteLivePosts";

export interface Shape {
    name: ShapeName;
    givenType: string;
    specification: Specification;
    /** The feeds a client of this specification reads, from buildFeeds. */
    feeds: Specification[];
    negative: boolean;
}

function shape(name: ShapeName, givenType: string, negative: boolean, text: string): Shape {
    const specification = parse(text);
    return { name, givenType, specification, feeds: buildFeeds(specification), negative };
}

export const SHAPES: Record<ShapeName, Shape> = {
    // Positive: posts of a site.
    sitePosts: shape("sitePosts", T.site, false,
        `(site: Blog.Site) { post: Blog.Post [ post->site: Blog.Site = site ] } => post`),
    // Positive: comments of a post.
    postComments: shape("postComments", T.post, false,
        `(post: Blog.Post) { c: Blog.Post.Comment [ c->post: Blog.Post = post ] } => c`),
    // One negative existential: posts of a site that are not deleted.
    // buildFeeds gives two feeds: the deletions, and the posts with the !E.
    siteLivePosts: shape("siteLivePosts", T.site, true,
        `(site: Blog.Site) { post: Blog.Post [ post->site: Blog.Site = site !E { d: Blog.Post.Deleted [ d->post: Blog.Post = post ] } ] } => post`),
};

// ---------------------------------------------------------------- Manifest

export interface SiteEntry { hash: string; postCount: number; posts: number[]; }
export interface PostEntry { hash: string; site: number; deleted: boolean; comments: number; lastTitle: string | null; }
export interface Manifest {
    seed: number;
    users: string[];          // Jinaga.User hashes
    sites: SiteEntry[];
    posts: PostEntry[];
    factCount: number;
    seedSeconds: number;
}

export function loadManifest(): Manifest {
    if (!existsSync(MANIFEST_PATH)) {
        throw new Error(`No seed manifest at ${MANIFEST_PATH}; run seed.ts first.`);
    }
    return JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
}

// ---------------------------------------------------------------- Stats

export function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return NaN;
    const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p / 100 * sorted.length) - 1));
    return sorted[i];
}

export function latencySummary(xs: number[]) {
    const s = Float64Array.from(xs).sort();
    const arr = Array.from(s);
    const mean = arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : NaN;
    return {
        n: arr.length,
        mean,
        p50: percentile(arr, 50),
        p95: percentile(arr, 95),
        p99: percentile(arr, 99),
        max: arr.length ? arr[arr.length - 1] : NaN,
        sum: arr.reduce((a, b) => a + b, 0),
    };
}

export const round = (x: number, d = 3) => Number.isFinite(x) ? Math.round(x * 10 ** d) / 10 ** d : "";

export function sleep(ms: number) { return new Promise<void>(r => setTimeout(r, ms)); }

// ---------------------------------------------------------------- Probes

const CLK_TCK = 100; // getconf CLK_TCK on Linux x86_64

/** CPU seconds of the postmaster, its live children, and its reaped children. */
export function postgresCpuSeconds(): number {
    const pid = Number(readFileSync(`${PGDATA}/postmaster.pid`, "utf8").split("\n")[0]);
    const statOf = (p: number | string) => {
        const s = readFileSync(`/proc/${p}/stat`, "utf8");
        return s.slice(s.lastIndexOf(")") + 2).split(" "); // fields from #3 (state)
    };
    // after ")": [0]=state [1]=ppid ... utime=#14 -> [11], stime [12], cutime [13], cstime [14]
    const pm = statOf(pid);
    let ticks = Number(pm[11]) + Number(pm[12]) + Number(pm[13]) + Number(pm[14]);
    for (const d of readdirSync("/proc")) {
        if (!/^\d+$/.test(d)) continue;
        try {
            const f = statOf(d);
            if (Number(f[1]) === pid) ticks += Number(f[11]) + Number(f[12]);
        } catch { /* exited */ }
    }
    return ticks / CLK_TCK;
}
