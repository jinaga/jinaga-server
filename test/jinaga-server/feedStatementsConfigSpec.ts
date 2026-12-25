import { Pool } from "pg";

import { FeedStatementMode, JinagaServer, PostgresStore } from "../../src/index";

// Issue #382. `feedStatements` chooses whether a feed read sends its statement
// named, which lets PostgreSQL plan it once per connection instead of once per
// read. The TypeScript union admits only the two behaviors, but a policy file,
// a JavaScript caller, or an environment variable read into the configuration
// carries any string, and a value naming neither behavior denotes neither. A
// server configured that way fails to start, rather than sending named
// statements to a pooler an operator meant to turn them off for.
describe("feedStatements configuration", () => {
    it.each([
        ["an unrecognized word", "always"],
        ["the empty string", ""],
        ["a near miss of a valid value", "Named"],
        ["a boolean", true],
        ["null", null]
    ])("refuses to create a server whose feed statement mode is %s", (_label, feedStatements) => {
        expect(() => JinagaServer.create({ feedStatements: feedStatements as any }))
            .toThrow(RangeError);
    });

    it("names the setting in the refusal", () => {
        // Acceptance criterion 6 asks for the setting by name, because the
        // value reaches the configuration from a policy file or an environment
        // variable whose own name need not match it.
        expect(() => JinagaServer.create({ feedStatements: "always" as any }))
            .toThrow(/feedStatements/);
    });

    it.each<[FeedStatementMode]>([
        ["named"],
        ["unnamed"]
    ])("creates a server whose feed statement mode is %s", async (feedStatements) => {
        // The companion to the refusals above: the same construction succeeds
        // at each value the setting admits, so the refusals are attributable
        // to the value and not to anything else missing from this
        // configuration.
        const instance = JinagaServer.create({ feedStatements });

        expect(instance.handler).toBeDefined();
        await instance.close();
    });

    it("creates a server when the feed statement mode is omitted", async () => {
        const instance = JinagaServer.create({});

        expect(instance.handler).toBeDefined();
        await instance.close();
    });
});

// A review of this change observed that `PostgresStore` is exported, so a
// JavaScript caller reaches the mode without passing through
// `JinagaServer.create`. An unscreened value would take the named path for
// everything that is not exactly "unnamed", so a deployment that set the mode
// to turn named statements off would find out at its first feed read rather
// than when it built the store. The pool is never connected to: the
// constructor only hands it to a ConnectionFactory, and none of these cases
// issues a statement.
describe("PostgresStore feed statement mode", () => {
    let pool: Pool;

    beforeEach(() => {
        pool = new Pool({ connectionString: "postgresql://nobody@localhost:1/none" });
    });

    afterEach(async () => {
        await pool.end();
    });

    it.each([
        ["an unrecognized word", "always"],
        ["the empty string", ""],
        ["a near miss of a valid value", "Named"],
        ["a boolean", true],
        ["null", null]
    ])("refuses to build a store whose feed statement mode is %s", (_label, feedStatements) => {
        expect(() => new PostgresStore(pool, "public", feedStatements as any))
            .toThrow(RangeError);
    });

    it.each<[FeedStatementMode | undefined]>([
        ["named"],
        ["unnamed"],
        [undefined]
    ])("builds a store whose feed statement mode is %s", (feedStatements) => {
        expect(new PostgresStore(pool, "public", feedStatements)).toBeDefined();
    });
});
