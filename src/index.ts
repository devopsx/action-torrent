import * as core from "@actions/core";
import * as github from "@actions/github";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import {
    DEFAULT_TRACKERS,
    assertUniqueNames,
    buildTorrent,
    buildTorrentFromStream,
    matchFiles,
    mayBeRenamedOnUpload,
    partitionAssets,
    releaseDownloadUrl,
    tagFromRef,
} from "./torrent.ts";

type Octokit = ReturnType<typeof github.getOctokit>;

interface Asset {
    id: number;
    name: string;
    size: number;
    browser_download_url: string;
}

interface Release {
    id: number;
    upload_url: string;
    assets: Asset[];
}

const OUTPUT_DIR = "torrents";

function trackers(): string[] {
    const listed = core.getMultilineInput("trackers");
    return listed.length > 0 ? listed : DEFAULT_TRACKERS;
}

async function saveTorrent(torrent: Uint8Array, fileName: string): Promise<string> {
    const torrentPath = join(OUTPUT_DIR, fileName);
    await writeFile(torrentPath, torrent);
    core.info(`Torrent created: ${torrentPath}`);
    return torrentPath;
}

async function processLocalFiles(): Promise<string[]> {
    const { owner, repo } = github.context.repo;
    const release = { serverUrl: github.context.serverUrl, owner, repo, tag: tagFromRef(github.context.ref) };
    const patterns = core.getMultilineInput("files");
    if (patterns.length === 0) {
        throw new Error("Input 'files' is required when 'local' is true.");
    }
    const files = matchFiles(patterns);
    assertUniqueNames(files);
    for (const file of files.filter(mayBeRenamedOnUpload)) {
        core.warning(`GitHub may rename the asset "${basename(file)}" on upload, which breaks its web seed.`);
    }
    const webSeed = (file: string): string => releaseDownloadUrl(release, file);

    if (core.getBooleanInput("onefile")) {
        const name = `${repo}-${release.tag}`;
        // BEP 19: a multi-file torrent's web seed must serve <url>/<name>/<path>, and release assets are flat.
        const webSeeds = files.length === 1 ? files.map(webSeed) : [];
        if (webSeeds.length === 0) {
            core.warning("A torrent of several files cannot be web-seeded from release assets; it has no web seeds.");
        }
        const torrent = await buildTorrent(files, { trackers: trackers(), webSeeds, name });
        return [await saveTorrent(torrent, `${name}.torrent`)];
    }
    const torrentForFile = async (file: string): Promise<string> => {
        const torrent = await buildTorrent([file], { trackers: trackers(), webSeeds: [webSeed(file)] });
        return saveTorrent(torrent, `${basename(file)}.torrent`);
    };
    const written: string[] = [];
    for (const file of files) {
        // One file at a time: hashing several large files at once contends for the same disk.
        // oxlint-disable-next-line no-await-in-loop
        written.push(await torrentForFile(file));
    }
    return written;
}

async function findRelease(octokit: Octokit): Promise<Release> {
    const { owner, repo } = github.context.repo;
    // A release event names its release, which also covers drafts that a lookup by tag cannot find.
    const eventRelease: unknown = github.context.payload.release;
    if (typeof eventRelease === "object" && eventRelease !== null && "id" in eventRelease) {
        const { id } = eventRelease;
        if (typeof id === "number") {
            return (await octokit.rest.repos.getRelease({ owner, repo, release_id: id })).data;
        }
    }
    const tag = tagFromRef(github.context.ref);
    return (await octokit.rest.repos.getReleaseByTag({ owner, repo, tag })).data;
}

async function downloadStream(octokit: Octokit, asset: Asset): Promise<Readable> {
    const { owner, repo } = github.context.repo;
    const response = await octokit.rest.repos.getReleaseAsset({
        owner,
        repo,
        asset_id: asset.id,
        headers: { accept: "application/octet-stream" },
        request: { parseSuccessResponseBody: false },
    });
    // With parseSuccessResponseBody off, Octokit hands back the raw fetch body; its declared type is still the JSON shape.
    const body: unknown = response.data;
    if (!(body instanceof ReadableStream)) {
        throw new TypeError(`Expected a stream for release asset ${asset.name}, got ${typeof body}.`);
    }
    return Readable.fromWeb(body);
}

async function uploadAsset(octokit: Octokit, release: Release, filePath: string): Promise<void> {
    const content = await readFile(filePath);
    // The release's own upload URL template: the uploadReleaseAsset endpoint pins github.com's upload host,
    // which GitHub Enterprise Server does not serve.
    await octokit.request({
        method: "POST",
        url: release.upload_url,
        name: basename(filePath),
        data: content,
        headers: {
            "content-type": "application/octet-stream",
            "content-length": content.length,
        },
    });
    core.info(`Uploaded ${basename(filePath)} to release assets.`);
}

async function processReleaseAsset(octokit: Octokit, release: Release, asset: Asset): Promise<string> {
    const stream = await downloadStream(octokit, asset);
    const torrent = await buildTorrentFromStream(stream, asset.size, {
        trackers: trackers(),
        webSeeds: [asset.browser_download_url],
        name: asset.name,
    });
    const torrentPath = await saveTorrent(torrent, `${asset.name}.torrent`);
    await uploadAsset(octokit, release, torrentPath);
    return torrentPath;
}

async function processReleaseAssets(octokit: Octokit): Promise<string[]> {
    const release = await findRelease(octokit);
    const { pending, skipped } = partitionAssets(release.assets);
    for (const asset of skipped) core.info(`Skipping ${asset.name}: torrent asset or already has one.`);

    const written: string[] = [];
    for (const asset of pending) {
        // One asset at a time: bounds the runner's bandwidth and memory to a single transfer.
        // oxlint-disable-next-line no-await-in-loop
        written.push(await processReleaseAsset(octokit, release, asset));
    }
    return written;
}

async function run(): Promise<void> {
    try {
        await mkdir(OUTPUT_DIR, { recursive: true });
        const written = core.getBooleanInput("local")
            ? await processLocalFiles()
            : await processReleaseAssets(github.getOctokit(core.getInput("token", { required: true })));
        core.setOutput("torrents", written.join("\n"));
        core.info("All files processed.");
    } catch (error) {
        core.setFailed(error instanceof Error ? error : String(error));
    }
}

// The runner waits for the event loop to drain; run() reports every failure through setFailed.
void run();
