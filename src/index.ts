import * as core from "@actions/core";
import * as github from "@actions/github";
import createTorrent, { type CreateTorrentOptions } from "create-torrent";
import { globSync } from "glob";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

type Octokit = ReturnType<typeof github.getOctokit>;

const OUTPUT_DIR = "torrents";
const TAG_REF_PREFIX = "refs/tags/";

// source: https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt
// see https://github.com/ngosang/trackerslist
const TRACKERS = [
    "udp://tracker.opentrackr.org:1337/announce",
    "udp://open.tracker.cl:1337/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://tracker-udp.gbitt.info:80/announce",
    "udp://explodie.org:6969/announce",
    "udp://exodus.desync.com:6969/announce",
    "https://tracker.tamersunion.org:443/announce",
    "http://tracker1.bt.moack.co.kr:80/announce",
    "udp://tracker.tiny-vps.com:6969/announce",
    "udp://tracker.bittor.pw:1337/announce",
    "udp://opentracker.io:6969/announce",
    "udp://new-line.net:6969/announce",
    "udp://bt2.archive.org:6969/announce",
    "udp://bt1.archive.org:6969/announce",
    "http://tracker2.dler.org:80/announce",
    "udp://wepzone.net:6969/announce",
    "udp://ttk2.nbaonlineservice.com:6969/announce",
    "udp://tracker1.myporn.club:9337/announce",
];

function currentTag(): string {
    const { ref } = github.context;
    if (!ref.startsWith(TAG_REF_PREFIX)) {
        throw new Error(`Expected a tag ref, got "${ref}". Run this action on a tag push.`);
    }
    return ref.slice(TAG_REF_PREFIX.length);
}

async function downloadAsset(octokit: Octokit, assetId: number, outputPath: string): Promise<void> {
    const { owner, repo } = github.context.repo;
    const asset = await octokit.rest.repos.getReleaseAsset({
        owner,
        repo,
        asset_id: assetId,
        headers: { accept: "application/octet-stream" },
        request: { parseSuccessResponseBody: false },
    });
    // With parseSuccessResponseBody off, Octokit hands back the raw fetch body; its declared type is still the JSON shape.
    const body: unknown = asset.data;
    if (!(body instanceof ReadableStream)) {
        throw new TypeError(`Expected a stream for release asset ${assetId}, got ${typeof body}.`);
    }
    await pipeline(Readable.fromWeb(body), createWriteStream(outputPath));
    core.info(`Downloaded ${outputPath}`);
}

async function uploadAsset(octokit: Octokit, releaseId: number, filePath: string): Promise<void> {
    const { owner, repo } = github.context.repo;
    const content = await readFile(filePath);
    await octokit.rest.repos.uploadReleaseAsset({
        owner,
        repo,
        release_id: releaseId,
        name: basename(filePath),
        // The endpoint types `data` as string; Octokit sends a Buffer body unchanged, which keeps binary content intact.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        data: content as unknown as string,
        headers: {
            "content-type": "application/octet-stream",
            "content-length": content.length,
        },
    });
    core.info(`Uploaded ${basename(filePath)} to release assets.`);
}

async function writeTorrent(filePaths: string[], outputFileName: string, webSeeds: string[]): Promise<string> {
    const options: CreateTorrentOptions = {
        urlList: webSeeds,
        announceList: [TRACKERS],
    };
    const torrent = await new Promise<Uint8Array>((resolve, reject) => {
        createTorrent(filePaths, options, (err, result) => (err ? reject(err) : resolve(result)));
    });
    const torrentPath = join(OUTPUT_DIR, outputFileName);
    await writeFile(torrentPath, torrent);
    core.info(`Torrent created: ${torrentPath}`);
    return torrentPath;
}

function matchFiles(patterns: string[]): string[] {
    const files = new Set<string>();
    for (const pattern of patterns) {
        const matched = globSync(pattern, { nodir: true });
        if (matched.length === 0) {
            throw new Error(`No files matched the pattern: ${pattern}`);
        }
        for (const file of matched) files.add(file);
    }
    return [...files];
}

async function processLocalFiles(): Promise<void> {
    const { owner, repo } = github.context.repo;
    const tag = currentTag();
    const patterns = core.getMultilineInput("files");
    if (patterns.length === 0) {
        throw new Error("Input 'files' is required when 'local' is true.");
    }
    const files = matchFiles(patterns);
    const webSeed = (file: string): string =>
        `${github.context.serverUrl}/${owner}/${repo}/releases/download/${tag}/${basename(file)}`;

    if (core.getBooleanInput("onefile")) {
        await writeTorrent(files, `${repo}-${tag}.torrent`, files.map(webSeed));
        return;
    }
    for (const file of files) {
        // One file at a time: hashing several large files at once contends for the same disk.
        // oxlint-disable-next-line no-await-in-loop
        await writeTorrent([file], `${basename(file)}.torrent`, [webSeed(file)]);
    }
}

async function processReleaseAssets(octokit: Octokit): Promise<void> {
    const { owner, repo } = github.context.repo;
    const tag = currentTag();
    const release = await octokit.rest.repos.getReleaseByTag({ owner, repo, tag });
    const assetNames = new Set(release.data.assets.map((asset) => asset.name));
    // A torrent asset is output, not input; an existing torrent means a rerun already handled this asset.
    const pending = release.data.assets.filter((asset) => {
        const skip = asset.name.endsWith(".torrent") || assetNames.has(`${asset.name}.torrent`);
        if (skip) core.info(`Skipping ${asset.name}: torrent asset or already has one.`);
        return !skip;
    });

    for (const asset of pending) {
        // One asset at a time: each is downloaded in full to the runner's disk before hashing.
        // oxlint-disable-next-line no-await-in-loop
        await processReleaseAsset(octokit, release.data.id, asset);
    }
}

async function processReleaseAsset(
    octokit: Octokit,
    releaseId: number,
    asset: { id: number; name: string; browser_download_url: string },
): Promise<void> {
    const filePath = join(OUTPUT_DIR, asset.name);
    await downloadAsset(octokit, asset.id, filePath);
    const torrentPath = await writeTorrent([filePath], `${asset.name}.torrent`, [asset.browser_download_url]);
    await uploadAsset(octokit, releaseId, torrentPath);
}

async function run(): Promise<void> {
    try {
        await mkdir(OUTPUT_DIR, { recursive: true });
        if (core.getBooleanInput("local")) {
            await processLocalFiles();
        } else {
            await processReleaseAssets(github.getOctokit(core.getInput("token", { required: true })));
        }
        core.info("All files processed.");
    } catch (error) {
        core.setFailed(error instanceof Error ? error : String(error));
    }
}

// The runner waits for the event loop to drain; run() reports every failure through setFailed.
void run();
