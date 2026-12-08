import bencode from "bencode";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { buildTorrent, matchFiles, partitionAssets, releaseDownloadUrl, tagFromRef, TRACKERS } from "../src/torrent.ts";

function bytes(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

function fixtureDir(): string {
    const dir = mkdtempSync(join(tmpdir(), "action-torrent-"));
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", "one.txt"), "hello\n");
    writeFileSync(join(dir, "a", "two.bin"), "world\n");
    return dir;
}

describe("tagFromRef", () => {
    it("returns the tag of a tag ref", () => {
        assert.equal(tagFromRef("refs/tags/v1.2.3"), "v1.2.3");
    });

    it("rejects a branch ref", () => {
        assert.throws(() => tagFromRef("refs/heads/master"), /Expected a tag ref, got "refs\/heads\/master"/);
    });
});

describe("releaseDownloadUrl", () => {
    it("points at the release asset named after the file", () => {
        const release = { serverUrl: "https://github.example", owner: "o", repo: "r", tag: "v1" };
        assert.equal(
            releaseDownloadUrl(release, "dist/index.js"),
            "https://github.example/o/r/releases/download/v1/index.js",
        );
    });
});

describe("matchFiles", () => {
    it("lists a file matched by two patterns once", () => {
        const files = matchFiles(["a/one.txt", "a/*"], fixtureDir());
        assert.deepEqual(files.toSorted(), ["a/one.txt", "a/two.bin"]);
    });

    it("names the pattern that matched nothing", () => {
        assert.throws(
            () => matchFiles(["a/*", "missing/*"], fixtureDir()),
            /No files matched the pattern: missing\/\*/,
        );
    });

    it("skips directories", () => {
        assert.throws(() => matchFiles(["a"], fixtureDir()), /No files matched the pattern: a$/);
    });
});

describe("partitionAssets", () => {
    it("skips torrent assets and assets that already have a torrent", () => {
        const assets = [{ name: "a.zip" }, { name: "a.zip.torrent" }, { name: "b.zip" }, { name: "c.torrent" }];
        const { pending, skipped } = partitionAssets(assets);
        assert.deepEqual(
            pending.map((asset) => asset.name),
            ["b.zip"],
        );
        assert.deepEqual(
            skipped.map((asset) => asset.name),
            ["a.zip", "a.zip.torrent", "c.torrent"],
        );
    });
});

describe("buildTorrent", () => {
    it("carries the web seeds, the trackers and every file", async () => {
        const dir = fixtureDir();
        const seeds = ["https://example.com/one.txt", "https://example.com/two.bin"];
        // bencode 4.0.1 throws on dictionaries when given a text encoding, so strings decode as bytes.
        const torrent: unknown = bencode.decode(
            await buildTorrent([join(dir, "a", "one.txt"), join(dir, "a", "two.bin")], seeds),
        );

        assert.partialDeepStrictEqual(torrent, {
            "url-list": seeds.map(bytes),
            "announce-list": [TRACKERS.map(bytes)],
            info: {
                files: [
                    { path: [bytes("one.txt")], length: 6 },
                    { path: [bytes("two.bin")], length: 6 },
                ],
            },
        });
    });
});
