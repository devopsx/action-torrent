import bencode from "bencode";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
    DEFAULT_TRACKERS,
    assertUniqueNames,
    buildTorrent,
    buildTorrentFromStream,
    matchFiles,
    mayBeRenamedOnUpload,
    partitionAssets,
    pieceLength,
    releaseDownloadUrl,
    tagFromRef,
} from "../src/torrent.ts";

function bytes(text: string): Uint8Array {
    return new TextEncoder().encode(text);
}

// bencode 4.0.1 throws on dictionaries when given a text encoding, so strings decode as bytes.
function decode(torrent: Uint8Array): unknown {
    return bencode.decode(torrent);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null;
}

function info(torrent: Uint8Array): Record<string, unknown> {
    const decoded = decode(torrent);
    assert.ok(isRecord(decoded) && isRecord(decoded.info));
    return decoded.info;
}

function infoHash(torrent: Uint8Array): string {
    return createHash("sha1")
        .update(bencode.encode(info(torrent)))
        .digest("hex");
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
    const release = { serverUrl: "https://github.example", owner: "o", repo: "r", tag: "v1" };

    it("points at the release asset named after the file", () => {
        assert.equal(
            releaseDownloadUrl(release, "dist/index.js"),
            "https://github.example/o/r/releases/download/v1/index.js",
        );
    });

    it("percent-encodes the file name", () => {
        assert.equal(releaseDownloadUrl(release, "a b#c"), "https://github.example/o/r/releases/download/v1/a%20b%23c");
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

describe("assertUniqueNames", () => {
    it("accepts distinct names", () => {
        assertUniqueNames(["a/index.js", "b/index.ts"]);
    });

    it("names both files that share a name", () => {
        assert.throws(
            () => assertUniqueNames(["a/index.js", "b/x.txt", "b/index.js"]),
            /"index.js": a\/index.js and b\/index.js/,
        );
    });
});

describe("mayBeRenamedOnUpload", () => {
    it("accepts letters, digits, dots, dashes and underscores", () => {
        assert.equal(mayBeRenamedOnUpload("dir with space/app_v1.2-linux.tar.gz"), false);
    });

    for (const name of ["my file.zip", "a+b.zip", "café.zip", ".hidden", "trailing."]) {
        it(`flags ${JSON.stringify(name)}`, () => {
            assert.equal(mayBeRenamedOnUpload(name), true);
        });
    }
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

describe("pieceLength", () => {
    it("never goes below 16 KiB", () => {
        assert.equal(pieceLength(0), 16_384);
    });

    it("grows with the file", () => {
        assert.equal(pieceLength(1024 ** 3), 1024 ** 2);
    });
});

describe("buildTorrent", () => {
    it("carries the web seeds, the trackers, the name and every file", async () => {
        const dir = fixtureDir();
        const webSeeds = ["https://example.com/one.txt", "https://example.com/two.bin"];
        const torrent = await buildTorrent([join(dir, "a", "one.txt"), join(dir, "a", "two.bin")], {
            trackers: DEFAULT_TRACKERS,
            webSeeds,
            name: "bundle",
        });

        assert.partialDeepStrictEqual(decode(torrent), {
            "url-list": webSeeds.map(bytes),
            "announce-list": [DEFAULT_TRACKERS.map(bytes)],
            info: {
                name: bytes("bundle"),
                files: [
                    { path: [bytes("one.txt")], length: 6 },
                    { path: [bytes("two.bin")], length: 6 },
                ],
            },
        });
    });

    it("uses the given trackers", async () => {
        const dir = fixtureDir();
        const trackers = ["udp://tracker.example:6969/announce"];
        const torrent = await buildTorrent([join(dir, "a", "one.txt")], { trackers, webSeeds: [] });
        assert.partialDeepStrictEqual(decode(torrent), { "announce-list": [trackers.map(bytes)] });
    });
});

describe("buildTorrentFromStream", () => {
    it("matches a torrent built from the same file on disk", async () => {
        const dir = fixtureDir();
        const file = join(dir, "big.bin");
        // Large enough for a piece length above the minimum, so a wrong piece length shows.
        const size = 40 * 1024 ** 2 + 123;
        const content = new Uint8Array(size);
        for (let i = 0; i < size; i++) content[i] = (i * 31) % 251;
        writeFileSync(file, content);
        const options = { trackers: DEFAULT_TRACKERS, webSeeds: ["https://example.com/big.bin"], name: "big.bin" };

        const fromFile = await buildTorrent([file], options);
        const fromStream = await buildTorrentFromStream(createReadStream(file), size, options);
        // Info hashes, not the dictionaries: a failed deep comparison would diff megabytes of piece hashes.
        assert.equal(infoHash(fromStream), infoHash(fromFile));
        assert.equal(info(fromStream)["piece length"], pieceLength(size));
    });
});
