#!/usr/bin/env bun
// Builds what the desktop shell (`desktop/`) bundles besides itself:
//
// - dist/desktop/server/: the server entry, its three worker entries and the
//   CLI (`cli.mjs`, from bin/purr.ts), each bundled into one ESM file. The
//   workers stay separate files because `new Worker(url)` loads them by
//   path; the plugin below points those URLs at the `.mjs` outputs.
//   `server.ts` finds the web UI at `../web/dist/` from its own file, which
//   is where tauri.conf.json puts it.
// - dist/desktop/sidecar/purr-helper-<target triple>: the runtime that runs
//   those bundles (bin/purr-helper.ts, `compileHelper`): the official Bun build
//   for the target, in the version package.json's `packageManager` names and
//   checked against the release's SHASUMS256.txt, compiled around a small
//   program that imports `desktopMain.mjs` or `cli.mjs` from disk, with Bun's
//   command-line tools trimmed away. Tauri's `externalBin` wants the triple
//   suffix and strips it when bundling.
// - dist/notices/THIRD_PARTY_NOTICES.md: the licenses of everything above and
//   of the web UI (Vite's web/dist/.vite/license.json, so `build:web` runs
//   first), the tree-sitter syntax grammars, the desktop shell's Rust crates
//   (cargo-about, desktop/about.toml) and the Bun runtime. Fails on a JavaScript
//   or syntax grammar license not in the accepted sets, a missing license file,
//   or a grammar license checksum mismatch. Without cargo-about, a release
//   build (`PURR_RELEASE` set) or CI fails; any other build leaves the Rust
//   crates out.
//
// Why compile at all: since Bun 1.5 the `bun` binary carries its command-line
// tools (type checker, linter, formatter, compiler), close to half its size;
// trimming them keeps the app from growing by ~50 MB. Why only a loader inside
// rather than the bundles: compiled code sees `import.meta.url` inside Bun's
// virtual `/$bunfs/`, so `server.ts` would no longer find `../web/dist/` (nor
// the workers and grammars) on disk.
//
// `--target <triple>` builds for another platform (CI matrix, or a universal
// macOS build). Without it: `TAURI_ENV_TARGET_TRIPLE`, which `tauri build
// --target …` sets for its beforeBuildCommand (so a cross build fetches the
// right Bun), else this machine's.
//
// Importing this file runs nothing; the build runs when it is the entry point.

import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, cp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import pkg from "../package.json" with { type: "json" };
import { GRAMMAR_IDS } from "../src/highlight/policy.ts";
import { resolveGrammarsDir, resolveRuntimeWasm } from "../src/highlightWorker.ts";

export interface LicenseEntry {
  name: string;
  version: string;
  identifier?: string;
  text?: string;
}

/** Renders `text` inside a markdown code fence longer than any backtick sequence in `text` (min 3). */
export const fenceText = (text: string): string => {
  const runs = text.match(/`+/g);
  const maxLen = runs ? Math.max(...runs.map((r) => r.length)) : 0;
  const fence = "`".repeat(Math.max(3, maxLen + 1));
  return `${fence}\n${text.trim()}\n${fence}`;
};

interface GrammarSourceEntry {
  id: string;
  repo: string;
  commit: string;
  license: string;
  licenseFile?: string;
  bundledLicensePath: string;
  licenseSha256?: string;
}

// Exact license strings of components purr bundles today. Policy: permissive
// licenses can be accepted, weak-copyleft (MPL/EPL/LGPL) only for unmodified
// third-party components, GPL/AGPL never. For dual-licensed packages we elect
// the permissive or weak-copyleft option (e.g. Apache-2.0 for dompurify,
// EPL-2.0 for elkjs). A new string fails the build until someone decides and
// adds it here.
const PERMISSIVE_LICENSES = ["Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC", "MIT"] as const;

const ACCEPTED_JS_LICENSES = new Set<string>([
  ...PERMISSIVE_LICENSES,
  "(MPL-2.0 OR Apache-2.0)",
  "EPL-2.0 OR GPL-3.0-or-later",
]);

// Grammar sources are permissive-only (MIT, Apache-2.0, BSD, ISC).
const ACCEPTED_GRAMMAR_LICENSES = new Set<string>(PERMISSIVE_LICENSES);

// Upstream packages whose package.json omits the `license` field despite
// shipping a verbatim LICENSE file. Pinned to exact name@version so any
// version bump forces re-verification.
const MISSING_LICENSE_OVERRIDES: Readonly<Record<string, string>> = {
  "khroma@2.1.0": "MIT",
};

export const applyMissingLicenseOverrides = (entries: LicenseEntry[]): LicenseEntry[] =>
  entries.map((entry) => {
    if (entry.identifier) return entry;
    const override = MISSING_LICENSE_OVERRIDES[`${entry.name}@${entry.version}`];
    if (!override) return entry;
    return { ...entry, identifier: override };
  });

export function checkJsLicenses(entries: LicenseEntry[]): void {
  for (const entry of entries) {
    if (!entry.identifier || !ACCEPTED_JS_LICENSES.has(entry.identifier)) {
      throw new Error(
        `Package ${entry.name}@${entry.version} has unaccepted license: ${entry.identifier ?? "(none)"}`,
      );
    }
    if (!entry.text?.trim()) {
      throw new Error(`Package ${entry.name}@${entry.version} has no license text`);
    }
  }
}

const checkGrammarLicenses = async (
  sources: GrammarSourceEntry[],
  grammarsDir: string,
): Promise<Map<string, string>> => {
  const texts = new Map<string, string>();
  for (const source of sources) {
    if (!source.license || !ACCEPTED_GRAMMAR_LICENSES.has(source.license)) {
      throw new Error(
        `Grammar source ${source.id} has unaccepted license: ${source.license ?? "(none)"}`,
      );
    }
    if (!source.bundledLicensePath) {
      throw new Error(`Grammar source ${source.id} has no bundledLicensePath`);
    }
    const licensePath = join(grammarsDir, source.bundledLicensePath);
    if (!existsSync(licensePath)) {
      throw new Error(
        `Grammar source ${source.id} license file not found: ${source.bundledLicensePath}`,
      );
    }
    const buf = await readFile(licensePath);
    const text = buf.toString("utf8");
    if (!text.trim()) {
      throw new Error(`Grammar source ${source.id} has no license text`);
    }
    const actualSha = createHash("sha256").update(buf).digest("hex");
    if (!source.licenseSha256 || actualSha !== source.licenseSha256) {
      throw new Error(
        `Grammar source ${source.id} license sha256 mismatch: expected ${source.licenseSha256 ?? "(none)"}, got ${actualSha}`,
      );
    }
    texts.set(source.id, text);
  }
  return texts;
};

interface GrammarManifestEntry {
  repo?: string;
  highlights?: Array<{ repo?: string }>;
  injections?: Array<{ repo?: string }>;
}

export const buildGrammarSection = async (grammarsDir: string): Promise<string> => {
  const manifestPath = join(grammarsDir, "manifest.json");
  if (!existsSync(manifestPath)) {
    throw new Error(`manifest.json not found in ${grammarsDir}`);
  }
  const manifest: {
    sources?: GrammarSourceEntry[];
    grammars?: Record<string, GrammarManifestEntry>;
  } = JSON.parse(await readFile(manifestPath, "utf8"));
  if (!Array.isArray(manifest.sources) || manifest.sources.length === 0) {
    throw new Error(`Invalid manifest in ${grammarsDir}: missing or empty sources array`);
  }

  if (manifest.grammars && typeof manifest.grammars === "object") {
    const sourceRepos = new Set(manifest.sources.map((s) => s.repo));
    for (const [id, grammar] of Object.entries(manifest.grammars)) {
      const repos = [
        grammar.repo,
        ...(grammar.highlights ?? []).map((q) => q.repo),
        ...(grammar.injections ?? []).map((q) => q.repo),
      ];
      for (const repo of repos) {
        if (repo && !sourceRepos.has(repo)) {
          throw new Error(
            `Grammar "${id}" references repo ${repo} which is missing from manifest.sources`,
          );
        }
      }
    }
  }

  const sortedSources = manifest.sources.toSorted((a, b) => a.id.localeCompare(b.id));
  const licenseTexts = await checkGrammarLicenses(sortedSources, grammarsDir);

  const entries = sortedSources.map((source) => {
    const text = licenseTexts.get(source.id) ?? "";
    return `### ${source.id}\n\nRepo: ${source.repo}\nCommit: ${source.commit}\nLicense: ${source.license}\n\n${fenceText(text.trim())}\n`;
  });

  return ["## Syntax grammars\n", ...entries].join("\n");
};

// The Bun the app ships is the release `packageManager` in package.json names,
// the same Bun CI builds and tests on; moving to a new Bun is that one line.
const BUN_VERSION = /^bun@([0-9]+\.[0-9]+\.[0-9]+)$/.exec(pkg.packageManager)?.[1];
if (BUN_VERSION === undefined)
  throw new Error(`package.json packageManager is not bun@X.Y.Z: ${pkg.packageManager}`);

/** The GitHub release tag of the Bun the app ships. */
const BUN_TAG = `bun-v${BUN_VERSION}`;

/**
 * The official Bun build the app ships, per Rust target triple: the release
 * asset, minus `.zip`, and the same build's name as a compile target. The x64
 * builds are the `baseline` ones: the default x64 build needs AVX2 and dies
 * with an illegal instruction on older CPUs, and baseline costs nothing in size.
 */
const BUN_BUILDS: Record<string, { asset: string; target: Bun.Build.CompileTarget } | undefined> = {
  "aarch64-apple-darwin": { asset: "bun-darwin-aarch64", target: "bun-darwin-arm64" },
  // No Intel macOS build ships today; an Intel build is one matrix line away.
  "x86_64-apple-darwin": { asset: "bun-darwin-x64-baseline", target: "bun-darwin-x64-baseline" },
  "x86_64-unknown-linux-gnu": { asset: "bun-linux-x64-baseline", target: "bun-linux-x64-baseline" },
  "aarch64-unknown-linux-gnu": { asset: "bun-linux-aarch64", target: "bun-linux-arm64" },
  "x86_64-pc-windows-msvc": {
    asset: "bun-windows-x64-baseline",
    target: "bun-windows-x64-baseline",
  },
  "aarch64-pc-windows-msvc": { asset: "bun-windows-aarch64", target: "bun-windows-arm64" },
};

const HOST_TRIPLES: Record<string, string> = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
  "win32-x64": "x86_64-pc-windows-msvc",
  "win32-arm64": "aarch64-pc-windows-msvc",
};

const OUT = "dist/desktop";
const run = promisify(execFile);

/** The server entry and the workers it loads by URL; each is bundled into one ESM file. */
export const SERVER_ENTRYPOINTS = [
  "src/desktopMain.ts",
  "src/moveWorker.ts",
  "src/highlightWorker.ts",
  "src/lineCorrespondenceWorker.ts",
  "src/regexSearchWorker.ts",
];

const WORKER_ENTRY = /(\w+Worker)\.ts$/;

/** The worker names among `entrypoints` (`src/moveWorker.ts` → `moveWorker`). */
const workerNames = (entrypoints: string[]): string[] =>
  entrypoints.flatMap((entry) => WORKER_ENTRY.exec(entry)?.[1] ?? []);

/** `new URL("./xWorker.ts", import.meta.url)` → `./xWorker.mjs`, the bundled worker. Records each rewrite. */
const workerUrlsPlugin = (rewritten: string[]): Bun.BunPlugin => ({
  name: "worker-urls",
  setup(b) {
    b.onLoad({ filter: /src[\\/]\w+Service\.ts$/ }, async (args) => ({
      contents: (await readFile(args.path, "utf8")).replace(
        /new URL\("\.\/(\w+Worker)\.ts", import\.meta\.url\)/g,
        (_match, name: string) => {
          rewritten.push(name);
          return `new URL("./${name}.mjs", import.meta.url)`;
        },
      ),
      loader: "ts",
    }));
  },
});

/** Packages imported via CSS `@import` in `web/src/` rather than JS dependencies. */
export const CSS_IMPORTED_PACKAGES = ["dockview"] as const;

export const readCssImportedLicenses = (
  packages: readonly string[] = CSS_IMPORTED_PACKAGES,
): LicenseEntry[] => {
  const entries: LicenseEntry[] = [];
  for (const pkgName of packages) {
    const dir = resolve("node_modules", pkgName);
    const entry = readPackageLicense(dir);
    if (!entry) {
      throw new Error(`could not read license for CSS-imported package: ${pkgName}`);
    }
    entries.push(entry);
  }
  return entries;
};

const LICENSE_FILES = [/^licen[sc]e/i, /^copying/i];

const isRegularFileOrFileSymlink = (
  dir: string,
  entry: { name: string; isFile: () => boolean; isSymbolicLink: () => boolean },
): boolean => {
  if (entry.isFile()) return true;
  if (!entry.isSymbolicLink()) return false;
  try {
    return statSync(join(dir, entry.name)).isFile();
  } catch {
    return false;
  }
};

export const readPackageLicense = (dir: string): LicenseEntry | null => {
  const pkgJsonPath = join(dir, "package.json");
  if (!existsSync(pkgJsonPath)) return null;
  const parsed: unknown = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  if (typeof parsed !== "object" || parsed === null) return null;
  const name = "name" in parsed && typeof parsed.name === "string" ? parsed.name : null;
  const version = "version" in parsed && typeof parsed.version === "string" ? parsed.version : null;
  if (!name || !version) return null;
  const entry: LicenseEntry = { name, version };
  if ("license" in parsed && typeof parsed.license === "string" && parsed.license.trim()) {
    entry.identifier = parsed.license.trim();
  }
  const matched = readdirSync(dir, { withFileTypes: true })
    .filter(
      (e) => isRegularFileOrFileSymlink(dir, e) && LICENSE_FILES.some((re) => re.test(e.name)),
    )
    .toSorted((a, b) => a.name.localeCompare(b.name));
  if (matched.length > 0) {
    const texts = matched
      .map((e) => readFileSync(join(dir, e.name), "utf8").trim())
      .filter((t) => t.length > 0);
    if (texts.length > 0) {
      entry.text = texts.join("\n\n");
    }
  }
  return entry;
};

/**
 * Vite's `build.license` reads only a single license file per package, so for
 * dual-licensed packages such as `dompurify` (`(MPL-2.0 OR Apache-2.0)`) it can
 * capture only `LICENSE-MPL` and omit `LICENSE` (Apache-2.0). When an entry has
 * a compound `OR` license expression, enrich it from `node_modules` via
 * `readPackageLicense` so every bundled license file is included.
 */
export const enrichDualLicenses = (
  entries: LicenseEntry[],
  nodeModulesDir: string = resolve("node_modules"),
): LicenseEntry[] =>
  entries.map((entry) => {
    if (!entry.identifier?.includes(" OR ")) return entry;
    const fromDisk = readPackageLicense(join(nodeModulesDir, entry.name));
    if (
      fromDisk &&
      fromDisk.version === entry.version &&
      fromDisk.text &&
      fromDisk.text.length > (entry.text?.length ?? 0)
    ) {
      return { ...entry, text: fromDisk.text };
    }
    return entry;
  });

export const dedupeAndSortJsLicenses = (entries: Iterable<LicenseEntry>): LicenseEntry[] => {
  const map = new Map<string, LicenseEntry>();
  for (const entry of entries) {
    const key = `${entry.name}@${entry.version}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, entry);
    } else if (!existing.text?.trim() && entry.text?.trim()) {
      map.set(key, entry);
    }
  }
  return [...map.values()].toSorted(
    (a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version),
  );
};

/**
 * Maps metafile inputs from node_modules up to their nearest package.json
 * and extracts { name, version, identifier, text } in Vite's license output shape,
 * deduped by name@version and sorted.
 */
export function collectServerLicenses(inputs: Iterable<string>): LicenseEntry[] {
  const entries: LicenseEntry[] = [];
  const dirCache = new Map<string, LicenseEntry | null>();

  for (const input of inputs) {
    if (!input.includes("node_modules")) continue;
    let dir = dirname(resolve(input));
    let entry: LicenseEntry | null = null;
    while (dir.includes("node_modules")) {
      if (dirCache.has(dir)) {
        entry = dirCache.get(dir)!;
        break;
      }
      entry = readPackageLicense(dir);
      if (entry) {
        dirCache.set(dir, entry);
        break;
      }
      dirCache.set(dir, null);
      const parent = dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
    if (entry) {
      entries.push(entry);
    }
  }

  return dedupeAndSortJsLicenses(entries);
}

/**
 * Bundles `entrypoints` into `outdir` (as `<name>.mjs` by default), pointing
 * worker URLs at the bundled workers. Fails loudly unless that happened exactly
 * once per worker in `workers` and no output still names a worker's `.ts` file:
 * either breaks only in the packaged app, never under `bun test`.
 */
export const bundle = async (
  entrypoints: string[],
  outdir: string,
  {
    naming = "[name].mjs",
    workers = workerNames(entrypoints),
  }: {
    /** Bun.build's `naming`; it applies to every entry of the call. */
    naming?: string;
    /** The workers whose URLs the bundle must rewrite: by default its own worker entrypoints. */
    workers?: string[];
  } = {},
): Promise<Bun.BuildOutput> => {
  const rewritten: string[] = [];
  const result = await Bun.build({
    entrypoints,
    outdir,
    naming,
    target: "bun",
    format: "esm",
    minify: true,
    metafile: true,
    plugins: [workerUrlsPlugin(rewritten)],
  });
  if (!result.success) throw new AggregateError(result.logs, "server bundle failed");
  if (JSON.stringify(rewritten.toSorted()) !== JSON.stringify(workers.toSorted()))
    throw new Error(
      `worker URLs rewritten: [${rewritten.join(", ")}]; expected workers: [${workers.join(", ")}]; expected exactly one rewrite per worker`,
    );
  for (const output of result.outputs)
    if (/Worker\.ts["'`]/.test(await output.text()))
      throw new Error(`${output.path} still refers to a worker's .ts file`);
  if (entrypoints.some((entry) => entry.endsWith("highlightWorker.ts"))) {
    await copyGrammars(outdir);
  }
  return result;
};

/**
 * Copies the `web-tree-sitter.wasm` runtime and every grammar directory
 * (`GRAMMAR_IDS`) into `${outdir}/grammars/`, using the same resolution order
 * as `src/highlightWorker.ts` (§8).
 */
const copyGrammars = async (outdir: string): Promise<void> => {
  const sourceGrammarsDir = resolveGrammarsDir();
  const runtimeWasmPath = resolveRuntimeWasm();
  const targetGrammarsDir = join(outdir, "grammars");
  const targetLicensesDir = join(targetGrammarsDir, "LICENSES");
  await mkdir(targetLicensesDir, { recursive: true });
  const sourceLicensesDir = join(sourceGrammarsDir, "LICENSES");
  const localsLicensePath = fileURLToPath(
    new URL("../src/symbols/queries/locals/LICENSE", import.meta.url),
  );
  await Promise.all([
    copyFile(runtimeWasmPath, join(targetGrammarsDir, "web-tree-sitter.wasm")),
    ...(existsSync(sourceLicensesDir)
      ? [cp(sourceLicensesDir, targetLicensesDir, { recursive: true })]
      : []),
    ...(existsSync(localsLicensePath)
      ? [copyFile(localsLicensePath, join(targetLicensesDir, "locals-queries.LICENSE"))]
      : []),
    ...GRAMMAR_IDS.map((id) =>
      cp(join(sourceGrammarsDir, id), join(targetGrammarsDir, id), { recursive: true }),
    ),
  ]);
};

/**
 * Copies the demo's scenarios (`demo/`) to `${outdir}/demo/`, where the bundled server looks for
 * them first (`demoScenariosDir`): data read at run time, so the demo offers in the app what it
 * offers from a checkout.
 */
export const copyDemoScenarios = async (outdir: string): Promise<void> => {
  const source = fileURLToPath(new URL("../demo", import.meta.url));
  await cp(source, join(outdir, "demo"), { recursive: true });
};

const bundleServer = async (): Promise<LicenseEntry[]> => {
  await rm(join(OUT, "server"), { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const outdir = join(OUT, "server");
  const [serverBuild, cliBuild] = await Promise.all([
    bundle(SERVER_ENTRYPOINTS, outdir),
    // A build of its own: `naming` applies to every entry, and the launchers
    // run `cli.mjs`, not `purr.mjs`. It loads the server's workers, which the
    // server build puts next to it.
    bundle(["bin/purr.ts"], outdir, {
      naming: "cli.mjs",
      workers: workerNames(SERVER_ENTRYPOINTS),
    }),
  ]);
  await copyDemoScenarios(outdir);
  if (!serverBuild.metafile || !cliBuild.metafile) {
    throw new Error("expected metafile from Bun.build");
  }
  const inputs = new Set<string>([
    ...Object.keys(serverBuild.metafile.inputs),
    ...Object.keys(cliBuild.metafile.inputs),
  ]);
  return collectServerLicenses(inputs);
};

const sha256 = async (path: string): Promise<string> =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");

const get = async (url: string): Promise<Response> => {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return response;
};

/**
 * The command that pulls `member` out of Bun's release zip. Windows' own tar
 * (bsdtar, in System32) reads zip; it is named by full path because a bash
 * PATH (Git for Windows, as on GitHub's Windows runners) puts GNU tar, which
 * cannot, first. Elsewhere `unzip` is the dependable tool.
 */
export const unzipMemberCommand = (
  platform: NodeJS.Platform,
  systemRoot: string | undefined,
  archive: string,
  member: string,
  destination: string,
): [command: string, args: string[]] =>
  platform === "win32"
    ? [
        win32.join(systemRoot ?? "C:\\Windows", "System32", "tar.exe"),
        ["-xf", archive, "-C", destination, member],
      ]
    : ["unzip", ["-oq", archive, member, "-d", destination]];

/**
 * Downloads the official Bun build for `triple`, checks it against the
 * release's SHASUMS256.txt and returns the path of its `bun` executable.
 */
const fetchBun = async (triple: string): Promise<string> => {
  const name = BUN_BUILDS[triple]?.asset;
  if (name === undefined) throw new Error(`no Bun build for target ${triple}`);
  const windows = name.startsWith("bun-windows-");
  const base = `https://github.com/oven-sh/bun/releases/download/${BUN_TAG}`;
  const asset = `${name}.zip`;
  const cache = join(OUT, "cache", BUN_TAG);
  const archive = join(cache, asset);
  await mkdir(cache, { recursive: true });

  // The release's own list catches a download that went wrong on the way.
  const sums = await (await get(`${base}/SHASUMS256.txt`)).text();
  const published = sums
    .split("\n")
    .map((line) => line.split(/\s+/))
    .find(([, file]) => file === asset)?.[0];
  if (published === undefined) throw new Error(`${asset} is not in ${base}/SHASUMS256.txt`);

  if (!existsSync(archive) || (await sha256(archive)) !== published) {
    await writeFile(archive, new Uint8Array(await (await get(`${base}/${asset}`)).arrayBuffer()));
    const actual = await sha256(archive);
    if (actual !== published)
      throw new Error(`${asset}: sha256 ${actual}, but the release lists ${published}`);
  }

  const licenseUrl = `https://raw.githubusercontent.com/oven-sh/bun/${BUN_TAG}/LICENSE.md`;
  const cachedLicense = join(cache, "LICENSE.md");
  let licenseNeedsFetch = !existsSync(cachedLicense);
  if (!licenseNeedsFetch) {
    const content = await readFile(cachedLicense, "utf8");
    if (!content.trim()) {
      licenseNeedsFetch = true;
    }
  }
  if (licenseNeedsFetch) {
    const res = await get(licenseUrl);
    const text = await res.text();
    if (!text.trim()) {
      throw new Error(`empty response fetching Bun license from ${licenseUrl}`);
    }
    const tmpLicense = join(cache, `LICENSE.md.tmp.${process.pid}.${Date.now()}`);
    await writeFile(tmpLicense, text);
    await rename(tmpLicense, cachedLicense);
  }

  const member = `${name}/${windows ? "bun.exe" : "bun"}`;
  await run(
    ...unzipMemberCommand(process.platform, process.env.SystemRoot, archive, member, cache),
  );
  return join(cache, member);
};

/**
 * Compiles `purr-helper` (bin/purr-helper.ts) around the Bun executable at
 * `executablePath`, a build for `target` (by default, this machine). `trim`
 * takes out Bun's command-line tools (install, test, build and the rest), which
 * the app never runs; the runtime and its JIT stay. Nothing the helper's working directory holds is
 * read: no `.env`, no `bunfig.toml`. The system CA store is on, as
 * `--use-system-ca` turns it on for a plain Bun.
 *
 * `strip` refuses the result ("non-load segment … includes file header"), and
 * linuxdeploy, which bundles the AppImage, strips every binary it bundles, so
 * every AppImage build sets `NO_STRIP=1`: the release workflow, scripts/release.ts,
 * desktop/Dockerfile.linux and `build:desktop:release`. Nothing is lost: the
 * official Bun ships stripped and Cargo strips the shell.
 */
export const compileHelper = async ({
  executablePath,
  target,
  outfile,
}: {
  executablePath: string;
  target?: Bun.Build.CompileTarget;
  outfile: string;
}): Promise<void> => {
  const result = await Bun.build({
    entrypoints: [fileURLToPath(new URL("../bin/purr-helper.ts", import.meta.url))],
    minify: true,
    compile: {
      executablePath,
      // Bun.build rejects `target: undefined`; without the key it builds for this machine.
      ...(target === undefined ? {} : { target }),
      outfile,
      trim: true,
      execArgv: ["--use-system-ca"],
      autoloadDotenv: false,
      autoloadBunfig: false,
    },
  });
  if (!result.success) throw new AggregateError(result.logs, "purr-helper compile failed");
};

/** Builds dist/desktop/sidecar/purr-helper-<triple> from the official Bun build for `triple`. */
const buildHelper = async (triple: string): Promise<void> => {
  const build = BUN_BUILDS[triple];
  if (build === undefined) throw new Error(`no Bun build for target ${triple}`);
  const windows = build.asset.startsWith("bun-windows-");
  await mkdir(join(OUT, "sidecar"), { recursive: true });
  await compileHelper({
    executablePath: await fetchBun(triple),
    target: build.target,
    outfile: join(OUT, "sidecar", `purr-helper-${triple}${windows ? ".exe" : ""}`),
  });
};

/** THIRD_PARTY_NOTICES.md from its parts; the grammars section comes from the built grammars directory. */
export const renderNotices = ({
  jsLicenses,
  grammarNotices,
  syntaxQueryLicense,
  rustNotices,
  bunLicense,
  bunTag = BUN_TAG,
}: {
  jsLicenses: LicenseEntry[];
  grammarNotices: string;
  syntaxQueryLicense: string;
  rustNotices: string;
  bunLicense: string;
  bunTag?: string;
}): string => {
  const header = `# Third-party notices

purr ships with the following open source JavaScript packages, syntax grammars,
the desktop application's Rust crates, and the Bun runtime. Each is used under
its own license, reproduced below. These licenses apply only to the component
they cover; purr itself is licensed under LICENSE.md (source) and EULA.md
(official distributions).`;

  const jsSection = [
    "## JavaScript packages\n",
    ...jsLicenses.map(
      (entry) =>
        `### ${entry.name} ${entry.version}\n\nLicense: ${entry.identifier}\nSource: https://www.npmjs.com/package/${entry.name}/v/${entry.version}\n\n${fenceText(entry.text?.trim() ?? "")}\n`,
    ),
  ].join("\n");

  const bunSection = [
    "## Bun runtime",
    `Source: https://github.com/oven-sh/bun/tree/${bunTag}`,
    "Bun is shipped as purr-helper: the official Bun release executable, changed only " +
      "by `bun build --compile --trim`, which removes Bun's command-line tools and adds " +
      "a small program that starts purr. purr's server, command-line and worker code ships " +
      "as separate files next to it (server/*.mjs) and runs unchanged on a Bun built from " +
      "the source linked below (`bun server/cli.mjs`), including one relinked with modified " +
      "LGPL-covered components. Bun is " +
      "MIT-licensed and statically links LGPL-2 (JavaScriptCore/WebKit) and LGPL-2.1 " +
      "(tinycc) components; see the upstream source links and relinking instructions " +
      "below. For three years from your receipt of this distribution, PURR-LABS LTD " +
      "will also provide the corresponding source code for these LGPL-covered " +
      "components upon written request to support@purr-labs.com.",
    fenceText(bunLicense.trim()),
  ].join("\n\n");

  return (
    [
      header.trim(),
      jsSection.trim(),
      grammarNotices.trim(),
      `## Syntax queries\n\n${fenceText(syntaxQueryLicense.trim())}`,
      `## Rust crates\n\n${rustNotices.trim()}`,
      bunSection,
    ].join("\n\n") + "\n"
  );
};

export const loadWebLicenses = async (
  webPath = "web/dist/.vite/license.json",
  env: NodeJS.ProcessEnv = process.env,
): Promise<LicenseEntry[]> => {
  if (!existsSync(webPath)) {
    if (env.PURR_RELEASE || env.CI) {
      throw new Error(`missing ${webPath}; run "bun run build:web" first`);
    }
    console.warn(
      `notices: ${webPath} is missing, so this local build lists no web packages ` +
        '(run "bun run build:web" to include them)',
    );
    return [];
  }
  return JSON.parse(await readFile(webPath, "utf8"));
};

/** The web build's licence files: the app's, and the Mermaid render frame's (its own build). */
export const WEB_LICENSE_FILES = [
  "web/dist/.vite/license.json",
  "web/dist/.vite/license-mermaid-frame.json",
] as const;

/** Every web build's licences, in order (each through `loadWebLicenses`). */
export const loadAllWebLicenses = async (
  paths: readonly string[] = WEB_LICENSE_FILES,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LicenseEntry[]> => {
  const lists = await Promise.all(paths.map((path) => loadWebLicenses(path, env)));
  return lists.flat();
};

const assembleNotices = async (serverLicenses: LicenseEntry[]): Promise<void> => {
  const webLicenses = await loadAllWebLicenses();
  const cssLicenses = readCssImportedLicenses();

  const jsLicenses = applyMissingLicenseOverrides(
    enrichDualLicenses(
      dedupeAndSortJsLicenses([...webLicenses, ...serverLicenses, ...cssLicenses]),
    ),
  );

  checkJsLicenses(jsLicenses);

  const grammarNotices = await buildGrammarSection(resolveGrammarsDir());

  const syntaxLicensePath = "src/symbols/queries/locals/LICENSE";
  if (!existsSync(syntaxLicensePath)) {
    throw new Error(`missing ${syntaxLicensePath}`);
  }
  const syntaxQueryLicense = await readFile(syntaxLicensePath, "utf8");
  if (!syntaxQueryLicense.trim()) {
    throw new Error(`missing or empty ${syntaxLicensePath}`);
  }

  let rustNotices: string;
  try {
    rustNotices = execFileSync(
      "cargo-about",
      [
        "generate",
        "desktop/about.hbs",
        "-c",
        "desktop/about.toml",
        "-m",
        "desktop/Cargo.toml",
        "--fail",
      ],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "inherit"],
        maxBuffer: 64 * 1024 * 1024,
      },
    );
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    // A release build (PURR_RELEASE: scripts/release.ts and the release
    // workflow) and CI must list the Rust crates and run their license check.
    // Any other build without cargo-about still works, without them.
    if (process.env.PURR_RELEASE || process.env.CI) {
      throw new Error(
        "cargo-about is not installed; run: cargo install --locked --features cli cargo-about@0.9.3",
        { cause: error },
      );
    }
    console.warn(
      "notices: cargo-about is not installed, so this local build lists no Rust crates " +
        "(install it with: cargo install --locked --features cli cargo-about@0.9.3)",
    );
    rustNotices = "Rust crate licenses are listed in release builds.";
  }

  const bunLicense = await readFile(join(OUT, "cache", BUN_TAG, "LICENSE.md"), "utf8");
  const content = renderNotices({
    jsLicenses,
    grammarNotices,
    syntaxQueryLicense,
    rustNotices,
    bunLicense,
  });

  const noticesPath = "dist/notices/THIRD_PARTY_NOTICES.md";
  await mkdir(dirname(noticesPath), { recursive: true });
  await writeFile(noticesPath, content);

  console.log(`notices: wrote ${noticesPath} (${jsLicenses.length} JavaScript packages)`);
};

if (import.meta.main) {
  // purr-helper must be compiled by the Bun it ships, checked before anything is built: an older
  // Bun silently ignores `trim` (1.4.5 builds a 161 MB helper instead of an 89 MB one), and a
  // compiled program is only meant to run on the Bun release that compiled it.
  if (Bun.version !== BUN_VERSION)
    throw new Error(
      `run this build with Bun ${BUN_VERSION} (package.json packageManager), not ${Bun.version}`,
    );
  const { values } = parseArgs({ options: { target: { type: "string" } } });
  const triple =
    values.target ??
    process.env.TAURI_ENV_TARGET_TRIPLE ??
    HOST_TRIPLES[`${process.platform}-${process.arch}`];
  if (triple === undefined)
    throw new Error(`no target triple for ${process.platform}-${process.arch}`);
  const [serverLicenses] = await Promise.all([bundleServer(), buildHelper(triple)]);
  await assembleNotices(serverLicenses);
}
