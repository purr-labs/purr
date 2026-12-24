// `purr-helper`, the desktop app's runtime, is compiled from the Bun running
// this suite exactly as the release compiles it from the official build
// (`compileHelper`), then run on a stand-in entry that reports what it saw.
// Covers what the compiled build itself decides and `bun test` on the sources
// never sees: the CLI launchers already installed on users' machines (a plain
// Bun's flags before the entry) keep working; a `.env` or `bunfig.toml` in
// the working directory, which for the CLI is the user's repo, is not read;
// the system CA store is on.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { compileHelper } from "../scripts/build-desktop-sidecar.ts";
import { tmpDir } from "./helpers/tmp.ts";

const execFileAsync = promisify(execFile);

/** Prints what an entry sees, and which entry it is, as JSON on stdout. */
const REPORTER = `console.log(JSON.stringify({
  entry: import.meta.url,
  argv: process.argv.slice(1),
  execArgv: process.execArgv,
  dotenv: process.env.PURR_HELPER_TEST_DOTENV ?? null,
  preloaded: globalThis.purrHelperTestPreloaded ?? false,
}));
`;

interface Fixture {
  helper: string;
  server: string;
  /** The working directory: a repo holding a `.env` and a `bunfig.toml` with a preload. */
  repo: string;
}

const fixture = async (t: TestContext): Promise<Fixture> => {
  const root = tmpDir(t, "purr-helper-");
  const server = join(root, "server");
  const repo = join(root, "repo");
  mkdirSync(server);
  mkdirSync(repo);
  writeFileSync(join(server, "cli.mjs"), REPORTER);
  writeFileSync(join(server, "desktopMain.mjs"), REPORTER);
  writeFileSync(join(server, "other.mjs"), REPORTER);
  writeFileSync(join(repo, ".env"), "PURR_HELPER_TEST_DOTENV=read\n");
  writeFileSync(join(repo, "preload.mjs"), "globalThis.purrHelperTestPreloaded = true;\n");
  writeFileSync(join(repo, "bunfig.toml"), 'preload = ["./preload.mjs"]\n');
  const helper = join(root, process.platform === "win32" ? "purr-helper.exe" : "purr-helper");
  await compileHelper({ executablePath: process.execPath, outfile: helper });
  return { helper, server, repo };
};

interface Report {
  entry: string;
  argv: string[];
  execArgv: string[];
  dotenv: string | null;
  preloaded: boolean;
}

const isReport = (value: unknown): value is Report =>
  typeof value === "object" &&
  value !== null &&
  "entry" in value &&
  typeof value.entry === "string" &&
  "argv" in value &&
  Array.isArray(value.argv) &&
  "execArgv" in value &&
  Array.isArray(value.execArgv);

const run = async ({ helper, repo }: Fixture, args: string[]): Promise<Report> => {
  const { stdout } = await execFileAsync(helper, args, { cwd: repo });
  const report: unknown = JSON.parse(stdout);
  assert.ok(isReport(report), stdout);
  return report;
};

void test("purr-helper runs an installed launcher's command line: Bun's flags skipped, the CLI's arguments kept", async (t) => {
  const f = await fixture(t);
  const cli = join(f.server, "cli.mjs");
  const report = await run(f, [
    "--no-env-file",
    // A path may hold any byte but NUL, a newline included.
    `--config=${join(f.server, "odd\ndir", "bunfig.toml")}`,
    "--use-system-ca",
    cli,
    "status",
    "--no-open",
  ]);
  // Bun imports the entry by its real path (macOS: /var/... is /private/var/...).
  assert.equal(report.entry, pathToFileURL(realpathSync(cli)).href);
  assert.deepEqual(report.argv, [cli, "status", "--no-open"]);
});

void test("purr-helper runs the desktop shell's command line, the entry alone", async (t) => {
  const f = await fixture(t);
  const entry = join(f.server, "desktopMain.mjs");
  const report = await run(f, [entry]);
  assert.equal(report.entry, pathToFileURL(realpathSync(entry)).href);
  assert.deepEqual(report.argv, [entry]);
});

void test("purr-helper reads neither the working directory's .env nor its bunfig.toml", async (t) => {
  const f = await fixture(t);
  const report = await run(f, [join(f.server, "cli.mjs")]);
  assert.equal(report.dotenv, null, ".env must not be loaded");
  assert.equal(report.preloaded, false, "bunfig.toml's preload must not run");
});

void test("purr-helper turns the system CA store on", async (t) => {
  const f = await fixture(t);
  const report = await run(f, [join(f.server, "cli.mjs")]);
  assert.ok(report.execArgv.includes("--use-system-ca"), JSON.stringify(report.execArgv));
});

void test("purr-helper refuses a file not named like one of the two bundled entries", async (t) => {
  const f = await fixture(t);
  for (const args of [[], ["--use-system-ca"], [join(f.server, "other.mjs")]]) {
    await assert.rejects(
      execFileAsync(f.helper, args, { cwd: f.repo }),
      (error: { code?: number; stdout?: string }) => error.code === 2 && error.stdout === "",
      JSON.stringify(args),
    );
  }
  assert.ok(existsSync(f.helper));
});

// `strip` refuses the compiled helper and linuxdeploy strips every binary it
// bundles into an AppImage, so a build path without NO_STRIP fails to bundle.
void test("every AppImage build sets NO_STRIP, which the compiled purr-helper needs", () => {
  const paths: [file: string, setting: string][] = [
    [".github/workflows/release.yml", 'NO_STRIP: "1"'],
    ["scripts/release.ts", 'NO_STRIP: "1"'],
    ["desktop/Dockerfile.linux", "ENV NO_STRIP=1"],
    ["package.json", "NO_STRIP=1 tauri build"],
  ];
  for (const [file, setting] of paths)
    assert.ok(readFileSync(file, "utf8").includes(setting), `${file} must set ${setting}`);
});
