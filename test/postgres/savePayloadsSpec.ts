import { savePayloads } from "../../src/postgres/fact-arrivals";

describe("savePayloads", () => {
    // Postgres refuses a NOTIFY payload of 8000 bytes or more, and a refused
    // notification fails the save that sends it.
    it("splits a large save into payloads Postgres accepts, losing no fact", () => {
        const facts = Array.from({ length: 500 }, (_, i) => ({
            type: `Some.Fairly.Long.Fact.Type.Name.${i % 7}`,
            hash: `${i}`.padStart(88, "x")
        }));
        const payloads = savePayloads(facts);
        expect(payloads.length).toBeGreaterThan(1);
        for (const payload of payloads) {
            expect(Buffer.byteLength(payload)).toBeLessThan(8000);
        }
        const received = payloads.flatMap(p => JSON.parse(p) as [string, string][])
            .map(([type, hash]) => ({ type, hash }));
        expect(received).toEqual(facts);
    });

    it("sends nothing for a save that added nothing", () => {
        expect(savePayloads([])).toEqual([]);
    });
});
