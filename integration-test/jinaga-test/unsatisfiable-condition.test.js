const { User } = require("jinaga");
const { JinagaServer } = require("./jinaga-server");
const { parseSpecification } = require("./test-helpers");

const host = "db";
const connectionString = `postgresql://dev:devpw@${host}:5432/integrationtest`;

// Issue #362. A positive condition on a type the store has never seen was
// dropped, so a rule that depended on it admitted everyone it should have
// refused. These types are used by no other test, and no test here saves the
// approval, so the store has never seen it.
const P = "IntegrationTest.Unsatisfiable";

const rules = `authorization {
    any Jinaga.User
    (site: ${P}.Site) { creator: Jinaga.User [ creator = site->creator: Jinaga.User ] } => creator
    (post: ${P}.Post) {
        site: ${P}.Site [ site = post->site: ${P}.Site ]
        user: Jinaga.User [
            user = site->creator: Jinaga.User
            E { a: ${P}.Approval [ a->user: Jinaga.User = user ] }
        ]
    } => user
}`;

const distribution = `distribution {
    share (site: ${P}.Site) { note: ${P}.Note [ note->site: ${P}.Site = site ] } => note
    with (site: ${P}.Site) {
        user: Jinaga.User [
            user = site->creator: Jinaga.User
            E { a: ${P}.Approval [ a->user: Jinaga.User = user ] }
        ]
    } => user
}`;

describe("A positive condition on a type the store has never seen", () => {
    const { AuthorizationRules, DistributionRules } = require("jinaga");
    let server;

    beforeEach(() => {
        server = JinagaServer.create({
            pgStore: connectionString,
            pgKeystore: connectionString,
            authorization: () => AuthorizationRules.loadFromDescription(rules),
            distribution: () => DistributionRules.loadFromDescription(distribution)
        });
    });

    afterEach(async () => {
        await server.close();
    });

    const request = () => ({
        user: { provider: "test", id: `unsatisfiable-${Math.random()}`, profile: { displayName: "Test" } }
    });

    it("refuses a write and answers no results", async () => {
        await server.withSession(request(), async j => {
            const { userFact: user } = await j.login();
            const site = await j.fact({ type: `${P}.Site`, identifier: `${Math.random()}`, creator: user });

            await expect(j.fact({ type: `${P}.Post`, site })).rejects.toThrow();

            const creators = parseSpecification(`(site: ${P}.Site) {
                user: Jinaga.User [
                    user = site->creator: Jinaga.User
                    E { a: ${P}.Approval [ a->user: Jinaga.User = user ] }
                ]
            } => user`);
            await expect(j.query(creators, site)).resolves.toEqual([]);
        });
    });

    it("refuses distribution", async () => {
        // The reader is the site's creator, the one user the rule would admit
        // if it had its approval.
        const reader = request();
        await server.withSession(reader, async j => {
            const { userFact: user } = await j.login();
            const site = await j.fact({ type: `${P}.Site`, identifier: `${Math.random()}`, creator: user });
            const specification = `let site: ${P}.Site = #${j.hash(site)}

(site: ${P}.Site) {
    note: ${P}.Note [ note->site: ${P}.Site = site ]
} => note`;
            const express = require("express");
            const supertest = require("supertest");
            const app = express();
            app.use(express.text());
            app.use((req, _res, next) => {
                req.user = reader.user;
                next();
            });
            app.use(server.handler);

            const response = await supertest(app).post("/read").set("Content-Type", "text/plain").send(specification);

            expect(response.status).toBe(403);
        });
    });

    it("confirms no content proof", async () => {
        const { Pool } = require("pg");
        const { confirms } = require("./jinaga-server/dist/content/proof-confirms");
        const { PostgresStore } = require("./jinaga-server/dist/postgres/postgres-store");
        const pool = new Pool({ connectionString });
        try {
            await server.withSession(request(), async j => {
                const { userFact: user } = await j.login();
                const site = await j.fact({ type: `${P}.Site`, identifier: `${Math.random()}`, creator: user });
                const proof = parseSpecification(`(site: ${P}.Site) {
                    creator: Jinaga.User [
                        creator = site->creator: Jinaga.User
                        E { a: ${P}.Approval [ a->user: Jinaga.User = creator ] }
                    ]
                } => creator`).specification;

                await expect(confirms(
                    new PostgresStore(pool, "public"),
                    proof,
                    [{ type: `${P}.Site`, hash: j.hash(site) }],
                    { type: "Jinaga.User", hash: j.hash(user) }
                )).resolves.toBe(false);
            });
        }
        finally {
            await pool.end();
        }
    });
});
