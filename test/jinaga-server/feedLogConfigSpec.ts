import { JinagaServer } from "../../src/index";

// A feed log is kept in Postgres: the store that keeps one is `PostgresStore`.
// A server with `feedLog.enabled` and no `pgStore` keeps its facts in memory,
// where no log exists, so the setting would have no effect. It is refused
// before any pool is opened, as the other settings that cannot take effect are.
describe("feedLog configuration", () => {
    it("refuses a server with the feed log enabled and no pgStore", () => {
        expect(() => JinagaServer.create({ feedLog: { enabled: true } }))
            .toThrow(/feedLog\.enabled.*pgStore/);
    });

    it("creates a server with the feed log off and no pgStore", async () => {
        // The companion to the refusal: the same configuration with the log
        // off is accepted, so the refusal is attributable to the log.
        const instance = JinagaServer.create({ feedLog: { enabled: false } });

        expect(instance.handler).toBeDefined();
        expect(instance.feedLog).toBeUndefined();
        await instance.close();
    });
});
