import { ContentRateLimiter } from "../../src/http/content-rate-limit";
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

    it.each([
        ["NaN", NaN],
        ["Infinity", Infinity],
        ["zero", 0],
        ["a negative", -1],
        ["a fraction", 1.5]
    ])("refuses to build a limiter whose rate is %s", (_label, requestsPerMinute) => {
        // Review of this change (#361) found this path unscreened. The class
        // is exported, so a host mounting its own router reaches a bucket
        // without passing through `JinagaServer.create`: a rate of `NaN` then
        // admitted every request, and one of zero refused every request with
        // an infinite retry. The screen is the configuration's, read from one
        // place, so neither value can reach a bucket by either path.
        expect(() => new ContentRateLimiter(requestsPerMinute)).toThrow(RangeError);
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
