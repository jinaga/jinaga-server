import { execFileSync } from "child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

// setup.sh creates the app database, so it cannot reach the server over a
// connection to that database. These tests run the real script with a stub
// `psql` on the path that records, for each call, the connection string it was
// given and the SQL it read on standard input.
//
// Nothing here quotes the script's text. The assertions read back what bash
// actually expanded, in the order it called psql, and compare the schema it
// piped against the setup.sql the package ships. So the script's connection
// logic, the order of its steps, and the file it reads the schema from can each
// break this test on their own.

const repositoryRoot = resolve(__dirname, "..", "..");

// setup.sh is a bash script, so these tests only run where bash does. This is
// the guard test/scripts/schemaPathSpec.ts already applies for the same reason.
// CI runs them on Linux.
const describeOnPosix = process.platform === "win32" ? describe.skip : describe;

const adminDatabase = "admindb";
const appDatabase = "appdb";

interface PsqlCall {
    readonly args: string[];
    readonly stdin: string;
}

// A stub that records every invocation under an increasing number, so the
// recordings preserve the order in which the script called psql.
const stubPsql = `#!/bin/bash
set -e
n=1
while [ -e "$PSQL_RECORD_DIR/$n.args" ]; do n=$((n+1)); done
printf '%s\\n' "$@" > "$PSQL_RECORD_DIR/$n.args"
cat > "$PSQL_RECORD_DIR/$n.stdin"
`;

function runSetupScript(): PsqlCall[] {
    const temporaryDirectory = mkdtempSync(join(tmpdir(), "jinaga-setup-sh-"));
    const binDirectory = join(temporaryDirectory, "bin");
    const recordDirectory = join(temporaryDirectory, "calls");
    mkdirSync(binDirectory, { recursive: true });
    mkdirSync(recordDirectory, { recursive: true });

    const stubPath = join(binDirectory, "psql");
    writeFileSync(stubPath, stubPsql);
    chmodSync(stubPath, 0o755);

    execFileSync("bash", [join(repositoryRoot, "setup.sh")], {
        cwd: repositoryRoot,
        env: {
            ...process.env,
            PATH: `${binDirectory}:${process.env.PATH ?? ""}`,
            PSQL_RECORD_DIR: recordDirectory,
            JINAGA_POSTGRES_HOST: "db.example.com",
            JINAGA_POSTGRES_PORT: "5432",
            JINAGA_POSTGRES_ADMIN_USER: "adminuser",
            JINAGA_POSTGRES_ADMIN_PASSWORD: "adminpw",
            JINAGA_POSTGRES_ADMIN_DATABASE: adminDatabase,
            JINAGA_POSTGRES_APP_USER: "appuser",
            JINAGA_POSTGRES_APP_PASSWORD: "apppw",
            JINAGA_POSTGRES_APP_DATABASE: appDatabase
        },
        stdio: ["ignore", "pipe", "pipe"]
    });

    const numbers = readdirSync(recordDirectory)
        .filter(name => name.endsWith(".args"))
        .map(name => parseInt(name.slice(0, -".args".length), 10))
        .sort((a, b) => a - b);

    return numbers.map(number => ({
        args: readFileSync(join(recordDirectory, `${number}.args`), "utf8")
            .split("\n")
            .filter(line => line.length > 0),
        stdin: readFileSync(join(recordDirectory, `${number}.stdin`), "utf8")
    }));
}

// The database a call connects to, read back out of the connection string the
// script built, rather than assumed from the variables fed to it.
function databaseOf(call: PsqlCall): string {
    const connectionStrings = call.args.filter(arg => arg.startsWith("postgresql://"));
    expect(connectionStrings).toHaveLength(1);
    const path = connectionStrings[0].slice("postgresql://".length);
    const separator = path.indexOf("/");
    expect(separator).toBeGreaterThanOrEqual(0);
    return path.slice(separator + 1);
}

// The schema the package ships, identified by what the script actually piped
// rather than by its position among the calls.
function indexOfSchemaCall(calls: PsqlCall[]): number {
    const schema = readFileSync(join(repositoryRoot, "setup.sql"), "utf8");
    const matches = calls
        .map((call, index) => ({ call, index }))
        .filter(({ call }) => call.stdin === schema);
    expect(matches).toHaveLength(1);
    return matches[0].index;
}

// setup.sql carries commented-out CREATE DATABASE and CREATE USER lines as
// operator guidance, so a fragment search has to skip the call that piped it.
// Otherwise the schema call matches as well and the search is ambiguous.
function indexOfStatementCall(calls: PsqlCall[], fragment: string): number {
    const schemaIndex = indexOfSchemaCall(calls);
    const matches = calls
        .map((call, index) => ({ call, index }))
        .filter(({ call, index }) => index !== schemaIndex && call.stdin.includes(fragment));
    expect(matches).toHaveLength(1);
    return matches[0].index;
}

// The grant list reaches psql as a file, named with -f, rather than as SQL on
// standard input. This finds the call that was handed it by reading back the
// file the script actually named and comparing it with the grant.sql the
// package ships, so a script that names some other file, or stops naming one at
// all, fails this search.
function indexOfGrantListCall(calls: PsqlCall[]): number {
    const grantList = readFileSync(join(repositoryRoot, "grant.sql"), "utf8");
    const matches = calls
        .map((call, index) => ({ call, index }))
        .filter(({ call }) => {
            const position = call.args.indexOf("-f");
            if (position < 0) {
                return false;
            }
            const file = call.args[position + 1];
            return file !== undefined && existsSync(file)
                && readFileSync(file, "utf8") === grantList;
        });
    expect(matches).toHaveLength(1);
    return matches[0].index;
}

describeOnPosix("setup.sh", () => {
    let calls: PsqlCall[];

    beforeAll(() => {
        calls = runSetupScript();
    });

    it("creates the app database over a connection to the admin database", () => {
        const call = calls[indexOfStatementCall(calls, "CREATE DATABASE")];

        expect(databaseOf(call)).toBe(adminDatabase);
        expect(databaseOf(call)).not.toBe(appDatabase);
    });

    it("creates the app role over a connection to the admin database", () => {
        const call = calls[indexOfStatementCall(calls, "CREATE USER")];

        expect(databaseOf(call)).toBe(adminDatabase);
    });

    it("applies the schema the package ships over a connection to the app database", () => {
        const call = calls[indexOfSchemaCall(calls)];

        expect(databaseOf(call)).toBe(appDatabase);
    });

    it("grants the app user its privileges over a connection to the app database", () => {
        const call = calls[indexOfGrantListCall(calls)];

        expect(databaseOf(call)).toBe(appDatabase);
    });

    it("creates the database before it applies the schema", () => {
        expect(indexOfStatementCall(calls, "CREATE DATABASE"))
            .toBeLessThan(indexOfSchemaCall(calls));
    });
});
