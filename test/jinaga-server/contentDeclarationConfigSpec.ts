import { RuleSet } from "jinaga";
import { Pool } from "pg";

import { JinagaServer } from "../../src/jinaga-server";

// MD-4: a type that declares content needs an authorization rule. A fact of a
// type no rule admits cannot be created, and `ContentService` answers a write
// for it `forbidden` (RW-4), so declaring an object for it declares one that
// nobody can ever upload. `JinagaServer.create` refuses that configuration,
// naming the type, rather than starting a server whose declaration is dead.
//
// The declarations arrive here the way a replicator's do: parsed from the
// `content` section of a policy file.

const contentDeclarations = RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes 1024
        mediaType field mediaType
    }
}
`).contentDeclarations;

describe("content declaration configuration", () => {
    // Content also requires a keystore (#282), so every case here supplies
    // one. Without it `create` would refuse these configurations for that
    // reason instead, and each refusal below would be attributable to the
    // order of two checks rather than to the rule it is about. A `pg` pool
    // opens no connection until a query is issued, and nothing here issues
    // one.
    let keystorePool: Pool;

    beforeEach(() => {
        keystorePool = new Pool();
    });

    afterEach(async () => {
        await keystorePool.end();
    });

    it("refuses a declared type that the authorization rules omit", () => {
        expect(() => JinagaServer.create({
            contentDeclarations,
            authorization: a => a.any("Content.Group"),
            pgKeystore: keystorePool
        })).toThrow(/Content\.Document/);
    });

    it("refuses a declared type when no authorization rules are configured", () => {
        // A policy file holding only a `content` section produces this. With no
        // rules at all, anyone may create a fact of the type, so the refusal is
        // not that the declaration is dead: the server will not decide who may
        // upload content when no rules say. The message names the type and
        // points at the missing rules rather than at the type's rule.
        let message = "";
        try {
            JinagaServer.create({ contentDeclarations, pgKeystore: keystorePool });
        } catch (error) {
            message = (error as Error).message;
        }

        expect(message).toMatch(/Content\.Document/);
        expect(message).toMatch(/no authorization rules are configured/);
        expect(message).not.toMatch(/nobody can create/);
    });

    it("creates a server once the declared type has a rule", async () => {
        // The companion to the refusals above: the same declarations are
        // accepted once a rule admits the type, so the refusals are
        // attributable to the missing rule and not to anything else about this
        // configuration.
        const instance = JinagaServer.create({
            contentDeclarations,
            authorization: a => a.any("Content.Document"),
            pgKeystore: keystorePool
        });

        expect(instance.handler).toBeDefined();
        await instance.close();
    });

    it("creates a server that declares no content", async () => {
        const instance = JinagaServer.create({
            authorization: a => a.any("Content.Group")
        });

        expect(instance.handler).toBeDefined();
        await instance.close();
    });

    it("never starts from a policy file that still carries a mediaTypes line", () => {
        // `mediaTypes` was the clause that bounded what a fact's media type
        // field could say. jinaga 7.0.0 replaced it and the separate
        // `mediaType <field>` line with one `mediaType` clause, and refuses the
        // old spelling rather than ignoring it: a policy file written against
        // the old grammar would otherwise load with its bound silently dropped,
        // admitting objects of any media type the field happened to carry.
        //
        // The refusal comes from the parse, so the declarations never reach
        // `JinagaServer.create` and no server starts. The message is jinaga's,
        // read back from the parse rather than quoted here, and it has to name
        // the clause that replaced the one it refuses, or an operator is told
        // only that their file is wrong.
        let message = "";
        try {
            RuleSet.loadFromDescription(`
content {
    Content.Document {
        hash contentHash
        maxBytes 1024
        mediaTypes "text/plain"
    }
}
`);
        } catch (error) {
            message = (error as Error).message;
        }

        expect(message).toMatch(/Content\.Document/);
        expect(message).toMatch(/mediaTypes/);
        expect(message).toMatch(/mediaType field <field>/);
    });
});
