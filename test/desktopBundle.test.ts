// The packaged server loads its workers by URL, which only works when the
// bundle step (`scripts/build-desktop-sidecar.ts`) rewrote those URLs to the
// bundled `.mjs` workers. That fails only in the packaged app, never under
// `bun test` on the sources, so this bundles the move service and its worker
// with the same plugin into a scratch directory, imports the bundled service
// from there (no sources, no network) and has the worker find a move.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { bundle } from "../scripts/build-desktop-sidecar.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { createDisposerScope } from "../src/cache.ts";

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], {
    cwd,
    encoding: "utf8",
  }).trim();

void test("the bundled move service runs its bundled worker and detects a move", async (t) => {
  const out = tmpDir(t, "purr-desktop-bundle-");
  const previous = process.env.PURR_CACHE_DIR;
  process.env.PURR_CACHE_DIR = tmpDir(t, "purr-desktop-bundle-cache-");
  t.after(() => {
    if (previous === undefined) delete process.env.PURR_CACHE_DIR;
    else process.env.PURR_CACHE_DIR = previous;
  });

  await bundle(["src/moveService.ts", "src/moveWorker.ts"], out);
  assert.ok(existsSync(join(out, "moveWorker.mjs")));

  const repo = tmpDir(t, "purr-desktop-bundle-repo-");
  git(repo, "init", "-q", "-b", "main");
  const fn = "export function calculateStuff(n: number): number {\n  return n * 42;\n}\n";
  writeFileSync(join(repo, "fileA.ts"), fn);
  writeFileSync(join(repo, "fileB.ts"), "export const empty = true;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const baseRev = git(repo, "rev-parse", "HEAD");
  writeFileSync(join(repo, "fileA.ts"), "");
  writeFileSync(join(repo, "fileB.ts"), `export const empty = true;\n\n${fn}`);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "head");
  const headRev = git(repo, "rev-parse", "HEAD");

  const bundled: typeof import("../src/moveService.ts") = await import(
    pathToFileURL(join(out, "moveService.mjs")).href
  );
  const scope = createDisposerScope();
  t.after(() => scope.dispose());
  const service = new bundled.MoveService({ scope });
  t.after(() => service.terminate());
  const result = await service.getMoves({ repoDir: repo, baseRev, headRev });

  assert.equal(result.moves.length, 1);
  assert.equal(result.moves[0]?.source.path, "fileA.ts");
  assert.equal(result.moves[0]?.target.path, "fileB.ts");
});

void test("the bundle step fails when a worker URL is not rewritten", async (t) => {
  // The service's worker URL is rewritten, but its worker is not an entrypoint,
  // so the rewrite points at a file that is never built.
  await assert.rejects(
    bundle(["src/moveService.ts"], tmpDir(t, "purr-desktop-bundle-")),
    /exactly one rewrite per worker/,
  );
});
