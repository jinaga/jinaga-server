import { JinagaServer } from "../../src/jinaga-server";
import { DefaultMaxReadRows, validateMaxReadRows } from "../../src/read-cap";

// `maxReadRows` reaches the read that answers `POST /read`, so a value that is
// no count of rows would leave the route unbounded again (#236). Catching it
// here means a misconfigured server fails to start rather than on the read
// that exhausts it, which is what the cap exists to prevent.
describe("maxReadRows configuration", () => {
    it.each([
        ["NaN", NaN],
        ["Infinity", Infinity],
        ["zero", 0],
        ["a negative", -1],
        ["a fraction", 1.5]
    ])("refuses to create a server whose read row cap is %s", (_label, maxReadRows) => {
        expect(() => JinagaServer.create({ maxReadRows })).toThrow(RangeError);
    });

    it("creates a server at a valid read row cap", async () => {
        // The companion to the cases above: the same construction succeeds
        // once the cap is usable, so the refusals are attributable to the cap
        // and not to anything else missing from this configuration.
        const instance = JinagaServer.create({ maxReadRows: 5 });

        expect(instance.handler).toBeDefined();
        await instance.close();
    });

    it("creates a server whose read row cap is turned off", async () => {
        const instance = JinagaServer.create({ maxReadRows: null });

        expect(instance.handler).toBeDefined();
        await instance.close();
    });

    it("creates a server when the read row cap is omitted", async () => {
        const instance = JinagaServer.create({});

        expect(instance.handler).toBeDefined();
        await instance.close();
    });

    it("resolves an omitted cap to the default and null to no cap", () => {
        // Criterion 4's configuration half: a server that configures nothing
        // reads under the default, and only `null` reads unbounded. The cap
        // itself is read back from the resolver rather than restated here, so
        // the default stays stated in one place (Constitution, Article 2).
        expect(validateMaxReadRows(undefined)).toBe(DefaultMaxReadRows);
        expect(validateMaxReadRows(null)).toBeNull();
        expect(validateMaxReadRows(7)).toBe(7);
    });
});
