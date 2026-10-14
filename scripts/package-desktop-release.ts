#!/usr/bin/env bun
// Turns a finished `tauri build` into the release assets the install scripts
// expect (names and layouts are that contract; change them together):
//
//   bun scripts/package-desktop-release.ts [--target <triple>] [--profile dist] [--out dist/release]
//     purr-X.Y.Z-darwin-arm64.app.tar.gz         purr.app/ as the only top-level entry
//     purr-X.Y.Z-linux-x64.AppImage              the Tauri AppImage, renamed
//     purr-X.Y.Z-windows-x64.zip                 no top-level folder: purr.exe, purr-bun.exe,
//                                                server/, web/dist/ (what resource_dir is on Windows)
//   bun scripts/package-desktop-release.ts sums <dir>
//     <dir>/SHA256SUMS (sha256sum format) and <dir>/latest.txt (`vX.Y.Z`)
//
// Only `node:` builtins: the release job runs `sums` without `bun install`.
// `--root` points at another checkout (default: the cwd).

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";

const run = promisify(execFile);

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

/** Windows' own tar (bsdtar) writes zip; elsewhere `zip` stands in so this can be tried anywhere. */
const zipDir = async (dir: string, zip: string): Promise<void> => {
  const entries = await readdir(dir);
  if (process.platform === "win32") await run("tar", ["-a", "-cf", zip, "-C", dir, ...entries]);
  else await run("zip", ["-qr", zip, ...entries], { cwd: dir });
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
    const bundle = need(join(target, "bundle", "macos"), "macOS bundle dir");
    need(join(bundle, "purr.app"), "purr.app");
    // COPYFILE_DISABLE keeps macOS tar from adding AppleDouble `._*` files.
    await run("tar", ["-czf", `${asset}.app.tar.gz`, "-C", bundle, "purr.app"], {
      env: { ...process.env, COPYFILE_DISABLE: "1" },
    });
  } else if (platform === "linux-x64") {
    const image = join(target, "bundle", "appimage", `purr_${ver}_amd64.AppImage`);
    await copyFile(need(image, "AppImage"), `${asset}.AppImage`);
  } else {
    // Assembled from the sources, not from Tauri's target-dir copies.
    const stage = await mkdtemp(join(tmpdir(), "purr-windows-"));
    try {
      await copyFile(need(join(target, "purr.exe"), "purr.exe"), join(stage, "purr.exe"));
      const bun = join(root, "dist", "desktop", "sidecar", `purr-bun-${triple}.exe`);
      await copyFile(need(bun, "Bun sidecar"), join(stage, "purr-bun.exe"));
      const server = need(join(root, "dist", "desktop", "server"), "server bundle");
      await cp(server, join(stage, "server"), { recursive: true });
      await cp(need(join(root, "web", "dist"), "web build"), join(stage, "web", "dist"), {
        recursive: true,
      });
      await rm(`${asset}.zip`, { force: true });
      await zipDir(stage, `${asset}.zip`);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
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

const { values, positionals } = parseArgs({
  options: {
    target: { type: "string" },
    profile: { type: "string", default: "dist" },
    out: { type: "string", default: "dist/release" },
    root: { type: "string", default: "." },
  },
  allowPositionals: true,
});
const root = resolve(values.root);
if (positionals[0] === "sums") {
  if (positionals[1] === undefined) throw new Error("usage: package-desktop-release.ts sums <dir>");
  await writeSums(root, resolve(positionals[1]));
} else {
  const triple = values.target ?? HOST_TRIPLES[`${process.platform}-${process.arch}`];
  if (triple === undefined)
    throw new Error(`no release target for ${process.platform}-${process.arch}`);
  await packageBuild(root, triple, values.profile, values.out, values.target !== undefined);
}
