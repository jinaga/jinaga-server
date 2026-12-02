import { RuleSet } from "jinaga";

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
        mediaTypes "text/plain"
        mediaType mediaType
    }
}
`).contentDeclarations;

describe("content declaration configuration", () => {
    it("refuses a declared type that the authorization rules omit", () => {
        expect(() => JinagaServer.create({
            contentDeclarations,
            authorization: a => a.any("Content.Group")
        })).toThrow(/Content\.Document/);
    });

    it("refuses a declared type when no authorization rules are configured", () => {
        // The same mistake with nothing configured at all, which is what a
        // policy file holding only a `content` section produces.
        expect(() => JinagaServer.create({ contentDeclarations })).toThrow(/Content\.Document/);
    });

    it("creates a server once the declared type has a rule", async () => {
        // The companion to the refusals above: the same declarations are
        // accepted once a rule admits the type, so the refusals are
        // attributable to the missing rule and not to anything else about this
        // configuration.
        const instance = JinagaServer.create({
            contentDeclarations,
            authorization: a => a.any("Content.Document")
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
});
