# Torrent Action

This GitHub action allows you to generate and publish torrent files for your release assets, which is useful when the files are large. Initial seeding is performed using the corresponding GitHub release assets as webseeds.

## Usage

There are two modes, [local](#local) and [remote](#remote).

- In local mode, you will specify which files need torrents generated. This works faster as there's less upload/download involved.
- In remote mode, every generated asset gets a corresponding torrent file. Parameters `files` and `onefile` are ignored.

Parameters

| name       | default              | description                                                        |
| ---------- | -------------------- | ------------------------------------------------------------------ |
| `token`    | required             | Set to `${{ secrets.GITHUB_TOKEN }}`                               |
| `local`    | `true`               | Search files locally or download existing release assets.          |
| `files`    | required, if `local` | List of files to create torrents for. One per line, globs allowed. |
| `onefile`  | `false`              | Create a single torrent containing all listed `files`.             |
| `trackers` | built-in list        | Tracker announce URLs, one per line.                               |

Outputs

| name       | description                                       |
| ---------- | ------------------------------------------------- |
| `torrents` | Paths of the torrent files written, one per line. |

### Local

Files are searched locally, torrents are generated for them, and then everything is released together.

Example

```yaml
name: Release

on:
  push:
    tags:
      - "v*"

jobs:
  release:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Checkout repository
        uses: actions/checkout@v7

        # Create torrents first
      - name: Create torrents
        if: startsWith(github.ref, 'refs/tags/')
        uses: devopsx/action-torrent@v2
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          files: |
            dist/index.js
            src/*

        # And then upload torrents together with corresponding assets
      - name: Release
        if: startsWith(github.ref, 'refs/tags/')
        uses: softprops/action-gh-release@v3
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          name: ${{ github.ref_name }}
          fail_on_unmatched_files: true
          files: | # same as above, but with addition of torrents/* directory
            dist/index.js
            src/*
            torrents/*
```

Make sure to include all the same files into the actual release, this is required for the initial web seeding.

- Release assets are a flat list, so two matched files with the same name are an error.
- GitHub renames assets with special characters (spaces included) on upload, which breaks their web seeds: the action warns about such names.
- With `onefile`, a torrent of several files gets no web seeds: web seeding a multi-file torrent needs a `<name>/<path>` directory layout ([BEP 19](https://www.bittorrent.org/beps/bep_0019.html)) that release assets lack.

### Remote

The release is generated first, then every asset is downloaded, a corresponding torrent file is created and uploaded. Parameters `files` and `onefile` are ignored.

This is a bit slower, as every asset is downloaded again (streamed into the hasher, never written to disk), but may be preferable in some use cases. Assets that already have a `.torrent` are skipped, so a rerun only fills the gaps.

On a `release` event, the action uses the release named by the event:

```yaml
on:
  release:
    types: [published]
```

Example

```yaml
name: Release

on:
  push:
    tags:
      - "v*"

jobs:
  release:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Checkout repository
        uses: actions/checkout@v7

        # Create a release first
      - name: Release
        if: startsWith(github.ref, 'refs/tags/')
        uses: softprops/action-gh-release@v3
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          name: ${{ github.ref_name }}
          fail_on_unmatched_files: true
          files: |
            dist/index.js
            src/*

        # Download release assets, create and upload a torrent file for each one
      - name: Release torrents
        if: startsWith(github.ref, 'refs/tags/')
        uses: devopsx/action-torrent@v2
        with:
          token: ${{ secrets.GITHUB_TOKEN }}
          local: false
```

## Versions

`@v2` follows the latest `v2.x.y` release. For a reference that never changes, use a release tag (`@v2.0.0`) or its commit SHA.

## Development

The toolchain is pinned in `mise.toml`. `dist/index.js` is committed: rebuild it with every source change.
`pnpm run check` runs the linters, the unit tests and an end-to-end run of the built bundle.

A `vX.Y.Z` tag push releases and moves `vX` to it. GitHub refuses `GITHUB_TOKEN` a tag move past workflow file changes; a `MAJOR_TAG_TOKEN` secret (contents and workflows write) avoids that, else the run warns with the command.

```sh
mise install && pnpm install && pnpm run check
```

## P.S.

I would add magnet links, but GitHub doesn't render them.

## P.P.S.

GitHub/Microsoft, if you'd like to thank me for the gazillibytes of traffic saved, you have my contact info :).
