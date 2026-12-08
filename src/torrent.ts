import createTorrent, { type CreateTorrentOptions } from "create-torrent";
import { globSync } from "glob";
import { basename } from "node:path";
import type { Readable } from "node:stream";

const TAG_REF_PREFIX = "refs/tags/";

// source: https://raw.githubusercontent.com/ngosang/trackerslist/master/trackers_best.txt
// see https://github.com/ngosang/trackerslist
export const DEFAULT_TRACKERS = [
    "http://tracker.opentrackr.org:1337/announce",
    "udp://open.stealth.si:80/announce",
    "udp://tracker.torrent.eu.org:451/announce",
    "udp://open.demonii.com:1337/announce",
    "udp://open.tracker.cl:1337/announce",
    "udp://exodus.desync.com:6969/announce",
    "udp://tracker.qu.ax:6969/announce",
    "udp://tracker-udp.gbitt.info:80/announce",
    "udp://tracker.bittor.pw:1337/announce",
    "udp://tracker.startwork.cv:1337/announce",
    "udp://tracker.corpscorp.online:80/announce",
    "http://tracker2.dler.org:80/announce",
    "http://tracker.dler.com:6969/announce",
    "udp://tracker.dler.org:6969/announce",
    "udp://tracker.tryhackx.org:6969/announce",
    "udp://tracker.theoks.net:6969/announce",
    "udp://tracker.ducks.party:1984/announce",
    "udp://tracker.nyaa.vc:6969/announce",
    "udp://explodie.org:6969/announce",
    "udp://tracker.t-rb.org:6969/announce",
];

export interface ReleaseLocation {
    serverUrl: string;
    owner: string;
    repo: string;
    tag: string;
}

export interface TorrentOptions {
    trackers: string[];
    webSeeds: string[];
    /** Torrent name; defaults to the file name for a single file. */
    name?: string;
}

export function tagFromRef(ref: string): string {
    if (!ref.startsWith(TAG_REF_PREFIX)) {
        throw new Error(`Expected a tag ref, got "${ref}". Run this action on a tag push or a release event.`);
    }
    return ref.slice(TAG_REF_PREFIX.length);
}

export function releaseDownloadUrl({ serverUrl, owner, repo, tag }: ReleaseLocation, file: string): string {
    return `${serverUrl}/${owner}/${repo}/releases/download/${tag}/${encodeURIComponent(basename(file))}`;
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

/** Release assets are a flat list keyed by file name, so two files with one name cannot both be published. */
export function assertUniqueNames(files: string[]): void {
    const seen = new Map<string, string>();
    for (const file of files) {
        const name = basename(file);
        const previous = seen.get(name);
        if (previous !== undefined) {
            throw new Error(`Two files share the release asset name "${name}": ${previous} and ${file}`);
        }
        seen.set(name, file);
    }
}

/**
 * True when GitHub may rename the file on upload, which would break a web seed built from the local name.
 * GitHub documents only the classes it renames (special and non-alphanumeric characters, leading or trailing
 * periods), not the exact mapping, so this flags anything outside a conservative set.
 */
export function mayBeRenamedOnUpload(file: string): boolean {
    const name = basename(file);
    return !/^[\w.-]+$/.test(name) || name.startsWith(".") || name.endsWith(".");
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

/**
 * The piece length create-torrent picks for a file of `bytes` (its `piece-length` 2.0.1 dependency). A stream
 * reports no length up front, so a streamed torrent passes this explicitly to match a file-built one.
 */
export function pieceLength(bytes: number): number {
    return Math.max(16_384, 1 << ((Math.log2(bytes < 1024 ? 1 : bytes / 1024) + 0.5) | 0));
}

function torrentOptions({ trackers, webSeeds, name }: TorrentOptions): CreateTorrentOptions {
    // An empty list would still be written as an empty `url-list` key.
    return { urlList: webSeeds.length > 0 ? webSeeds : undefined, announceList: [trackers], name };
}

async function create(input: string[] | Readable, options: CreateTorrentOptions): Promise<Uint8Array> {
    return new Promise<Uint8Array>((resolve, reject) => {
        createTorrent(input, options, (err, result) => (err ? reject(err) : resolve(result)));
    });
}

export async function buildTorrent(filePaths: string[], options: TorrentOptions): Promise<Uint8Array> {
    return create(filePaths, torrentOptions(options));
}

/** Hashes a single file as it streams in, so the file never needs to touch the disk. */
export async function buildTorrentFromStream(
    stream: Readable,
    size: number,
    options: TorrentOptions & { name: string },
): Promise<Uint8Array> {
    return create(stream, { ...torrentOptions(options), pieceLength: pieceLength(size) });
}
