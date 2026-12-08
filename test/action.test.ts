// Runs the committed bundle the way the runner does: `node dist/index.js` with inputs in INPUT_* variables.
import bencode from "bencode";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buffer } from "node:stream/consumers";
import { after, before, describe, it } from "node:test";
import { DEFAULT_TRACKERS } from "../src/torrent.ts";

const BUNDLE = join(import.meta.dirname, "..", "dist", "index.js");
const RUN_TIMEOUT_MS = 60_000;

interface RunResult {
    status: number | null;
    stdout: string;
    cwd: string;
    /** The `torrents` output, one path per line. */
    torrents: string[];
}

function bytes(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

function workspace(): string {
    const cwd = mkdtempSync(join(tmpdir(), "action-torrent-e2e-"));
    mkdirSync(join(cwd, "a"));
    mkdirSync(join(cwd, "b"));
    writeFileSync(join(cwd, "a", "one.txt"), "hello\n");
    writeFileSync(join(cwd, "a", "two.bin"), "world\n");
    writeFileSync(join(cwd, "b", "one.txt"), "again\n");
    writeFileSync(join(cwd, "b", "my file.txt"), "spaced\n");
    return cwd;
}

/** Reads one output from a GITHUB_OUTPUT file, written as `name<<delimiter`, the value, then `delimiter`. */
function readOutput(file: string, name: string): string[] {
    const lines = readFileSync(file, "utf8").split("\n");
    const start = lines.findIndex((line) => line.startsWith(`${name}<<`));
    assert.notEqual(start, -1, `output ${name} not set`);
    const delimiter = lines[start]?.slice(name.length + 2);
    const end = lines.indexOf(delimiter ?? "", start + 1);
    return lines.slice(start + 1, end).filter(Boolean);
}

async function runAction(
    inputs: Record<string, string>,
    extraEnv: Record<string, string> = {},
    cwd = workspace(),
): Promise<RunResult> {
    const outputFile = join(cwd, "github-output");
    writeFileSync(outputFile, "");
    // A fresh environment, so a CI runner's own GITHUB_* variables cannot leak into the action under test.
    const env: Record<string, string> = {
        GITHUB_REF: "refs/tags/v9",
        GITHUB_REPOSITORY: "owner/repo",
        GITHUB_SERVER_URL: "https://github.example",
        GITHUB_OUTPUT: outputFile,
        INPUT_TOKEN: "test-token",
        INPUT_LOCAL: "true",
        INPUT_ONEFILE: "false",
        ...extraEnv,
    };
    for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value;
    const child = spawn(process.execPath, [BUNDLE], { cwd, env, timeout: RUN_TIMEOUT_MS });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    const torrents = status === 0 ? readOutput(outputFile, "torrents") : [];
    return { status, stdout, cwd, torrents };
}

function decoded(path: string): unknown {
    return bencode.decode(readFileSync(path));
}

describe("local mode", () => {
    it("writes one torrent per matched file and lists them in the output", async () => {
        const { status, stdout, cwd, torrents } = await runAction({ files: "a/*\n" });
        assert.equal(status, 0, stdout);
        assert.deepEqual(torrents.toSorted(), ["torrents/one.txt.torrent", "torrents/two.bin.torrent"]);
        assert.partialDeepStrictEqual(decoded(join(cwd, "torrents", "one.txt.torrent")), {
            "url-list": [bytes("https://github.example/owner/repo/releases/download/v9/one.txt")],
            "announce-list": [DEFAULT_TRACKERS.map(bytes)],
            info: { name: bytes("one.txt"), length: 6 },
        });
    });

    it("uses the trackers input", async () => {
        const trackers = ["udp://tracker.example:6969/announce", "https://tracker.example/announce"];
        const { status, stdout, cwd } = await runAction({ files: "a/one.txt", trackers: trackers.join("\n") });
        assert.equal(status, 0, stdout);
        assert.partialDeepStrictEqual(decoded(join(cwd, "torrents", "one.txt.torrent")), {
            "announce-list": [trackers.map(bytes)],
        });
    });

    it("names a onefile torrent after the repository and tag, without web seeds for several files", async () => {
        const { status, stdout, cwd, torrents } = await runAction({ files: "a/one.txt\na/*", onefile: "true" });
        assert.equal(status, 0, stdout);
        assert.deepEqual(torrents, ["torrents/repo-v9.torrent"]);
        assert.match(stdout, /::warning::A torrent of several files cannot be web-seeded/);
        const torrent = decoded(join(cwd, "torrents", "repo-v9.torrent"));
        assert.partialDeepStrictEqual(torrent, { info: { name: bytes("repo-v9") } });
        assert.ok(typeof torrent === "object" && torrent !== null && !("url-list" in torrent));
    });

    it("web-seeds a onefile torrent of a single file", async () => {
        const { status, stdout, cwd } = await runAction({ files: "a/one.txt", onefile: "true" });
        assert.equal(status, 0, stdout);
        assert.partialDeepStrictEqual(decoded(join(cwd, "torrents", "repo-v9.torrent")), {
            "url-list": [bytes("https://github.example/owner/repo/releases/download/v9/one.txt")],
        });
    });

    it("warns about a file name GitHub may rename", async () => {
        const { status, stdout } = await runAction({ files: "b/my file.txt" });
        assert.equal(status, 0, stdout);
        assert.match(stdout, /::warning::GitHub may rename the asset "my file.txt"/);
    });

    it("fails on two files with one name", async () => {
        const { status, stdout } = await runAction({ files: "a/one.txt\nb/one.txt" });
        assert.equal(status, 1);
        assert.match(stdout, /::error::.*Two files share the release asset name "one.txt": a\/one.txt and b\/one.txt/);
    });

    it("fails on a branch ref", async () => {
        const { status, stdout } = await runAction({ files: "a/*" }, { GITHUB_REF: "refs/heads/master" });
        assert.equal(status, 1);
        assert.match(stdout, /::error::.*Expected a tag ref, got "refs\/heads\/master"/);
    });

    it("fails when a pattern matches nothing", async () => {
        const { status, stdout } = await runAction({ files: "a/*\nmissing/*" });
        assert.equal(status, 1);
        assert.match(stdout, /::error::.*No files matched the pattern: missing\/\*/);
    });

    it("fails without files", async () => {
        const { status, stdout } = await runAction({});
        assert.equal(status, 1);
        assert.match(stdout, /::error::.*Input 'files' is required/);
    });
});

describe("remote mode", () => {
    const assetContent = new Uint8Array(100_000).map((_, i) => i % 256);
    const requests: string[] = [];
    const uploads = new Map<string, Buffer>();
    // handle() answers every request itself, errors included, so nothing awaits its promise.
    const server = createServer((request, response) => void handle(request, response));
    let base = "";

    function release(): object {
        const asset = (id: number, name: string): object => ({
            id,
            name,
            size: assetContent.length,
            browser_download_url: `${base}/download/${name}`,
        });
        return {
            id: 7,
            upload_url: `${base}/uploads/repos/owner/repo/releases/7/assets{?name,label}`,
            assets: [asset(10, "a.bin"), asset(11, "b.bin"), asset(12, "b.bin.torrent")],
        };
    }

    async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", base);
        requests.push(`${request.method} ${url.pathname}`);
        if (request.headers.authorization !== "token test-token") {
            response.writeHead(401).end();
            return;
        }
        const body = await buffer(request);
        const json = (status: number, payload: object): void => {
            response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(payload));
        };
        switch (`${request.method} ${url.pathname}`) {
            case "GET /repos/owner/repo/releases/tags/v9":
            case "GET /repos/owner/repo/releases/7":
                json(200, release());
                return;
            case "GET /repos/owner/repo/releases/assets/10":
                response.writeHead(200, { "content-type": "application/octet-stream" }).end(assetContent);
                return;
            case "POST /uploads/repos/owner/repo/releases/7/assets":
                uploads.set(url.searchParams.get("name") ?? "", body);
                json(201, { id: 99 });
                return;
            default:
                json(404, { message: "Not Found" });
        }
    }

    before(async () => {
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        const address = server.address();
        assert.ok(typeof address === "object" && address !== null);
        base = `http://127.0.0.1:${address.port}`;
    });

    after(() => {
        server.close();
    });

    it("streams each asset into a torrent, uploads it, and skips assets that have one", async () => {
        requests.length = 0;
        uploads.clear();
        const { status, stdout, torrents } = await runAction({ local: "false" }, { GITHUB_API_URL: base });
        assert.equal(status, 0, stdout);
        assert.deepEqual(torrents, ["torrents/a.bin.torrent"]);
        assert.deepEqual([...uploads.keys()], ["a.bin.torrent"]);
        assert.ok(!requests.includes("GET /repos/owner/repo/releases/assets/11"));
        assert.partialDeepStrictEqual(bencode.decode(uploads.get("a.bin.torrent") ?? Buffer.alloc(0)), {
            "url-list": [bytes(`${base}/download/a.bin`)],
            info: { name: bytes("a.bin"), length: assetContent.length },
        });
    });

    it("uses the release a release event names", async () => {
        requests.length = 0;
        const cwd = workspace();
        const eventPath = join(cwd, "event.json");
        writeFileSync(eventPath, JSON.stringify({ release: { id: 7 } }));
        const { status, stdout } = await runAction(
            { local: "false" },
            { GITHUB_API_URL: base, GITHUB_EVENT_NAME: "release", GITHUB_EVENT_PATH: eventPath },
            cwd,
        );
        assert.equal(status, 0, stdout);
        assert.ok(requests.includes("GET /repos/owner/repo/releases/7"), requests.join(", "));
        assert.ok(!requests.includes("GET /repos/owner/repo/releases/tags/v9"));
    });

    it("fails when the release does not exist", async () => {
        const { status, stdout } = await runAction(
            { local: "false" },
            { GITHUB_API_URL: base, GITHUB_REF: "refs/tags/v404" },
        );
        assert.equal(status, 1);
        assert.match(stdout, /::error::.*Not Found/);
    });
});
