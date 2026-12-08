import createTorrent, { type CreateTorrentOptions } from "create-torrent";
import { globSync } from "glob";
import { basename } from "node:path";

const TAG_REF_PREFIX = "refs/tags/";

// source: https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt
// see https://github.com/ngosang/trackerslist
export const TRACKERS = [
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

export interface ReleaseLocation {
    serverUrl: string;
    owner: string;
    repo: string;
    tag: string;
}

export function tagFromRef(ref: string): string {
    if (!ref.startsWith(TAG_REF_PREFIX)) {
        throw new Error(`Expected a tag ref, got "${ref}". Run this action on a tag push.`);
    }
    return ref.slice(TAG_REF_PREFIX.length);
}

export function releaseDownloadUrl({ serverUrl, owner, repo, tag }: ReleaseLocation, file: string): string {
    return `${serverUrl}/${owner}/${repo}/releases/download/${tag}/${basename(file)}`;
}

/** Expands each glob; every pattern must match at least one file. Files matched twice are listed once. */
export function matchFiles(patterns: string[], cwd?: string): string[] {
    const files = new Set<string>();
    for (const pattern of patterns) {
        const matched = globSync(pattern, { nodir: true, cwd });
        if (matched.length === 0) {
            throw new Error(`No files matched the pattern: ${pattern}`);
        }
        for (const file of matched) files.add(file);
    }
    return [...files];
}

/**
 * Splits release assets into those that need a torrent and those to skip: a torrent asset is output, not input,
 * and an asset whose torrent already exists was handled by an earlier run.
 */
export function partitionAssets<T extends { name: string }>(assets: T[]): { pending: T[]; skipped: T[] } {
    const names = new Set(assets.map((asset) => asset.name));
    const pending: T[] = [];
    const skipped: T[] = [];
    for (const asset of assets) {
        const skip = asset.name.endsWith(".torrent") || names.has(`${asset.name}.torrent`);
        (skip ? skipped : pending).push(asset);
    }
    return { pending, skipped };
}

export async function buildTorrent(filePaths: string[], webSeeds: string[]): Promise<Uint8Array> {
    const options: CreateTorrentOptions = {
        urlList: webSeeds,
        announceList: [TRACKERS],
    };
    return new Promise<Uint8Array>((resolve, reject) => {
        createTorrent(filePaths, options, (err, result) => (err ? reject(err) : resolve(result)));
    });
}
