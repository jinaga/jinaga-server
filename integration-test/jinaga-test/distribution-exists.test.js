const request = require('supertest');
const { buildModel, User } = require('jinaga');
const { createSubscriptionApp, asUser, randomSuffix } = require('./subscription-helpers');

// Criterion 5 of #403. `PostgresStore.exists` answers the distribution check's
// yes-or-no question in one statement once the store's caches name every fact
// type and role the rule's user query reads, and defers to `read` until then.
// Both paths must give the same verdict, against a real PostgreSQL, for a rule
// whose user query carries a negative condition.
//
// Each test writes its facts through one server and reads through another. A
// save fills the caches of the store it goes through, so a server that also
// wrote the facts could answer its first check by the one statement. The
// reading server has saved none of the rule's types but the user, so `read`
// answers its first check and fills its caches, and the one statement answers
// every check after that.
//
// That needs every type the rule names to be stored, because a type no fact
// has had is never cached. So each group starts with one removed member.
//
// The expected verdict is stated here rather than compared with `read`: a
// comparison would pass if both paths were wrong the same way.
//
// No timing is asserted. What #403 buys is measured outside the suite.

jest.setTimeout(30000);

class Group {
  static Type = "DistExists.Group";
  type = Group.Type;
  constructor(creator, name) {
    this.creator = creator;
    this.name = name;
  }
}

class Member {
  static Type = "DistExists.Member";
  type = Member.Type;
  constructor(group, user) {
    this.group = group;
    this.user = user;
  }
}

class MemberRemoved {
  static Type = "DistExists.Member.Removed";
  type = MemberRemoved.Type;
  constructor(member) {
    this.member = member;
  }
}

class Content {
  static Type = "DistExists.Content";
  type = Content.Type;
  constructor(group, body) {
    this.group = group;
    this.body = body;
  }
}

const model = buildModel(b => b
  .type(User)
  .type(Group, m => m.predecessor("creator", User))
  .type(Member, m => m
    .predecessor("group", Group)
    .predecessor("user", User))
  .type(MemberRemoved, m => m.predecessor("member", Member))
  .type(Content, m => m.predecessor("group", Group))
);

function authorization(a) {
  return a
    .any(User)
    .any(Group)
    .any(Member)
    .any(MemberRemoved)
    .any(Content);
}

// A group's content, shared with the group's current members: those with a
// `Member` fact that no `MemberRemoved` revokes. The negative condition is
// what makes the user query name a type that need not be stored yet, which is
// the case `exists` hands back to `read`.
function distribution(d) {
  return d
    .share(model.given(Group).match((g, facts) =>
      facts.ofType(Content).join(c => c.group, g)
    ))
    .with(model.given(Group).match((g, facts) =>
      facts.ofType(Member)
        .join(m => m.group, g)
        .notExists(m => facts.ofType(MemberRemoved).join(r => r.member, m))
        .selectMany(m => facts.ofType(User).join(u => u, m.user))
    ));
}

function contentSpecText(groupHash) {
  return `let g: ${Group.Type} = #${groupHash}\n` +
    `(g: ${Group.Type}) {\n` +
    `    c: ${Content.Type} [\n` +
    `        c->group: ${Group.Type} = g\n` +
    `    ]\n` +
    `} => c`;
}

describe('A distribution check answered by exists and by read', () => {
  let app, withSession, close, closeWriter;
  let groupValue, groupHash, contentHash;
  let creatorId;

  beforeEach(async () => {
    ({ withSession, close: closeWriter } = await createSubscriptionApp({
      model, authorization, distribution
    }));
    ({ app, close } = await createSubscriptionApp({
      model, authorization, distribution
    }));

    creatorId = 'dist-exists-creator-' + randomSuffix();
    ({ groupHash, contentHash } = await asUser(withSession, creatorId, async (creatorJ) => {
      const { userFact: creatorFact } = await creatorJ.login();
      const group = await creatorJ.fact(new Group(creatorFact, 'g-' + randomSuffix()));
      groupValue = group;
      const content = await creatorJ.fact(new Content(group, 'shared body'));
      // A removed member, so that every type the rule names is stored.
      await creatorJ.fact(new MemberRemoved(await creatorJ.fact(new Member(group, creatorFact))));
      return {
        groupHash: creatorJ.hash(group),
        contentHash: creatorJ.hash(content)
      };
    }));
  });

  afterEach(async () => {
    if (close) await close();
    if (closeWriter) await closeWriter();
  });

  async function login(userId) {
    return await asUser(withSession, userId, async (j) => {
      const { userFact } = await j.login();
      return userFact;
    });
  }

  /** One registration and one page, as a reader makes them. */
  async function registerAndPoll(userId) {
    const feedsResponse = await request(app)
      .post('/feeds')
      .set('Content-Type', 'text/plain')
      .set('x-test-user-id', userId)
      .send(contentSpecText(groupHash));
    expect(feedsResponse.status).toBe(200);
    const { feeds, decisions } = JSON.parse(feedsResponse.text);

    const pollResponse = await request(app)
      .get(`/feeds/${feeds[0]}`)
      .set('x-test-user-id', userId);
    expect(pollResponse.status).toBe(200);
    const body = JSON.parse(pollResponse.text);
    return {
      decision: decisions[0].decision,
      contentHashes: (body.references || [])
        .filter(r => r.type === Content.Type)
        .map(r => r.hash)
    };
  }

  it('admits a current member on both checks', async () => {
    const memberId = 'dist-exists-member-' + randomSuffix();
    const memberFact = await login(memberId);
    await asUser(withSession, creatorId, async (j) => {
      await j.fact(new Member(groupValue, memberFact));
    });

    const first = await registerAndPoll(memberId);
    const second = await registerAndPoll(memberId);

    expect(first.decision).toBe('authorized');
    expect(second.decision).toBe('authorized');
    expect(first.contentHashes).toContain(contentHash);
    expect(second.contentHashes).toContain(contentHash);
  });

  it('refuses an outsider on both checks', async () => {
    const outsiderId = 'dist-exists-outsider-' + randomSuffix();
    await login(outsiderId);

    const first = await registerAndPoll(outsiderId);
    const second = await registerAndPoll(outsiderId);

    // A rule of this shape exists, so the reader is excluded rather than
    // unmatched, and the registration stays open for a membership that may
    // yet arrive.
    expect(first.decision).toBe('reactive');
    expect(second.decision).toBe('reactive');
    expect(first.contentHashes).toHaveLength(0);
    expect(second.contentHashes).toHaveLength(0);
  });

  it('refuses a member the negative condition excludes, on both checks', async () => {
    const removedId = 'dist-exists-removed-' + randomSuffix();
    const removedFact = await login(removedId);
    await asUser(withSession, creatorId, async (j) => {
      const member = await j.fact(new Member(groupValue, removedFact));
      await j.fact(new MemberRemoved(member));
    });

    const first = await registerAndPoll(removedId);
    const second = await registerAndPoll(removedId);

    expect(first.decision).toBe('reactive');
    expect(second.decision).toBe('reactive');
    expect(first.contentHashes).toHaveLength(0);
    expect(second.contentHashes).toHaveLength(0);
  });

  it('admits a member and refuses a removed one in the same run', async () => {
    // Each case above has one reader. This one puts an admission and a refusal
    // on one server, after its caches are filled, so both verdicts come from
    // the one statement.
    const memberId = 'dist-exists-both-member-' + randomSuffix();
    const removedId = 'dist-exists-both-removed-' + randomSuffix();
    const memberFact = await login(memberId);
    const removedFact = await login(removedId);
    await asUser(withSession, creatorId, async (j) => {
      await j.fact(new Member(groupValue, memberFact));
      const removedMember = await j.fact(new Member(groupValue, removedFact));
      await j.fact(new MemberRemoved(removedMember));
    });

    // Warm the caches, so neither verdict below is the `read` path's.
    await registerAndPoll(memberId);

    const member = await registerAndPoll(memberId);
    const removed = await registerAndPoll(removedId);

    expect(member.decision).toBe('authorized');
    expect(member.contentHashes).toContain(contentHash);
    expect(removed.decision).toBe('reactive');
    expect(removed.contentHashes).toHaveLength(0);
  });
});
