// Pinned git configuration (design 2026-12-09 §6): every command purr parses
// gives the same output under a hostile repository config as on a clean one,
// while the declared inputs (attributes and the selected driver's config) are
// still honored.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import * as git from "../src/git.ts";
import { diffPosition } from "../src/commitAnchor.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" });

const lines = (items: readonly string[]): string => `${items.join("\n")}\n`;

/** `big.txt`: two changes 12 unchanged lines apart, two hunks at -U3. */
const bigOld = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
const bigNew = bigOld.map((l, i) => (i === 9 || i === 22 ? `${l} changed` : l));

interface Fixture {
  root: string;
  /** Root commit. */
  c1: string;
  /** Modifies every file. */
  c2: string;
  /** Renames old.ts to new.ts. */
  c3: string;
}

const buildFixture = (t: TestContext): Fixture => {
  const root = tmpDir(t, "purr-pins-");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  const write = (files: Record<string, string>) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, path, ".."), { recursive: true });
      writeFileSync(join(root, path), text);
    }
  };
  /** Commits the tree, with the gitlink `sub` at `link` (`add -A` would drop it: no checkout). */
  const commit = (message: string, link: string) => {
    sh(root, "add", "-A");
    sh(root, "update-index", "--add", "--cacheinfo", `160000,${link},sub`);
    sh(root, "commit", "-qm", message);
    return sh(root, "rev-parse", "HEAD").trim();
  };
  write({
    ".gitattributes": "*.dat -diff\n*.foo diff=custom\n",
    "root.txt": "root\n",
    "a.txt": "a\n",
    "z.txt": "z\n",
    "num.txt": lines(["b", "a", "b", "c", "a", "a"]),
    "café.ts": "one\n",
    "blob.dat": "one\n",
    "x.foo": "one\n",
    "big.txt": lines(bigOld),
    "old.ts": lines(["export const a = 1;", "export const b = 2;", "export const c = 3;"]),
  });
  const c1 = commit("root", "1".repeat(40));
  write({
    "a.txt": "a2\n",
    "z.txt": "z2\n",
    "num.txt": lines(["c", "b", "b", "b", "a", "a"]),
    "café.ts": "two\n",
    "blob.dat": "two\n",
    "x.foo": "two\n",
    "big.txt": lines(bigNew),
  });
  const c2 = commit("modify", "2".repeat(40));
  sh(root, "mv", "old.ts", "new.ts");
  const c3 = commit("rename", "2".repeat(40));
  return { root, c1, c2, c3 };
};

/** Every pinned key at a non-default value, and the config purr must not read. */
const HOSTILE: Record<string, string> = {
  "diff.algorithm": "histogram",
  "diff.interHunkContext": "10",
  "diff.indentHeuristic": "false",
  "diff.relative": "true",
  "diff.renames": "false",
  "diff.renameLimit": "1",
  "core.bigFileThreshold": "1",
  "core.quotePath": "false",
  "color.ui": "always",
  "diff.submodule": "log",
  "diff.ignoreSubmodules": "all",
  "diff.suppressBlankEmpty": "true",
  "diff.mnemonicPrefix": "true",
  "diff.noprefix": "true",
  "diff.context": "7",
  "log.showRoot": "false",
  "log.showSignature": "true",
  "blame.showRoot": "true",
};

const makeHostile = (root: string): void => {
  writeFileSync(join(root, ".git", "order"), "z.txt\n*\n");
  sh(root, "config", "diff.orderFile", join(root, ".git", "order"));
  for (const [key, value] of Object.entries(HOSTILE)) sh(root, "config", key, value);
};

/** Everything each builder returns for the fixture. */
const snapshot = async ({ root, c1, c2, c3 }: Fixture) => {
  const walk = async (args: string[]) => (await git.walkGit(args, { dir: root })).stdout.toString();
  const patch = await git.rawDiffOrNull({ base: c1, head: c2, dir: root });
  return {
    patch,
    rootPatch: await git.rawDiffOrNull({ base: "", head: "", commit: c1, dir: root }),
    patchIds: [...((await git.patchIds(c1, c3, root)) ?? new Map()).entries()],
    numstat: await git.numstatInRange(c1, c2, root),
    filesInRange: await git.filesInRange(c1, c2, root),
    nameStatus: await git.nameStatus(c2, c3, root),
    deltas: [
      ...(
        await git.firstParentDeltas(
          [
            { oid: c1, parent: null },
            { oid: c3, parent: c2 },
          ],
          root,
        )
      ).entries(),
    ],
    filesInCommit: await git.filesInCommit(c1, root),
    commitMeta: await git.commitMeta(c3, root),
    chainLog: await git.chainLog(c1, c3, root),
    history: await git.fileHistory(c3, "new.ts", root),
    lineMap: await git.lineMap(c1, "num.txt", c2, "num.txt", root),
    blame: await git.standardBlame(root, c3, "root.txt", { from: 1, to: 1 }, { ignoreRevs: false }),
    historyDiff: await walk(git.diffArgs(["-U0", `${c1}:num.txt`, `${c2}:num.txt`])),
    historyNames: await walk(git.diffArgs(["-M", "--name-status", "-z", c2, c3])),
    historyBlame: await walk(git.blameArgs(["-L", "1,1", c3, "--", "root.txt"])),
    position: diffPosition(git.parseDiff(patch ?? ""), "big.txt", "RIGHT", 23),
  };
};

void test("every parsed git command ignores hostile repository config", async (t) => {
  const fixture = buildFixture(t);
  const { root, c1 } = fixture;
  const clean = await snapshot(fixture);

  // The clean run says something, and the fixture discriminates.
  const files = git.parseDiff(clean.patch ?? "");
  assert.deepEqual(
    files.map((f) => f.path),
    ["a.txt", "big.txt", "blob.dat", "café.ts", "num.txt", "sub", "x.foo", "z.txt"],
  );
  assert.equal(files.find((f) => f.path === "big.txt")?.hunks.length, 2);
  assert.equal(files.find((f) => f.path === "blob.dat")?.binary, true);
  assert.equal(files.find((f) => f.path === "x.foo")?.binary, false);
  assert.match(clean.patch ?? "", /"a\/caf\\303\\251\.ts"/);
  assert.ok(git.parseDiff(clean.rootPatch ?? "").some((f) => f.path === "root.txt"));
  assert.equal(clean.patchIds.length, 2);
  assert.deepEqual(
    clean.numstat.find((f) => f.path === "num.txt"),
    { path: "num.txt", additions: 2, deletions: 2 },
  );
  const histogram = sh(
    root,
    "-c",
    "diff.algorithm=histogram",
    "diff",
    "--numstat",
    c1,
    fixture.c2,
    "--",
    "num.txt",
  );
  assert.match(histogram, /^3\t3\tnum\.txt/);
  assert.equal(clean.filesInRange[0]?.path, "a.txt");
  assert.deepEqual(clean.nameStatus, [{ status: "renamed", oldPath: "old.ts", path: "new.ts" }]);
  assert.ok(clean.filesInCommit.some((f) => f.path === "root.txt"));
  assert.equal(clean.history.commits[0]?.previousPath, "old.ts");
  assert.equal(clean.lineMap.status, "mapped");
  assert.equal(clean.lineMap.hunks.length, 3);
  assert.match(clean.historyBlame, /^boundary$/m);
  assert.ok(clean.position !== null);
  assert.equal(clean.position.position, 14);

  makeHostile(root);
  assert.deepEqual(await snapshot(fixture), clean);
});

void test("a binary change's patch id does not depend on core.abbrev", async (t) => {
  const { root, c1, c2 } = buildFixture(t);
  const ids = async (abbrev: string) => {
    sh(root, "config", "core.abbrev", abbrev);
    return [...((await git.patchIds(c1, c2, root)) ?? new Map()).values()];
  };
  const short = await ids("5");
  assert.equal(short.length, 1);
  assert.deepEqual(await ids("15"), short);
});

void test("a selected diff driver's config is honored", async (t) => {
  const fixture = buildFixture(t);
  const { root, c1, c2 } = fixture;
  const foo = async () =>
    git
      .parseDiff((await git.rawDiffOrNull({ base: c1, head: c2, dir: root })) ?? "")
      .find((f) => f.path === "x.foo")?.binary;
  assert.equal(await foo(), false);
  sh(root, "config", "diff.custom.binary", "true");
  assert.equal(await foo(), true);
});

void test("a global driver setting reaches the pane, not line history", async (t) => {
  const fixture = buildFixture(t);
  const { root, c1, c2 } = fixture;
  const global = join(tmpDir(t, "purr-pins-global-"), "config");
  writeFileSync(global, '[diff "custom"]\n\tbinary = true\n');
  withEnv(t, { GIT_CONFIG_GLOBAL: global });
  const pane = git
    .parseDiff((await git.rawDiffOrNull({ base: c1, head: c2, dir: root })) ?? "")
    .find((f) => f.path === "x.foo");
  assert.equal(pane?.binary, true);
  const history = await git.walkGit(git.diffArgs(["-U0", `${c1}:x.foo`, `${c2}:x.foo`]), {
    dir: root,
  });
  assert.match(history.stdout.toString(), /^@@ -1 \+1 @@/m);
});

void test("a signed rename keeps its oid and previous path in follow history", async (t) => {
  const fixture = buildFixture(t);
  const { root } = fixture;
  const keyDir = tmpDir(t, "purr-pins-key-");
  const key = join(keyDir, "key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", key]);
  sh(root, "config", "gpg.format", "ssh");
  sh(root, "config", "user.signingKey", key);
  sh(root, "mv", "new.ts", "renamed.ts");
  sh(root, "commit", "-S", "-qm", "signed rename");
  const signed = sh(root, "rev-parse", "HEAD").trim();
  sh(root, "config", "log.showSignature", "true");
  const history = await git.fileHistory(signed, "renamed.ts", root);
  assert.equal(history.commits[0]?.oid, signed);
  assert.equal(history.commits[0]?.previousPath, "new.ts");
  const meta = await git.commitMeta(signed, root);
  assert.equal(meta.oid, signed);
});
