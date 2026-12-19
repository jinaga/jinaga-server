import { JinagaServer } from "../../src/jinaga-server";

// NF-3 (#284). `contentRateLimit.requestsPerMinute` is typed `number`, which
// the type cannot narrow to the positive integers. A bucket of zero would
// refuse every content request and one of `NaN` would admit every one, both by
// accident, so a configuration that leaves the limit unenforceable fails at
// startup rather than at the first upload.
describe("contentRateLimit configuration", () => {
    it.each([
        ["NaN", NaN],
        ["Infinity", Infinity],
        ["zero", 0],
        ["a negative", -1],
        ["a fraction", 1.5]
    ])("refuses to create a server whose content rate is %s", (_label, requestsPerMinute) => {
        expect(() => JinagaServer.create({ contentRateLimit: { requestsPerMinute } }))
            .toThrow(RangeError);
    });

    it("names the setting in the refusal", () => {
        // An operator reads this message with a configuration file open, so it
        // has to say which setting to go and look at.
        expect(() => JinagaServer.create({ contentRateLimit: { requestsPerMinute: 0 } }))
            .toThrow(/contentRateLimit\.requestsPerMinute/);
    });

    it("creates a server at a valid content rate", async () => {
        // The companion to the cases above: the same construction succeeds
        // once the rate is usable, so the refusals are attributable to the
        // rate and not to anything else missing from this configuration.
        const instance = JinagaServer.create({ contentRateLimit: { requestsPerMinute: 60 } });

        expect(instance.handler).toBeDefined();
        await instance.close();
    });

    it("creates a server when the content rate is omitted", async () => {
        // Absence is how a server says it wants no limit, so it is not one of
        // the values screened above.
        const instance = JinagaServer.create({});

        expect(instance.handler).toBeDefined();
        await instance.close();
    });
});
