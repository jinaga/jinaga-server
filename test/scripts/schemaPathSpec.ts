import { spawnSync } from "child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join, resolve } from "path";

/**
 * `setup.sh` and `upgrade.sh` ship inside the package and are documented to be
 * run from the consumer's project root, as `./node_modules/jinaga-server/setup.sh`.
 * Both read the schema, so both have to find `setup.sql` beside themselves
 * rather than beside the caller.
 *
 * These tests drive the real scripts with a stub `psql` on `PATH`, so they need
 * no database. The stub appends everything it is handed on stdin to one capture
 * file, which is what lets a test say which `setup.sql` actually reached the
 * server: the package's own, or one that happened to sit in the caller's
 * working directory.
 *
 * The scripts are bash, so these only run where bash does. CI runs them on
 * Linux.
 */
const describeOnPosix = process.platform === "win32" ? describe.skip : describe;

const packageRoot = resolve(__dirname, "..", "..");

/** The text the scripts are supposed to deliver, read from the package. */
function packageSchema(): string {
    return readFileSync(join(packageRoot, "setup.sql"), "utf8");
}

/** A marker only a `setup.sql` taken from the working directory would carry. */
const decoyMarker = "-- decoy schema from the caller's working directory";

interface ScriptRun {
    status: number | null;
    captured: string;
    stderr: string;
}

/**
 * Runs `script` from `cwd` with a stub `psql`, and returns everything the stub
 * was handed on stdin.
 *
 * `scriptDir` is the directory the script is run out of, so a test can place a
 * copy of a script somewhere that has no `setup.sql` beside it.
 */
function runWithStubbedPsql(script: string, cwd: string, scriptDir: string = packageRoot): ScriptRun {
    const harness = mkdtempSync(join(tmpdir(), "jinaga-psql-stub-"));
    const capture = join(harness, "stdin.sql");
    writeFileSync(capture, "");

    const stubBin = join(harness, "bin");
    mkdirSync(stubBin, { recursive: true });
    const stub = join(stubBin, "psql");
    writeFileSync(stub, `#!/bin/bash\ncat >> "$JINAGA_TEST_PSQL_CAPTURE"\nexit 0\n`);
    chmodSync(stub, 0o755);

    const result = spawnSync("bash", [join(scriptDir, script)], {
        cwd,
        encoding: "utf8",
        env: {
            ...process.env,
            PATH: `${stubBin}:${process.env.PATH ?? ""}`,
            JINAGA_TEST_PSQL_CAPTURE: capture,
            JINAGA_POSTGRES_HOST: "localhost",
            JINAGA_POSTGRES_PORT: "5432",
            JINAGA_POSTGRES_ADMIN_USER: "postgres",
            JINAGA_POSTGRES_ADMIN_DATABASE: "postgres",
            JINAGA_POSTGRES_ADMIN_PASSWORD: "adminpw",
            JINAGA_POSTGRES_APP_USER: "appuser",
            JINAGA_POSTGRES_APP_DATABASE: "appdb",
            JINAGA_POSTGRES_APP_PASSWORD: "apppw"
        }
    });

    return {
        status: result.status,
        captured: readFileSync(capture, "utf8"),
        stderr: result.stderr ?? ""
    };
}

/** A working directory that holds a decoy `setup.sql` and no package. */
function callerDirectoryWithDecoy(): string {
    const caller = mkdtempSync(join(tmpdir(), "jinaga-caller-"));
    writeFileSync(join(caller, "setup.sql"), `${decoyMarker}\nSELECT 'decoy';\n`);
    return caller;
}

describeOnPosix("schema path resolution", () => {
    it("should apply the package's schema when upgrade.sh runs from another directory", () => {
        const run = runWithStubbedPsql("upgrade.sh", callerDirectoryWithDecoy());

        expect(run.status).toEqual(0);
        expect(run.captured).toContain(packageSchema());
        expect(run.captured).not.toContain(decoyMarker);
    });

    it("should apply the package's schema when setup.sh runs from another directory", () => {
        const run = runWithStubbedPsql("setup.sh", callerDirectoryWithDecoy());

        expect(run.status).toEqual(0);
        expect(run.captured).toContain(packageSchema());
        expect(run.captured).not.toContain(decoyMarker);
    });

    it("should fail when upgrade.sh has no setup.sql beside it", () => {
        const lonely = mkdtempSync(join(tmpdir(), "jinaga-lonely-"));
        copyFileSync(join(packageRoot, "upgrade.sh"), join(lonely, "upgrade.sh"));

        const run = runWithStubbedPsql("upgrade.sh", callerDirectoryWithDecoy(), lonely);

        expect(run.status).not.toEqual(0);
        expect(run.captured).not.toContain(decoyMarker);
    });

    it("should fail when setup.sh has no setup.sql beside it", () => {
        const lonely = mkdtempSync(join(tmpdir(), "jinaga-lonely-"));
        copyFileSync(join(packageRoot, "setup.sh"), join(lonely, "setup.sh"));

        const run = runWithStubbedPsql("setup.sh", callerDirectoryWithDecoy(), lonely);

        expect(run.status).not.toEqual(0);
        expect(run.captured).not.toContain(decoyMarker);
    });
});
