#!/usr/bin/env bun
// Builds what the desktop shell (`desktop/`) bundles besides itself:
//
// - dist/desktop/server/: the server entry, its three worker entries and the
//   CLI (`cli.mjs`, from bin/purr.ts), each bundled into one ESM file. The
//   workers stay separate files because `new Worker(url)` loads them by
//   path; the plugin below points those URLs at the `.mjs` outputs.
//   `server.ts` finds the web UI at `../web/dist/` from its own file, which
//   is where tauri.conf.json puts it. `bunfig.toml` is deliberately empty:
//   Bun reads `./bunfig.toml` (and its `preload` scripts) and `./.env` from
//   the CURRENT directory, and the CLI runs with the user's repo as cwd, so
//   the launcher passes `--no-env-file --config=<server>/bunfig.toml` and
//   this file is what `--config` finds.
// - dist/desktop/sidecar/purr-helper-<target triple>: the official Bun binary for
//   the target, in the version package.json's `packageManager` names, checked
//   against the release's SHASUMS256.txt. Tauri's `externalBin` wants the
//   triple suffix and strips it when bundling.
//
// A plain Bun running the bundle rather than `bun build --compile`: the same
// size (a compiled binary IS the Bun binary plus the bundle), but compiled code
// sees `import.meta.url` inside Bun's virtual `/$bunfs/`, so `server.ts` would
// no longer find `../web/dist/` on disk.
//
// `--target <triple>` builds for another platform (CI matrix, or a universal
// macOS build). Without it: `TAURI_ENV_TARGET_TRIPLE`, which `tauri build
// --target …` sets for its beforeBuildCommand (so a cross build fetches the
// right Bun), else this machine's.
//
// Importing this file only gives `bundle` and `SERVER_ENTRYPOINTS`; the build
// runs when it is the entry point.

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import pkg from "../package.json" with { type: "json" };
import { GRAMMAR_IDS } from "../src/highlight/policy.ts";
import { resolveGrammarsDir, resolveRuntimeWasm } from "../src/highlightWorker.ts";

// The Bun the app ships is the release `packageManager` in package.json names,
// the same Bun CI builds and tests on; moving to a new Bun is that one line.
const BUN_VERSION = /^bun@([0-9]+\.[0-9]+\.[0-9]+)$/.exec(pkg.packageManager)?.[1];
if (BUN_VERSION === undefined)
  throw new Error(`package.json packageManager is not bun@X.Y.Z: ${pkg.packageManager}`);

/** The GitHub release tag of the Bun the app ships. */
const BUN_TAG = `bun-v${BUN_VERSION}`;

/**
 * The official Bun build the app ships, per Rust target triple: the release
 * asset, minus `.zip`. The x64 builds are the `baseline` ones: the default x64
 * build needs AVX2 and dies with an illegal instruction on older CPUs, and
 * baseline costs nothing in size.
 */
const BUN_ASSETS: Record<string, string | undefined> = {
  "aarch64-apple-darwin": "bun-darwin-aarch64",
  // No Intel macOS build ships today; an Intel build is one matrix line away.
  "x86_64-apple-darwin": "bun-darwin-x64-baseline",
  "x86_64-unknown-linux-gnu": "bun-linux-x64-baseline",
  "aarch64-unknown-linux-gnu": "bun-linux-aarch64",
  "x86_64-pc-windows-msvc": "bun-windows-x64-baseline",
  "aarch64-pc-windows-msvc": "bun-windows-aarch64",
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
): Promise<void> => {
  const rewritten: string[] = [];
  const result = await Bun.build({
    entrypoints,
    outdir,
    naming,
    target: "bun",
    format: "esm",
    minify: true,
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
};

/**
 * Copies the `web-tree-sitter.wasm` runtime and every grammar directory
 * (`GRAMMAR_IDS`) into `${outdir}/grammars/`, using the same resolution order
 * as `src/highlightWorker.ts` (§8).
 */
export const copyGrammars = async (outdir: string): Promise<void> => {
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

const bundleServer = async (): Promise<void> => {
  await rm(join(OUT, "server"), { recursive: true, force: true });
  const outdir = join(OUT, "server");
  await Promise.all([
    bundle(SERVER_ENTRYPOINTS, outdir),
    // A build of its own: `naming` applies to every entry, and the launchers
    // run `cli.mjs`, not `purr.mjs`. It loads the server's workers, which the
    // server build puts next to it.
    bundle(["bin/purr.ts"], outdir, {
      naming: "cli.mjs",
      workers: workerNames(SERVER_ENTRYPOINTS),
    }),
  ]);
  await writeFile(
    join(OUT, "server", "bunfig.toml"),
    "# Intentionally empty: `purr-helper --config=<this file>` keeps Bun from loading the bunfig.toml\n# (and its preload scripts) of whatever repo the CLI runs in.\n",
  );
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

const fetchBun = async (triple: string): Promise<void> => {
  const name = BUN_ASSETS[triple];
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

  const member = `${name}/${windows ? "bun.exe" : "bun"}`;
  // Windows' own tar (bsdtar) reads zip; elsewhere `unzip` is the dependable tool.
  if (process.platform === "win32") await run("tar", ["-xf", archive, "-C", cache, member]);
  else await run("unzip", ["-oq", archive, member, "-d", cache]);
  const out = join(OUT, "sidecar", `purr-helper-${triple}${windows ? ".exe" : ""}`);
  await mkdir(join(OUT, "sidecar"), { recursive: true });
  await copyFile(join(cache, member), out);
  await chmod(out, 0o755);
};

if (import.meta.main) {
  const { values } = parseArgs({ options: { target: { type: "string" } } });
  const triple =
    values.target ??
    process.env.TAURI_ENV_TARGET_TRIPLE ??
    HOST_TRIPLES[`${process.platform}-${process.arch}`];
  if (triple === undefined)
    throw new Error(`no target triple for ${process.platform}-${process.arch}`);
  await Promise.all([bundleServer(), fetchBun(triple)]);
}
