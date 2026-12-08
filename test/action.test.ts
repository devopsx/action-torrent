// Runs the committed bundle the way the runner does: `node dist/index.js` with inputs in INPUT_* variables.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

const BUNDLE = join(import.meta.dirname, "..", "dist", "index.js");

interface RunResult {
    status: number | null;
    stdout: string;
    cwd: string;
}

function runAction(inputs: Record<string, string>, ref = "refs/tags/v9"): RunResult {
    const cwd = mkdtempSync(join(tmpdir(), "action-torrent-e2e-"));
    mkdirSync(join(cwd, "a"));
    writeFileSync(join(cwd, "a", "one.txt"), "hello\n");
    writeFileSync(join(cwd, "a", "two.bin"), "world\n");
    // A fresh environment, so a CI runner's own GITHUB_* variables cannot leak into the action under test.
    const env: Record<string, string> = {
        GITHUB_REF: ref,
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_SERVER_URL: "https://github.example",
        INPUT_TOKEN: "unused",
        INPUT_LOCAL: "true",
        INPUT_ONEFILE: "false",
    };
    for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
    const result = spawnSync(process.execPath, [BUNDLE], { cwd, env, encoding: "utf8", timeout: 60_000 });
    return { status: result.status, stdout: result.stdout, cwd };
}

describe("local mode", () => {
    it("writes one torrent per matched file", () => {
        const { status, stdout, cwd } = runAction({ files: "a/*\n" });
        assert.equal(status, 0, stdout);
        assert.deepEqual(readdirSync(join(cwd, "torrents")).toSorted(), ["one.txt.torrent", "two.bin.torrent"]);
    });

    it("writes a single torrent named after the repository and tag with onefile", () => {
        const { status, stdout, cwd } = runAction({ files: "a/one.txt\na/*", onefile: "true" });
        assert.equal(status, 0, stdout);
        assert.deepEqual(readdirSync(join(cwd, "torrents")), ["repo-v9.torrent"]);
    });

    it("fails on a branch ref", () => {
        const { status, stdout } = runAction({ files: "a/*" }, "refs/heads/master");
        assert.equal(status, 1);
        assert.match(stdout, /::error::.*Expected a tag ref, got "refs\/heads\/master"/);
    });

    it("fails when a pattern matches nothing", () => {
        const { status, stdout } = runAction({ files: "a/*\nmissing/*" });
        assert.equal(status, 1);
        assert.match(stdout, /::error::.*No files matched the pattern: missing\/\*/);
    });

    it("fails without files", () => {
        const { status, stdout } = runAction({});
        assert.equal(status, 1);
        assert.match(stdout, /::error::.*Input 'files' is required/);
    });
});
