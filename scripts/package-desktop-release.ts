#!/usr/bin/env bun
// Turns a finished `tauri build` into the release assets the install scripts
// and the in-app updater expect (names and layouts are that contract; change
// them together):
//
//   bun scripts/package-desktop-release.ts [--target <triple>] [--profile dist] [--out dist/release]
//     purr-X.Y.Z-darwin-arm64.app.tar.gz   Tauri's own updater archive, renamed: purr.app/ is its
//                                          only top-level entry, which is what install.sh unpacks
//     purr-X.Y.Z-linux-x64.AppImage        the Tauri AppImage, renamed
//     purr-X.Y.Z-windows-x64-setup.exe     the Tauri NSIS installer (per user), renamed
//     <each of the three>.sig              Tauri's minisign signature, copied verbatim. The macOS
//                                          archive is NOT re-made here: a new tar would no longer
//                                          match the signature
//   bun scripts/package-desktop-release.ts sums <dir>
//     <dir>/SHA256SUMS (sha256sum format) and <dir>/latest.txt (`vX.Y.Z`)
//   bun scripts/package-desktop-release.ts latest-json <dir> --assets <assets.json> --repo <owner/repo>
//     <dir>/latest.json, the updater manifest (scripts/latestJson.ts). <assets.json> is the
//     release's asset list (`gh api repos/<repo>/releases/<id>/assets`); <dir> holds the .sig files
//
// Order in the release job: `sums` (covers every asset, the .sig files
// included), sign SHA256SUMS, upload, then `latest-json` and upload that.
// latest.json needs the asset ids, which exist only after the upload, so it is
// deliberately not in SHA256SUMS: the install scripts never fetch it, and the
// updater verifies each artifact's own minisign signature against the public
// key baked into the installed app.
//
// Only `node:` builtins: the release job runs `sums` without `bun install`.
// `--root` points at another checkout (default: the cwd).

import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { buildLatestJson, type ReleaseAsset } from "./latestJson.ts";
import { createHash } from "node:crypto";

/** Rust target triple → the os-arch part of the asset name. */
const PLATFORMS: Record<string, string> = {
  "aarch64-apple-darwin": "darwin-arm64",
  "x86_64-unknown-linux-gnu": "linux-x64",
  "x86_64-pc-windows-msvc": "windows-x64",
};

const HOST_TRIPLES: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "win32-x64": "x86_64-pc-windows-msvc",
};

const need = (path: string, what: string): string => {
  if (!existsSync(path)) throw new Error(`${what} not found at ${path}; did the Tauri build run?`);
  return path;
};

const version = async (root: string): Promise<string> => {
  const pkg: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("version" in pkg) ||
    typeof pkg.version !== "string"
  )
    throw new Error(`${root}/package.json has no version`);
  return pkg.version;
};

/** Copies Tauri's artifact and its `.sig`; both must exist (the build ran with the signing key). */
const copySigned = async (from: string, what: string, to: string): Promise<void> => {
  await copyFile(need(from, what), to);
  await copyFile(need(`${from}.sig`, `${what} signature`), `${to}.sig`);
};

const packageBuild = async (
  root: string,
  triple: string,
  profile: string,
  outDir: string,
  explicitTarget: boolean,
): Promise<void> => {
  const platform = PLATFORMS[triple];
  if (platform === undefined) throw new Error(`no release asset for target ${triple}`);
  const ver = await version(root);
  const out = resolve(root, outDir);
  const asset = join(out, `purr-${ver}-${platform}`);
  // Cargo nests the target dir under the triple only for an explicit `--target`.
  const target = join(root, "desktop", "target", ...(explicitTarget ? [triple] : []), profile);
  await mkdir(out, { recursive: true });

  if (platform.startsWith("darwin-")) {
    // With createUpdaterArtifacts, `tauri build` tars the (ad-hoc signed)
    // purr.app next to it as `purr.app.tar.gz` (entry `purr.app/...`, no
    // AppleDouble files) and signs the archive.
    const archive = join(target, "bundle", "macos", "purr.app.tar.gz");
    await copySigned(archive, "macOS updater archive", `${asset}.app.tar.gz`);
  } else if (platform === "linux-x64") {
    const image = join(target, "bundle", "appimage", `purr_${ver}_amd64.AppImage`);
    await copySigned(image, "AppImage", `${asset}.AppImage`);
  } else {
    const setup = join(target, "bundle", "nsis", `purr_${ver}_x64-setup.exe`);
    await copySigned(setup, "NSIS installer", `${asset}-setup.exe`);
  }
};

/** `<64 hex>  <name>` lines (sha256sum format), sorted by name, for every file but SHA256SUMS. */
const writeSums = async (root: string, dir: string): Promise<void> => {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile() && e.name !== "SHA256SUMS")
    .map((e) => e.name)
    .toSorted();
  const lines = await Promise.all(
    names.map(async (name) => {
      const hash = createHash("sha256")
        .update(await readFile(join(dir, name)))
        .digest("hex");
      return `${hash}  ${name}\n`;
    }),
  );
  await writeFile(join(dir, "SHA256SUMS"), lines.join(""));
  await writeFile(join(dir, "latest.txt"), `v${await version(root)}\n`);
};

/** Writes `<dir>/latest.json` from the release's asset list and the `.sig` files in `<dir>`. */
const writeLatestJson = async (
  root: string,
  dir: string,
  assetsFile: string,
  repo: string,
): Promise<void> => {
  const listed: unknown = JSON.parse(await readFile(assetsFile, "utf8"));
  if (!Array.isArray(listed)) throw new Error(`${assetsFile} is not a JSON array of assets`);
  const assets: ReleaseAsset[] = listed.flatMap((a: unknown) =>
    typeof a === "object" &&
    a !== null &&
    "name" in a &&
    typeof a.name === "string" &&
    "id" in a &&
    typeof a.id === "number"
      ? [{ name: a.name, id: a.id }]
      : [],
  );
  const signatures: Record<string, string> = {};
  for (const name of await readdir(dir)) {
    if (name.endsWith(".sig") && name !== "SHA256SUMS.sig")
      signatures[name.slice(0, -".sig".length)] = await readFile(join(dir, name), "utf8");
  }
  const json = buildLatestJson({
    version: await version(root),
    repo,
    assets,
    signatures,
    now: new Date(),
  });
  await writeFile(join(dir, "latest.json"), `${JSON.stringify(json, null, 2)}\n`);
};

const { values, positionals } = parseArgs({
  options: {
    target: { type: "string" },
    profile: { type: "string", default: "dist" },
    out: { type: "string", default: "dist/release" },
    root: { type: "string", default: "." },
    assets: { type: "string" },
    repo: { type: "string" },
  },
  allowPositionals: true,
});
const root = resolve(values.root);
if (positionals[0] === "sums") {
  if (positionals[1] === undefined) throw new Error("usage: package-desktop-release.ts sums <dir>");
  await writeSums(root, resolve(positionals[1]));
} else if (positionals[0] === "latest-json") {
  if (positionals[1] === undefined || values.assets === undefined || values.repo === undefined)
    throw new Error(
      "usage: package-desktop-release.ts latest-json <dir> --assets <assets.json> --repo <owner/repo>",
    );
  await writeLatestJson(root, resolve(positionals[1]), resolve(values.assets), values.repo);
} else {
  const triple = values.target ?? HOST_TRIPLES[`${process.platform}-${process.arch}`];
  if (triple === undefined)
    throw new Error(`no release target for ${process.platform}-${process.arch}`);
  await packageBuild(root, triple, values.profile, values.out, values.target !== undefined);
}
