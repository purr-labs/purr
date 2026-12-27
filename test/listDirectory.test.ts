// `listDirectory` reads one directory of a revision's tree as a stream that stops at a cap, and
// `requireObject` tells a revision the clone no longer holds from a path that isn't in it.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  listDirectory,
  RepoMissingError,
  requireObject,
  RevisionMissingError,
  setGitLauncherForTests,
} from "../src/git.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { tmpDir } from "./helpers/tmp.ts";

const GONE = "1".repeat(40);

const treeRepo = (t: TestContext): { dir: string; rev: string } => {
  const dir = tmpDir(t, "purr-list-directory-");
  builderGit("init", "-q", "-b", "main", dir);
  mkdirSync(join(dir, "src/deep"), { recursive: true });
  mkdirSync(join(dir, "src/*"), { recursive: true });
  writeFileSync(join(dir, "README.md"), "read me\n");
  writeFileSync(join(dir, "src/b.ts"), "b\n");
  writeFileSync(join(dir, "src/new\nline.ts"), "n\n");
  writeFileSync(join(dir, "src/deep/c.ts"), "c\n");
  writeFileSync(join(dir, "src/*/star.ts"), "s\n");
  symlinkSync("b.ts", join(dir, "src/link"));
  builderGit("-C", dir, "add", "-A");
  // A submodule, recorded by its commit alone.
  builderGit("-C", dir, "update-index", "--add", "--cacheinfo", `160000,${GONE},src/sub`);
  builderGit("-C", dir, "commit", "-qm", "tree");
  return { dir, rev: builderGit("-C", dir, "rev-parse", "HEAD") };
};

void test("listDirectory lists one directory with what each entry is", async (t) => {
  const { dir, rev } = treeRepo(t);
  assert.deepEqual(await listDirectory(rev, "", { dir, maxEntries: 10 }), {
    entries: [
      { name: "README.md", kind: "file" },
      { name: "src", kind: "directory" },
    ],
    cut: false,
  });
  assert.deepEqual(await listDirectory(rev, "src", { dir, maxEntries: 10 }), {
    entries: [
      { name: "*", kind: "directory" },
      { name: "b.ts", kind: "file" },
      { name: "deep", kind: "directory" },
      { name: "link", kind: "symlink" },
      { name: "new\nline.ts", kind: "file" },
      { name: "sub", kind: "submodule" },
    ],
    cut: false,
  });
  // A path is a name, never a pattern.
  assert.deepEqual(await listDirectory(rev, "src/*", { dir, maxEntries: 10 }), {
    entries: [{ name: "star.ts", kind: "file" }],
    cut: false,
  });
});

void test("listDirectory reads a tree that belongs to no commit", async (t) => {
  // A replayed left side is a tree, not a commit.
  const { dir, rev } = treeRepo(t);
  const tree = builderGit("-C", dir, "rev-parse", `${rev}^{tree}`);
  const listed = await listDirectory(tree, "src/deep", { dir, maxEntries: 10 });
  assert.deepEqual(listed, { entries: [{ name: "c.ts", kind: "file" }], cut: false });
});

void test("listDirectory stops at its cap and says so", async (t) => {
  const { dir, rev } = treeRepo(t);
  const two = await listDirectory(rev, "", { dir, maxEntries: 2 });
  assert.deepEqual([two?.entries.length, two?.cut], [2, false]);
  const all = (await listDirectory(rev, "", { dir, maxEntries: 9 }))?.entries ?? [];
  const next = await listDirectory(rev, "", { dir, maxEntries: 1, skip: 1 });
  assert.deepEqual(next, { entries: all.slice(1, 2), cut: all.length > 2 });
  const past = await listDirectory(rev, "", { dir, maxEntries: 1, skip: all.length });
  assert.deepEqual(past, { entries: [], cut: false });
  const one = await listDirectory(rev, "", { dir, maxEntries: 1 });
  assert.deepEqual(one, { entries: [{ name: "README.md", kind: "file" }], cut: true });
});

void test("listDirectory answers null where there is no directory", async (t) => {
  const { dir, rev } = treeRepo(t);
  assert.equal(await listDirectory(rev, "nope", { dir, maxEntries: 9 }), null);
  assert.equal(await listDirectory(rev, "README.md", { dir, maxEntries: 9 }), null);
  assert.equal(await listDirectory(rev, "src/sub", { dir, maxEntries: 9 }), null);
  // A submodule whose commit this very clone happens to hold is still not a directory of `rev`.
  builderGit("-C", dir, "update-index", "--add", "--cacheinfo", `160000,${rev},own`);
  builderGit("-C", dir, "commit", "-qm", "own commit as a submodule");
  const next = builderGit("-C", dir, "rev-parse", "HEAD");
  assert.equal(await listDirectory(next, "own", { dir, maxEntries: 9 }), null);
  assert.equal(await listDirectory(next, "own/src", { dir, maxEntries: 9 }), null);
});

void test("a revision the clone lacks is not an absent path", async (t) => {
  const { dir, rev } = treeRepo(t);
  await assert.rejects(listDirectory(GONE, "", { dir, maxEntries: 9 }), RevisionMissingError);
  await assert.rejects(listDirectory(GONE, "src", { dir, maxEntries: 9 }), RevisionMissingError);
  await assert.rejects(requireObject(GONE, { dir }), RevisionMissingError);
  await requireObject(rev, { dir });
  rmSync(dir, { recursive: true });
  await assert.rejects(requireObject(rev, { dir }), RepoMissingError);
});

void test("listDirectory stops git at its cap, and at a name with no end", async (t) => {
  const { dir, rev } = treeRepo(t);
  const entry = `100644 blob ${GONE}\\ta\\000`;
  for (const printed of [`printf '${entry}${entry}'`, "head -c 200000 /dev/zero | tr '\\0' x"]) {
    let listing: ChildProcess | undefined;
    const restore = setGitLauncherForTests((base) => ({
      ...base,
      spawn: (args, options) => {
        if (!args.includes("ls-tree")) return base.spawn(args, options);
        listing = spawn("/bin/sh", ["-c", `${printed}; exec sleep 5`], options);
        return listing;
      },
    }));
    try {
      assert.equal((await listDirectory(rev, "", { dir, maxEntries: 1 }))?.cut, true);
      assert.equal(listing?.signalCode, "SIGTERM");
    } finally {
      restore();
    }
  }
});

void test("listDirectory stops git when its signal aborts", async (t) => {
  const children: ChildProcess[] = [];
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (_args, options) => {
      const child = spawn("/bin/sh", ["-c", "printf x; exec sleep 5"], options);
      children.push(child);
      return child;
    },
  }));
  t.after(restore);
  const controller = new AbortController();
  const reason = new Error("abandoned");
  const listing = listDirectory(GONE, "", { maxEntries: 9, signal: controller.signal });
  children[0]!.stdout!.once("data", () => controller.abort(reason));
  await assert.rejects(listing, (error) => error === reason);
  assert.equal(children[0]!.signalCode, "SIGTERM");
});
