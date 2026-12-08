import * as core from "@actions/core";
import * as github from "@actions/github";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { buildTorrent, matchFiles, partitionAssets, releaseDownloadUrl, tagFromRef } from "./torrent.ts";

type Octokit = ReturnType<typeof github.getOctokit>;

const OUTPUT_DIR = "torrents";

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
    const torrentPath = join(OUTPUT_DIR, outputFileName);
    await writeFile(torrentPath, await buildTorrent(filePaths, webSeeds));
    core.info(`Torrent created: ${torrentPath}`);
    return torrentPath;
}

async function processLocalFiles(): Promise<void> {
    const { owner, repo } = github.context.repo;
    const release = { serverUrl: github.context.serverUrl, owner, repo, tag: tagFromRef(github.context.ref) };
    const patterns = core.getMultilineInput("files");
    if (patterns.length === 0) {
        throw new Error("Input 'files' is required when 'local' is true.");
    }
    const files = matchFiles(patterns);
    const webSeed = (file: string): string => releaseDownloadUrl(release, file);

    if (core.getBooleanInput("onefile")) {
        await writeTorrent(files, `${repo}-${release.tag}.torrent`, files.map(webSeed));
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
    const tag = tagFromRef(github.context.ref);
    const release = await octokit.rest.repos.getReleaseByTag({ owner, repo, tag });
    const { pending, skipped } = partitionAssets(release.data.assets);
    for (const asset of skipped) core.info(`Skipping ${asset.name}: torrent asset or already has one.`);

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
