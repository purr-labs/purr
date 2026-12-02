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
//   bun scripts/package-desktop-release.ts latest-json <dir> [--base-url <https://...>]
//     <dir>/latest.json, the updater manifest (scripts/latestJson.ts), built from the
//     platform artifacts and `.sig` files in `<dir>`.
//
// Only `node:` builtins (plus workspace constants): runs without `bun install`.
// `--root` points at another checkout (default: the cwd).

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { buildLatestJson } from "./latestJson.ts";

/** Rust target triple → the os-arch part of the asset name. */
export const PLATFORMS: Record<string, string> = {
  "aarch64-apple-darwin": "darwin-arm64",
  "x86_64-unknown-linux-gnu": "linux-x64",
  "x86_64-pc-windows-msvc": "windows-x64",
};

export const HOST_TRIPLES: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "win32-x64": "x86_64-pc-windows-msvc",
};

const need = (path: string, what: string): string => {
  if (!existsSync(path)) throw new Error(`${what} not found at ${path}; did the Tauri build run?`);
  return path;
};

export const readPackageVersion = async (root: string): Promise<string> => {
  const pkg: unknown = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
  if (
    typeof pkg !== "object" ||
    pkg === null ||
    !("version" in pkg) ||
    typeof pkg.version !== "string"
  )
    throw new Error(`${root}/package.json has no version`);
  const cargoPath = join(root, "desktop", "Cargo.toml");
  if (existsSync(cargoPath)) {
    const cargoText = await readFile(cargoPath, "utf8");
    const cargoVersion = /^version\s*=\s*"([^"]+)"$/m.exec(cargoText)?.[1];
    if (cargoVersion !== undefined && cargoVersion !== pkg.version) {
      throw new Error(
        `package.json version (${pkg.version}) does not match desktop/Cargo.toml (${cargoVersion})`,
      );
    }
  }
  return pkg.version;
};

/** Copies Tauri's artifact and its `.sig`; both must exist (the build ran with the signing key). */
const copySigned = async (from: string, what: string, to: string): Promise<void> => {
  await copyFile(need(from, what), to);
  await copyFile(need(`${from}.sig`, `${what} signature`), `${to}.sig`);
};

export const packageBuild = async (
  root: string,
  triple: string,
  profile: string,
  outDir: string,
  explicitTarget: boolean,
): Promise<void> => {
  const platform = PLATFORMS[triple];
  if (platform === undefined) throw new Error(`no release asset for target ${triple}`);
  const ver = await readPackageVersion(root);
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

const EXCLUDED_FROM_SUMS = new Set(["SHA256SUMS", "SHA256SUMS.sig", "latest.txt"]);

/** `<64 hex>  <name>` lines (sha256sum format), sorted by name, for every release file. */
export const writeSums = async (root: string, dir: string): Promise<void> => {
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isFile() && !EXCLUDED_FROM_SUMS.has(e.name))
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
  await writeFile(join(dir, "latest.txt"), `v${await readPackageVersion(root)}\n`);
};

/**
 * Writes `<dir>/latest.json` from the artifacts and `.sig` files in `<dir>`.
 * `pubDate` defaults to now; a fixed one makes the file reproducible.
 */
export const writeLatestJson = async (
  root: string,
  dir: string,
  baseUrl?: string,
  pubDate: Date = new Date(),
): Promise<void> => {
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile());
  const assets = entries.map((e) => e.name).filter((name) => !name.endsWith(".sig"));
  const signatures: Record<string, string> = {};
  for (const entry of entries) {
    if (entry.name.endsWith(".sig") && entry.name !== "SHA256SUMS.sig") {
      signatures[entry.name.slice(0, -".sig".length)] = await readFile(
        join(dir, entry.name),
        "utf8",
      );
    }
  }
  const json = buildLatestJson({
    version: await readPackageVersion(root),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    assets,
    signatures,
    now: pubDate,
  });
  await writeFile(join(dir, "latest.json"), `${JSON.stringify(json, null, 2)}\n`);
};

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    options: {
      target: { type: "string" },
      profile: { type: "string", default: "dist" },
      out: { type: "string", default: "dist/release" },
      root: { type: "string", default: "." },
      "base-url": { type: "string" },
    },
    allowPositionals: true,
  });
  const root = resolve(values.root);
  if (positionals[0] === "sums") {
    if (positionals[1] === undefined)
      throw new Error("usage: package-desktop-release.ts sums <dir>");
    await writeSums(root, resolve(positionals[1]));
  } else if (positionals[0] === "latest-json") {
    if (positionals[1] === undefined)
      throw new Error(
        "usage: package-desktop-release.ts latest-json <dir> [--base-url <https://...>]",
      );
    await writeLatestJson(root, resolve(positionals[1]), values["base-url"]);
  } else {
    const triple = values.target ?? HOST_TRIPLES[`${process.platform}-${process.arch}`];
    if (triple === undefined)
      throw new Error(`no release target for ${process.platform}-${process.arch}`);
    await packageBuild(root, triple, values.profile, values.out, values.target !== undefined);
  }
}
