import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { join, resolve } from "path";

// setup.sh and upgrade.sh are shipped in the package, and they read other files
// that sit beside them: the schema, the grant list, the repair script. A file
// the scripts read but the package leaves out is invisible in the repository,
// where every file is present, and fails only for someone who installed the
// package. 4.0.0, 3.10.1 and 3.10.0 shipped upgrade.sh without the grant.sql it
// reads.
//
// This asks npm what the package would contain, then follows each shipped
// script to the files it names beside itself and checks that every one of them
// is in that list. It does not list the files it expects, so a new file a
// script reads breaks it until the package includes that file.

const repositoryRoot = resolve(__dirname, "..", "..");

interface PackedFile {
    readonly path: string;
}

function packedPaths(): string[] {
    // --ignore-scripts skips prepack, which would rebuild and run every test.
    const output = execFileSync(
        "npm",
        ["pack", "--dry-run", "--json", "--ignore-scripts"],
        { cwd: repositoryRoot, encoding: "utf8", shell: process.platform === "win32" }
    );
    const files: PackedFile[] = JSON.parse(output)[0].files;
    return files.map(file => file.path);
}

// The files a script names relative to its own directory, as $SCRIPT_DIR/name
// or ${SCRIPT_DIR}/name.
function siblingFilesRead(script: string): string[] {
    const text = readFileSync(join(repositoryRoot, script), "utf8");
    const pattern = /\$\{?SCRIPT_DIR\}?\/([A-Za-z0-9._-]+)/g;
    const names = new Set<string>();
    for (const match of text.matchAll(pattern)) {
        names.add(match[1]);
    }
    return Array.from(names);
}

describe("the published package", () => {
    const packed = packedPaths();
    const shippedScripts = packed.filter(path => path.endsWith(".sh") && !path.includes("/"));

    it("ships the setup and upgrade scripts", () => {
        expect(shippedScripts).toEqual(expect.arrayContaining(["setup.sh", "upgrade.sh"]));
    });

    it.each(["setup.sh", "upgrade.sh"])("includes every file %s reads beside itself", script => {
        const read = siblingFilesRead(script);
        expect(read.length).toBeGreaterThan(0);
        const missing = read.filter(name => !packed.includes(name));
        expect(missing).toEqual([]);
    });
});
