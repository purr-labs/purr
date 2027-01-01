import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

import type { CodeBlock } from "@purr/api-types";

import {
  APP_DIR,
  BIG_FILE,
  LOCKFILE,
  NESTED_FILE,
  buildFixture,
  // @ts-expect-error — a plain .mjs module without types
} from "../perf/fixture.mjs";
import { parseDiff } from "../src/git.ts";
import { createEngine } from "../src/highlight/engine.ts";

const tree = (clone: string, rev: string): string =>
  execFileSync("git", ["-C", clone, "rev-parse", `${rev}^{tree}`], { encoding: "utf8" }).trim();

void test("the perf fixture has a 10k-line file, a 60-file folder and a lockfile, all changed", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "purr-perf-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fixture = buildFixture(dir);
  const lines = (rev: string, path: string): number =>
    execFileSync("git", ["-C", fixture.clone, "show", `${rev}:${path}`], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).split("\n").length - 1;
  assert.equal(lines(fixture.base, BIG_FILE), 10_000);
  const appFiles = fixture.files.filter((file: { path: string }) =>
    file.path.startsWith(`${APP_DIR}/`),
  );
  assert.equal(appFiles.length, 60);
  assert.ok(fixture.files.some((file: { path: string }) => file.path === LOCKFILE));
  const big = fixture.files.find((file: { path: string }) => file.path === BIG_FILE);
  assert.ok(big && big.additions + big.deletions > 400 && big.additions + big.deletions < 5000);
  assert.ok(fixture.extraPrs, "must have extraPrs");
  assert.equal(Object.keys(fixture.extraPrs).length, 8);
  for (let p = 101; p <= 108; p++) {
    const prRef = execFileSync("git", ["-C", fixture.origin, "rev-parse", `refs/pull/${p}/head`], {
      encoding: "utf8",
    }).trim();
    assert.equal(prRef.length, 40);
  }
  // Deterministic: a second build produces the same head commit tree.
  const again = buildFixture(mkdtempSync(join(tmpdir(), "purr-perf-fixture-")));
  assert.equal(tree(again.clone, again.head), tree(fixture.clone, fixture.head));
  rmSync(join(again.clone, ".."), { recursive: true, force: true });
});

void test("the perf fixture's nested file is valid, 8 blocks deep, and has 40 hunks inside them", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "purr-perf-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { clone, base, head, nestedPr } = buildFixture(dir, { extraPrs: 0 });
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", clone, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });

  // In a PR of its own: the others, and their trees, don't have it.
  assert.deepEqual(
    nestedPr.files.map(({ path }: { path: string }) => path),
    [NESTED_FILE],
  );
  for (const rev of [base, head]) assert.equal(git("ls-tree", "-r", rev, "--", NESTED_FILE), "");

  const engine = createEngine({ grammarsDir: join(process.cwd(), "grammars", "dist") });
  const blocksAt = async (rev: string): Promise<CodeBlock[]> => {
    const text = git("show", `${rev}:${NESTED_FILE}`);
    // Loading it is its syntax check.
    const copy = join(dir, `${rev}.ts`);
    writeFileSync(copy, text);
    await import(pathToFileURL(copy).href);
    const blocks = await engine.extractBlocks(text, "typescript");
    assert.ok(blocks);
    return blocks;
  };
  const depthsOf = (blocks: CodeBlock[]): number[] => {
    const depths: number[] = [];
    for (const { parent } of blocks) depths.push(parent === null ? 1 : depths[parent]! + 1);
    return depths;
  };
  const old = git("show", `${nestedPr.base}:${NESTED_FILE}`).trimEnd().split("\n");
  assert.equal(old.length, 10_000);
  const blocks = await blocksAt(nestedPr.head);
  for (const each of [blocks, await blocksAt(nestedPr.base)]) {
    assert.equal(Math.max(...depthsOf(each)), 8);
    // One around the whole file.
    assert.equal(depthsOf(each).filter((depth) => depth === 1).length, 1);
    assert.equal(each[0]!.start.line, 1);
    assert.ok(each[0]!.close >= 10_000);
    for (const kind of ["callback", "else", "try", "loop"] as const)
      assert.ok(each.filter((block) => block.kind === kind).length > 200, kind);
  }

  const [file] = parseDiff(git("diff", "-U3", nestedPr.base, nestedPr.head));
  assert.equal(file!.hunks.length, 40);
  const around = file!.hunks.map(
    ({ newStart }) =>
      blocks.filter(({ start, close }) => start.line < newStart && close >= newStart).length,
  );
  assert.ok(Math.min(...around) >= 5, around.join(" "));
  assert.ok(around.filter((count) => count === 8).length >= 20, around.join(" "));
});

// Git exports GIT_DIR (and friends) to hooks: inherited from one, it pointed
// every fixture git command at the hook's repository — the fixture's commits
// landed on its branch, its identity in that repository's config, and its
// push went to that repository's real remote.
void test("the perf fixture builds its own repository even under a git hook's environment", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "purr-perf-fixture-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const decoy = join(dir, "decoy");
  execFileSync("git", ["init", "-q", decoy]);
  const saved = { GIT_DIR: process.env.GIT_DIR };
  process.env.GIT_DIR = join(decoy, ".git");
  let fixture: { clone: string; head: string } | undefined;
  try {
    fixture = buildFixture(join(dir, "fixture"));
  } catch {
    // Asserted below: whatever it did, it did to the decoy.
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const inDecoy = (...args: string[]): string =>
    execFileSync("git", ["-C", decoy, ...args], { encoding: "utf8" }).trim();
  assert.equal(inDecoy("rev-list", "--all", "--count"), "0", "no commits in the hook's repository");
  assert.equal(inDecoy("config", "--local", "--list").includes("user.email"), false);
  assert.ok(fixture, "the fixture built");
  assert.equal(tree(fixture.clone, fixture.head).length, 40);
});
