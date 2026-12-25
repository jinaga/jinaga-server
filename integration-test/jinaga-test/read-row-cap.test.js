const request = require('supertest');
const { buildModel, User } = require('jinaga');
const { createSubscriptionApp, asUser, randomSuffix } = require('./subscription-helpers');

// `POST /read` held every row of its result in memory with no bound, so one
// broad specification could exhaust the server (#236). A read now carries a
// row cap: a read that would pass it is refused with 413 rather than
// truncated, and a read under it is unchanged.
//
// The cap governs `POST /read` and nothing else. A distribution rule's user
// query and a write rule's tail read the store through the same method, and a
// cap on every read of the store would answer 413 to a feed page or a save
// because a rule names more users than the cap -- which no change to the
// client's specification could fix (Constitution, Article 8). The last
// describe block below is that case: a rule naming six users under a cap of
// five.

class Site {
  static Type = "ReadCap.Site";
  type = Site.Type;
  constructor(creator, domain) {
    this.creator = creator;
    this.domain = domain;
  }
}

class Post {
  static Type = "ReadCap.Post";
  type = Post.Type;
  constructor(site, title) {
    this.site = site;
    this.title = title;
  }
}

class Comment {
  static Type = "ReadCap.Comment";
  type = Comment.Type;
  constructor(post, text) {
    this.post = post;
    this.text = text;
  }
}

class Member {
  static Type = "ReadCap.Member";
  type = Member.Type;
  constructor(site, user) {
    this.site = site;
    this.user = user;
  }
}

const model = buildModel(b => b
  .type(User)
  .type(Site, m => m.predecessor("creator", User))
  .type(Post, m => m.predecessor("site", Site))
  .type(Comment, m => m.predecessor("post", Post))
  .type(Member, m => m
    .predecessor("site", Site)
    .predecessor("user", User))
);

function openAuthorization(a) {
  return a
    .any(User)
    .any(Site)
    .any(Post)
    .any(Comment)
    .any(Member);
}

function postsSpec(siteHash) {
  return `let site: ${Site.Type} = #${siteHash}\n` +
    `(site: ${Site.Type}) {\n` +
    `    post: ${Post.Type} [\n` +
    `        post->site: ${Site.Type} = site\n` +
    `    ]\n` +
    `} => {\n` +
    `    title = post.title\n` +
    `}`;
}

// The same specification projecting the post itself, which is what a feed
// takes: a feed delivers fact references rather than a projection.
function postsFeedSpec(siteHash) {
  return `let site: ${Site.Type} = #${siteHash}\n` +
    `(site: ${Site.Type}) {\n` +
    `    post: ${Post.Type} [\n` +
    `        post->site: ${Site.Type} = site\n` +
    `    ]\n` +
    `} => post`;
}

function postsWithCommentsSpec(siteHash) {
  return `let site: ${Site.Type} = #${siteHash}\n` +
    `(site: ${Site.Type}) {\n` +
    `    post: ${Post.Type} [\n` +
    `        post->site: ${Site.Type} = site\n` +
    `    ]\n` +
    `} => {\n` +
    `    title = post.title\n` +
    `    comments = {\n` +
    `        comment: ${Comment.Type} [\n` +
    `            comment->post: ${Post.Type} = post\n` +
    `        ]\n` +
    `    } => comment.text\n` +
    `}`;
}

function read(app, userId, specification) {
  return request(app)
    .post('/read')
    .set('Content-Type', 'text/plain')
    .set('x-test-user-id', userId)
    .send(specification);
}

// Seeds a site with `posts` posts, and `commentsOnFirst` comments on the
// first of them.
async function seedSite(withSession, userId, posts, commentsOnFirst) {
  return await asUser(withSession, userId, async (j) => {
    const { userFact } = await j.login();
    const site = await j.fact(new Site(userFact, 'd-' + randomSuffix()));
    let firstPost = null;
    for (let i = 0; i < posts; i++) {
      const post = await j.fact(new Post(site, `post-${i}`));
      if (i === 0) {
        firstPost = post;
      }
    }
    for (let i = 0; i < commentsOnFirst; i++) {
      await j.fact(new Comment(firstPost, `comment-${i}`));
    }
    return { siteHash: j.hash(site) };
  });
}

describe('POST /read under a row cap', () => {
  let app, withSession, close, userId;

  async function start(config) {
    ({ app, withSession, close } = await createSubscriptionApp({
      model, authorization: openAuthorization, ...config
    }));
    userId = 'readcap-' + randomSuffix();
  }

  afterEach(async () => {
    if (close) {
      await close();
      close = null;
    }
  });

  it('returns every row of a read that matches exactly the cap', async () => {
    // Criterion 1.
    await start({ maxReadRows: 5 });
    const { siteHash } = await seedSite(withSession, userId, 5, 0);

    const response = await read(app, userId, postsSpec(siteHash));

    expect(response.status).toBe(200);
    const results = JSON.parse(response.text);
    expect(results.map(r => r.title).sort()).toEqual(
      ['post-0', 'post-1', 'post-2', 'post-3', 'post-4']);
  });

  it('returns the same result a read with no cap returns', async () => {
    // Criterion 1's other half: a read under the cap is unchanged. Both
    // servers read the same rows of the same database, so the cap is the only
    // difference between them.
    await start({ maxReadRows: 5 });
    const { siteHash } = await seedSite(withSession, userId, 5, 0);
    const capped = await read(app, userId, postsSpec(siteHash));
    await close();
    close = null;

    await start({ maxReadRows: null });
    const uncapped = await read(app, userId, postsSpec(siteHash));

    expect(capped.status).toBe(200);
    expect(uncapped.status).toBe(200);
    expect(JSON.parse(capped.text)).toEqual(JSON.parse(uncapped.text));
  });

  it('refuses a read whose top-level statement matches one row more than the cap', async () => {
    // Criterion 2. The refusal names the cap, and the body carries no part of
    // the result.
    await start({ maxReadRows: 5 });
    const { siteHash } = await seedSite(withSession, userId, 6, 0);

    const response = await read(app, userId, postsSpec(siteHash));

    expect(response.status).toBe(413);
    expect(response.text).toContain('5');
    expect(response.text).toMatch(/Narrow the specification, or read it as a feed/);
    expect(response.text).not.toContain('post-0');
  });

  it('refuses a read whose nested collection matches more than the cap', async () => {
    // Criterion 3. One post, so the parent statement is well under the cap and
    // only the child's rows can be what refuses the read.
    await start({ maxReadRows: 5 });
    const { siteHash } = await seedSite(withSession, userId, 1, 6);

    const response = await read(app, userId, postsWithCommentsSpec(siteHash));

    expect(response.status).toBe(413);
    expect(response.text).toContain('5');
    // The cap is per statement, so the refusal names the statement that
    // passed it rather than the read as a whole.
    expect(response.text).toContain('"comments"');
    expect(response.text).not.toContain('comment-0');
  });

  it('serves a read whose statements each stay under the cap but together pass it', async () => {
    // What the refusal's wording has to be true of: the read's own matches and
    // each projected collection are counted separately, so a served read can
    // return more rows in total than the cap. Five posts and five comments is
    // ten rows over two statements, and neither statement passed the cap.
    await start({ maxReadRows: 5 });
    const { siteHash } = await seedSite(withSession, userId, 5, 5);

    const response = await read(app, userId, postsWithCommentsSpec(siteHash));

    expect(response.status).toBe(200);
    const results = JSON.parse(response.text);
    expect(results).toHaveLength(5);
    expect(results.reduce((total, r) => total + r.comments.length, 0)).toBe(5);
  });

  it('serves a read with no cap configured', async () => {
    // Criterion 4's reachable half. A server that configures nothing reads
    // under the default of 100,000, which these rows are far below. The
    // boundary itself -- 100,000 served and 100,001 refused -- is the same
    // `LIMIT cap + 1` the unit tests drive at a small cap, rather than
    // 100,001 seeded rows.
    await start({});
    const { siteHash } = await seedSite(withSession, userId, 3, 0);

    const response = await read(app, userId, postsSpec(siteHash));

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toHaveLength(3);
  });

  it('reads without a cap when maxReadRows is null', async () => {
    // Criterion 5 from the outside: the read that passed the cap above is
    // served in full once the cap is off.
    await start({ maxReadRows: null });
    const { siteHash } = await seedSite(withSession, userId, 6, 0);

    const response = await read(app, userId, postsSpec(siteHash));

    expect(response.status).toBe(200);
    expect(JSON.parse(response.text)).toHaveLength(6);
  });
});

// Criterion 6. The share rule names the site's members, and six users are
// members, so the rule's own read returns six rows under a cap of five. A cap
// applied to every read of the store would refuse the feed page and the save
// here, and no change to the client's specification could lift either.
describe('A rule naming more users than the cap', () => {
  const memberCount = 6;
  let app, withSession, close;
  let siteValue, siteHash, memberIds, firstMemberId;

  function distribution(d) {
    return d
      .share(model.given(Site).match((site, facts) =>
        facts.ofType(Post).join(p => p.site, site)
      ))
      .with(model.given(Site).match((site, facts) =>
        facts.ofType(Member)
          .join(m => m.site, site)
          .selectMany(m => facts.ofType(User).join(u => u, m.user))
      ));
  }

  // A post may be created by a member of its site, so the rule's tail names
  // the site's six members.
  function authorization(a) {
    return a
      .any(User)
      .any(Site)
      .any(Member)
      .any(Comment)
      .type(Post, (post, facts) =>
        facts.ofType(Member)
          .join(m => m.site, post.site)
          .selectMany(m => facts.ofType(User).join(u => u, m.user))
      );
  }

  beforeEach(async () => {
    ({ app, withSession, close } = await createSubscriptionApp({
      model, authorization, distribution, maxReadRows: 5
    }));

    const creatorId = 'readcap-owner-' + randomSuffix();
    memberIds = Array.from({ length: memberCount },
      (_, i) => `readcap-member-${i}-` + randomSuffix());
    firstMemberId = memberIds[0];

    const memberFacts = [];
    for (const memberId of memberIds) {
      memberFacts.push(await asUser(withSession, memberId, async (j) => {
        const { userFact } = await j.login();
        return userFact;
      }));
    }

    ({ siteHash } = await asUser(withSession, creatorId, async (j) => {
      const { userFact } = await j.login();
      const site = await j.fact(new Site(userFact, 'd-' + randomSuffix()));
      siteValue = site;
      for (const memberFact of memberFacts) {
        await j.fact(new Member(site, memberFact));
      }
      return { siteHash: j.hash(site) };
    }));
  });

  afterEach(async () => {
    if (close) {
      await close();
    }
  });

  it('serves a feed page to one of the users the distribution rule names', async () => {
    await asUser(withSession, firstMemberId, async (j) => {
      await j.fact(new Post(siteValue, 'post-0'));
    });

    const feedsResponse = await request(app)
      .post('/feeds')
      .set('Content-Type', 'text/plain')
      .set('x-test-user-id', firstMemberId)
      .send(postsFeedSpec(siteHash));
    expect(feedsResponse.status).toBe(200);
    const { feeds } = JSON.parse(feedsResponse.text);
    expect(feeds.length).toBeGreaterThan(0);

    const pollResponse = await request(app)
      .get(`/feeds/${feeds[0]}`)
      .set('x-test-user-id', firstMemberId);

    expect(pollResponse.status).toBe(200);
    const body = JSON.parse(pollResponse.text);
    expect((body.references || []).filter(r => r.type === Post.Type).length)
      .toBeGreaterThan(0);
  });

  it('accepts a save from one of the users the authorization rule names', async () => {
    const saved = await asUser(withSession, firstMemberId, async (j) => {
      const post = await j.fact(new Post(siteValue, 'post-saved'));
      return j.hash(post);
    });

    expect(saved).toBeTruthy();
  });
});
