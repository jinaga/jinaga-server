const { Pool } = require('pg');
const { buildFeeds, dehydrateFact, dehydrateReference } = require('jinaga');
const { PostgresStore } = require('./jinaga-server');
const { parseSpecification, recordingPool } = require('./test-helpers');

// Issue #326. `PostgresStore.feed` answered a page with no tuples by returning
// the bookmark it was given. A reader of a feed that matches nothing therefore
// kept the empty bookmark, so #206's bound never applied and every later read
// walked the whole feed. An empty feed is the normal state of a queue, so most
// of a worker's feeds were re-read from the start on every refresh.
//
// The store now answers an empty page at its high-water mark: the largest
// `fact_id` a reader can see. A tuple that does not exist now can come to
// exist only through a later save, which receives a larger id, and in a feed
// every fact that can make a tuple appear is an output, so its id lands in
// that tuple's bookmark. The tuple therefore still sorts past the mark.
//
// That holds only while every given is already stored. A given is not an
// output either, so a given that arrives after the read can complete a tuple
// made only of facts already below the mark, and a reader holding the mark
// would skip it. The store therefore offers the mark only when every given
// was stored when it read the mark.
//
// Everything here needs a database. The mark comes from the `fact` table, the
// claim that no tuple is skipped is about the ids a real save assigns, and the
// bound of #206 shows up in the statement the store sends.
const { compareBookmarkPositions, parseBookmarkPositions } =
    require('./jinaga-server/dist/util/bookmark');

jest.setTimeout(120000);

const host = "db";
// const host = "localhost";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

// Each run uses its own type names, so one run's facts are not another's.
const suffix = Math.random().toString(36).slice(2, 10);
const siteType = `HW${suffix}.Site`;
const postType = `HW${suffix}.Post`;
const titleType = `HW${suffix}.Post.Title`;
const postDeletedType = `HW${suffix}.Post.Deleted`;
// Two facts the blog model of `feed-bookmark-index.test.js` does not need, for
// the two shapes the predicate refuses: a verification of a site, which a
// positive condition on a given can ask for, and an undeletion of a post,
// which is the restoring fact of a negation nested inside a negation.
const siteVerifiedType = `HW${suffix}.Site.Verified`;
const postRestoredType = `HW${suffix}.Post.Restored`;

// The blog model of test/models/blog.ts: a site, its posts, each post's titles
// chained through `prior`, and a deletion fact for a post.
function site(domain) {
    return { type: siteType, domain };
}

function post(siteFact, createdAt) {
    return { type: postType, site: siteFact, createdAt };
}

function title(postFact, value, prior) {
    return { type: titleType, post: postFact, value, prior };
}

function postDeleted(postFact) {
    return { type: postDeletedType, post: postFact };
}

function siteVerified(siteFact) {
    return { type: siteVerifiedType, site: siteFact };
}

function postRestored(deletedFact) {
    return { type: postRestoredType, deleted: deletedFact };
}

function envelopesOf(facts) {
    // One envelope per fact record, unsigned. The feed query reads `fact` and
    // `edge`, neither of which carries a signature.
    const records = [];
    for (const fact of facts) {
        for (const record of dehydrateFact(fact)) {
            if (!records.some(r => r.type === record.type && r.hash === record.hash)) {
                records.push(record);
            }
        }
    }
    return records.map(fact => ({ fact, signatures: [] }));
}

// The same specifications `feed-bookmark-index.test.js` pages, restated from
// the blog model rather than shared, as that file restates them too. Between
// them they cover a feed with one output fact, feeds with two and three, a feed
// carrying a negative existential condition, and a feed carrying a positive
// one. `given` names which seed fact the specification is read from, since the
// last one is read from a title rather than from the site.
const specifications = {
    "posts of a site": {
        given: "site",
        text: `
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
            ]
        }`},
    "posts and their titles": {
        given: "site",
        text: `
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
            ]
            title: ${titleType} [
                title->post: ${postType} = post
            ]
        }`},
    "titles superseded by a later title": {
        given: "site",
        text: `
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
            ]
            title: ${titleType} [
                title->post: ${postType} = post
            ]
            next: ${titleType} [
                next->prior: ${titleType} = title
            ]
        }`},
    "current titles of posts that are not deleted": {
        given: "site",
        text: `
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
                !E {
                    deleted: ${postDeletedType} [
                        deleted->post: ${postType} = post
                    ]
                }
            ]
            title: ${titleType} [
                title->post: ${postType} = post
                !E {
                    next: ${titleType} [
                        next->prior: ${titleType} = title
                    ]
                }
            ]
        }`},
    "posts that have a title": {
        given: "site",
        text: `
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
                E {
                    title: ${titleType} [
                        title->post: ${postType} = post
                    ]
                }
            ]
        }`},
    "the post of a title, and that post's titles": {
        given: "title",
        text: `
        (title: ${titleType}) {
            post: ${postType} [
                post = title->post: ${postType}
            ]
            other: ${titleType} [
                other->post: ${postType} = post
            ]
        }`}
};

const pool = new Pool({ connectionString });

// The store reads through a pool that records the statements each client is
// sent, so a test can read the statement the store built rather than infer it
// from the rows that came back. #325 introduced the helper for the same
// purpose.
const recording = recordingPool(pool);

let store;

// The largest `fact_id` a reader can see, read the same way the store reads it.
async function highWaterMark() {
    const { rows } = await pool.query('SELECT max(fact_id) AS high_water_mark FROM public.fact');
    return Number(rows[0].high_water_mark);
}

// Asserts that a bookmark names the mark the store read, pinned from both
// sides. Another test file saving to the same schema at the same time moves the
// mark, so the one the store saw lies between the mark read before the call and
// the mark read after it. With nothing else saving the two are equal and this
// pins the value exactly.
function expectMarkBetween(bookmark, before, after) {
    expect({ bookmark, within: /^\d+$/.test(bookmark)
        && Number(bookmark) >= before && Number(bookmark) <= after })
        .toEqual({ bookmark, within: true });
}

// The feed statements among the ones recorded since the last reset: the only
// ones that project a bookmark.
function recordedFeedStatements() {
    return recording.sessions
        .reduce((all, session) => all.concat(session), [])
        .filter(sql => sql.includes('as bookmark'));
}

function signature(tuple) {
    return tuple.facts.map(fact => `${fact.type}:${fact.hash}`).join('|');
}

// Criterion 4, asserted on every read this file makes: a returned bookmark
// never names a position before the one it was given.
async function read(feed, start, bookmark) {
    const result = await store.feed(feed, start, bookmark);
    expect({
        bookmark,
        returned: result.bookmark,
        order: compareBookmarkPositions(
            parseBookmarkPositions(result.bookmark),
            parseBookmarkPositions(bookmark)) >= 0
    }).toEqual({ bookmark, returned: result.bookmark, order: true });
    return result;
}

// Pages from `bookmark` until a page comes back with no tuples, taking the
// bookmark the store returns each time. Returns the tuples received and the
// bookmark of the empty page, which is what a caught-up reader holds.
async function readToEnd(feed, start, bookmark) {
    const tuples = [];
    let current = bookmark;
    for (let page = 0; page < 1000; page++) {
        const result = await read(feed, start, current);
        current = result.bookmark;
        if (result.tuples.length === 0) {
            return { tuples, bookmark: current };
        }
        tuples.push(...result.tuples);
    }
    throw new Error('Feed did not drain within 1000 pages');
}

// The saves criterion 6 alternates its reads with. Each batch adds a post, two
// of its titles chained through `prior`, and for one post its deletion. Every
// fact that excludes a tuple is saved in the same batch as the facts it
// excludes, so no later batch ever takes a tuple away from a feed: each one
// only adds. That is what makes "the same set" the right comparison, and it
// still exercises a feed whose negative condition has a deciding fact.
function monotoneBatches(siteFact) {
    const batches = [];
    const titles = [];
    for (let p = 0; p < 4; p++) {
        const newPost = post(siteFact, new Date(2026, 0, p + 1).toISOString());
        const first = title(newPost, `post ${p} title 1`, []);
        const second = title(newPost, `post ${p} title 2`, [first]);
        titles.push(first, second);
        const batch = [newPost, first, second];
        if (p === 2) {
            batch.push(postDeleted(newPost));
        }
        batches.push(batch);
    }
    return { batches, titles };
}

describe("Feed high-water mark (issue #326)", () => {
    beforeAll(async () => {
        store = new PostgresStore(recording, 'public');
        // A baseline save, so the store holds facts and has a high-water mark
        // whatever else the database has in it.
        const baseline = site(`baseline.${suffix}.example.com`);
        await store.save(envelopesOf([baseline, post(baseline, "2026-01-01T00:00:00.000Z")]));
    });

    afterAll(async () => {
        await pool.end();
    });

    function feedOf(name, index = 0) {
        const specification = parseSpecification(specifications[name].text).specification;
        return buildFeeds(specification)[index];
    }

    it("answers an empty page at the high-water mark, and bounds the next read by it", async () => {
        // Acceptance criteria 1 and 2. The site is stored and has no posts, so
        // the feed has no tuples. Before this change the reader kept the empty
        // bookmark and its next read was sent unbounded.
        //
        // The site is saved before the read because criterion 9 puts a given
        // that is not stored on the other side of the line: there the store
        // returns the bookmark it was given, and the test below is what holds
        // that case.
        const emptySite = site(`empty.${suffix}.example.com`);
        await store.save(envelopesOf([emptySite]));
        const start = [dehydrateReference(emptySite)];
        const feed = feedOf("posts of a site");

        const before = await highWaterMark();
        const first = await read(feed, start, '');
        const after = await highWaterMark();
        expect(first.tuples).toEqual([]);
        expect(first.bookmark).not.toEqual('');
        expectMarkBetween(first.bookmark, before, after);

        // A fact that completes a tuple of the feed, saved after the mark.
        const newPost = post(emptySite, "2026-03-01T00:00:00.000Z");
        await store.save(envelopesOf([newPost]));

        recording.reset();
        const second = await read(feed, start, first.bookmark);
        expect(second.tuples.map(signature))
            .toEqual([signature({ facts: [dehydrateReference(newPost)] })]);

        // Criterion 2: that read was sent in the bounded form of #206. The
        // bound is stated on the bookmark the statement carries, which is the
        // one the empty page returned.
        const sent = recordedFeedStatements();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatch(/_fact_id >= \$\d+/);
    });

    it("answers a caught-up reader at the high-water mark when unrelated facts arrive", async () => {
        // Acceptance criterion 3. The reader is caught up on a feed that does
        // have tuples, and the facts saved after its last tuple belong to
        // another site, so they complete no tuple of this feed. Before this
        // change the reader kept the bookmark of its last tuple, however old.
        const seedSite = site(`caughtup.${suffix}.example.com`);
        const start = [dehydrateReference(seedSite)];
        const feed = feedOf("posts of a site");
        await store.save(envelopesOf([
            seedSite,
            post(seedSite, "2026-04-01T00:00:00.000Z"),
            post(seedSite, "2026-04-02T00:00:00.000Z")
        ]));

        // Page while pages come back with tuples, keeping the bookmark of the
        // last tuple rather than of an empty page.
        let caughtUp = '';
        let received = [];
        for (let page = 0; page < 1000; page++) {
            const result = await read(feed, start, caughtUp);
            if (result.tuples.length === 0) {
                break;
            }
            received = received.concat(result.tuples);
            caughtUp = result.bookmark;
        }
        expect(received).toHaveLength(2);

        const otherSite = site(`unrelated.${suffix}.example.com`);
        await store.save(envelopesOf([otherSite, post(otherSite, "2026-04-03T00:00:00.000Z")]));
        const before = await highWaterMark();
        expect(before).toBeGreaterThan(Number(caughtUp.split('.')[0]));

        const empty = await read(feed, start, caughtUp);
        const after = await highWaterMark();
        expect(empty.tuples).toEqual([]);
        expectMarkBetween(empty.bookmark, before, after);

        recording.reset();
        await read(feed, start, empty.bookmark);
        const sent = recordedFeedStatements();
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatch(/_fact_id >= \$\d+/);
    });

    it("returns the given bookmark for a specification with a positive existential condition", async () => {
        // Acceptance criterion 5. `buildFeeds` leaves no positive existential
        // in a feed: it joins the condition's matches in, so the fact that
        // satisfies the condition becomes an output and lands in the tuple's
        // bookmark. A specification handed straight to the store can still
        // carry one, and then a title arriving makes a post's tuple appear
        // while the bookmark names only the post. The mark is not a safe
        // answer there, so the store returns what it was given.
        const specification =
            parseSpecification(specifications["posts that have a title"].text).specification;
        const emptySite = site(`positive.${suffix}.example.com`);
        const start = [dehydrateReference(emptySite)];

        const result = await read(specification, start, '');

        expect(result.tuples).toEqual([]);
        expect(result.bookmark).toEqual('');
    });

    it("returns the given bookmark for a positive existential condition on a given", async () => {
        // The predicate reads a given's conditions as well as a match's. A
        // positive condition on the given makes every tuple appear at once
        // when its deciding fact arrives, and that fact is in no tuple's
        // bookmark, so the mark would skip every one of them.
        const specification = parseSpecification(`
        (site: ${siteType} [
            E {
                verified: ${siteVerifiedType} [
                    verified->site: ${siteType} = site
                ]
            }
        ]) {
            post: ${postType} [
                post->site: ${siteType} = site
            ]
        }`).specification;
        // A verification of another site, so the fact type and its role are in
        // the store before the read. #331 fixed what this first worked
        // around: the generator used to drop a positive condition it could
        // not satisfy, and the feed then returned every post of the site.
        // The save stays because it is what keeps the read below on the
        // feed's real query. Without it the condition is unsatisfiable,
        // `sqlFromFeed` answers null, and `PostgresStore.feed` returns the
        // bookmark it was given without reaching the high-water mark this
        // test is about.
        const verifiedSite = site(`verified.${suffix}.example.com`);
        await store.save(envelopesOf([verifiedSite, siteVerified(verifiedSite)]));

        const seedSite = site(`givencondition.${suffix}.example.com`);
        const start = [dehydrateReference(seedSite)];
        const seedPost = post(seedSite, "2026-05-01T00:00:00.000Z");
        await store.save(envelopesOf([seedSite, seedPost]));

        // This site is not verified, so the given's condition fails and the
        // feed has no tuples at all.
        const unverified = await read(specification, start, '');
        expect(unverified.tuples).toEqual([]);
        expect(unverified.bookmark).toEqual('');

        // The mark the store would have offered had the predicate allowed it.
        // The post already sits below it.
        const mark = await highWaterMark();
        await store.save(envelopesOf([siteVerified(seedSite)]));

        // What the mark would have cost: a reader holding it sees nothing,
        // because the verification is not an output and the post's own id is
        // below the mark.
        const fromMark = await read(specification, start, `${mark}`);
        expect(fromMark.tuples).toEqual([]);

        // What the bookmark the store did return delivers.
        const fromGiven = await read(specification, start, unverified.bookmark);
        expect(fromGiven.tuples.map(signature))
            .toEqual([signature({ facts: [dehydrateReference(seedPost)] })]);
    });

    it("returns the given bookmark for a negation nested inside a negation", async () => {
        // At even nesting depth a negation restores a tuple: the post comes
        // back into the feed when its deletion is undone. The undeletion is
        // not an output of this specification, so its id is in no tuple's
        // bookmark. `buildFeeds` never leaves this shape in a feed — it turns
        // the nested negation into a feed of its own whose restoring fact is a
        // match — but a specification handed straight to the store can carry
        // it.
        const specification = parseSpecification(`
        (site: ${siteType}) {
            post: ${postType} [
                post->site: ${siteType} = site
                !E {
                    deleted: ${postDeletedType} [
                        deleted->post: ${postType} = post
                        !E {
                            restored: ${postRestoredType} [
                                restored->deleted: ${postDeletedType} = deleted
                            ]
                        }
                    ]
                }
            ]
        }`).specification;
        const seedSite = site(`nested.${suffix}.example.com`);
        const start = [dehydrateReference(seedSite)];
        const seedPost = post(seedSite, "2026-06-01T00:00:00.000Z");
        const deletion = postDeleted(seedPost);
        await store.save(envelopesOf([seedSite, seedPost, deletion]));

        // Deleted and not restored, so the post is out of the feed.
        const whileDeleted = await read(specification, start, '');
        expect(whileDeleted.tuples).toEqual([]);
        expect(whileDeleted.bookmark).toEqual('');

        const mark = await highWaterMark();
        await store.save(envelopesOf([postRestored(deletion)]));

        // What the mark would have cost, as above.
        const fromMark = await read(specification, start, `${mark}`);
        expect(fromMark.tuples).toEqual([]);

        const fromGiven = await read(specification, start, whileDeleted.bookmark);
        expect(fromGiven.tuples.map(signature))
            .toEqual([signature({ facts: [dehydrateReference(seedPost)] })]);
    });

    it("returns the given bookmark for a read whose given is not stored", async () => {
        // Acceptance criterion 9, and the gap that #328's first round fell
        // into. A given is not an output of the feed, so its id lands in no
        // tuple's bookmark. A reader may read a feed whose given has not been
        // saved yet — `subscription-anchor-arrival.test.js` is a client doing
        // exactly that — and when the given arrives it completes tuples made
        // only of facts the store already held, every one of them below the
        // mark. A reader that took the mark would never see them.
        //
        // The feed is the one the issue reproduced with: the post of a title,
        // and that post's titles. The given title is not among its outputs.
        const feed = feedOf("the post of a title, and that post's titles");
        const seedSite = site(`unstoredgiven.${suffix}.example.com`);
        const seedPost = post(seedSite, "2026-07-01T00:00:00.000Z");
        const earlier = title(seedPost, "earlier title", []);
        await store.save(envelopesOf([seedSite, seedPost, earlier]));

        // A fact of this feed's own types that belongs to another post, saved
        // after the outputs above. It is what gives this test its bite: with
        // nothing saved between the earlier title and the given, the earlier
        // title is itself the mark and a reader holding the mark receives it
        // anyway, so the test would pass by coincidence.
        const otherSite = site(`unstoredgiven-other.${suffix}.example.com`);
        const otherPost = post(otherSite, "2026-07-02T00:00:00.000Z");
        await store.save(envelopesOf([otherSite, otherPost, title(otherPost, "unrelated", [])]));

        // The given, read before it is saved.
        const arriving = title(seedPost, "arriving title", []);
        const start = [dehydrateReference(arriving)];
        const mark = await highWaterMark();
        const unstored = await read(feed, start, '');
        expect(unstored.tuples).toEqual([]);
        expect(unstored.bookmark).toEqual('');

        await store.save(envelopesOf([arriving]));

        // What the mark would have cost. The tuple carrying the earlier title
        // is made of the post and that title, both saved below the mark, so a
        // reader holding the mark never receives it.
        const fromMark = await readToEnd(feed, start, `${mark}`);
        const whole = await readToEnd(feed, start, '');
        const fromGiven = await readToEnd(feed, start, unstored.bookmark);

        const expected = [
            signature({ facts: [dehydrateReference(seedPost), dehydrateReference(earlier)] }),
            signature({ facts: [dehydrateReference(seedPost), dehydrateReference(arriving)] })
        ].sort();
        expect(whole.tuples.map(signature).sort()).toEqual(expected);
        expect(fromMark.tuples.map(signature).sort())
            .toEqual([signature({ facts: [dehydrateReference(seedPost), dehydrateReference(arriving)] })]);

        // Criterion 9 itself: the bookmark the store did return delivers every
        // tuple a read from the start delivers.
        expect(fromGiven.tuples.map(signature).sort())
            .toEqual(whole.tuples.map(signature).sort());
    });

    it("delivers every tuple to a reader that takes the bookmark of an empty page", async () => {
        // Acceptance criterion 6. For every feed of every specification, a
        // reader that alternates reads with saves, taking the bookmark it is
        // given back each time, ends up with the same set of tuples as a reader
        // that pages the whole feed from the start after all the saves.
        for (const name of Object.keys(specifications)) {
            const specification = parseSpecification(specifications[name].text).specification;
            const feeds = buildFeeds(specification);
            expect(feeds.length).toBeGreaterThan(0);
            for (let f = 0; f < feeds.length; f++) {
                const seedSite = site(`alt.${f}.${Object.keys(specifications).indexOf(name)}.${suffix}.example.com`);
                const { batches, titles } = monotoneBatches(seedSite);
                // The seed the specification is read from. The last one reads
                // from a title, which the batches have yet to save: a feed read
                // from a given that is not there yet has no tuples, and keeps
                // the bookmark it was given until the given is saved.
                const start = specifications[name].given === "title"
                    ? [dehydrateReference(titles[0])]
                    : [dehydrateReference(seedSite)];

                let bookmark = '';
                const alternating = [];
                for (const batch of batches) {
                    const caughtUp = await readToEnd(feeds[f], start, bookmark);
                    alternating.push(...caughtUp.tuples);
                    bookmark = caughtUp.bookmark;
                    await store.save(envelopesOf(batch));
                }
                const last = await readToEnd(feeds[f], start, bookmark);
                alternating.push(...last.tuples);

                const whole = await readToEnd(feeds[f], start, '');

                expect({ name, feed: f, tuples: alternating.map(signature).sort() })
                    .toEqual({ name, feed: f, tuples: whole.tuples.map(signature).sort() });
            }
        }
    });
});
