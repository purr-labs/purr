// test/gitReplay.test.ts
// The four git primitives the since-review replay stands on (design
// 2026-09-24 §4): object presence, ancestry, an in-memory merge that reports
// clean / conflict / error distinctly, and a by-oid fetch.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { tmpDir } from "./helpers/tmp.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import {
  fetchOid,
  hasObject,
  isAncestor,
  mergeBasesAll,
  mergeTreeWriteTree,
  resetMergeTreeCapabilityForTests,
  treeWithEntriesOf,
} from "../src/git.ts";

const sh = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" }).trim();
const commitAll = (cwd: string, message: string): string => {
  sh(cwd, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);
  return sh(cwd, "git rev-parse HEAD");
};

const repo = (t: Parameters<typeof tmpDir>[0]) => {
  const root = tmpDir(t, "purr-git-replay-");
  sh(root, "git init -q -b main");
  writeFileSync(join(root, "a.txt"), "1\n2\n3\n");
  writeFileSync(join(root, "b.txt"), "x\n");
  const base = commitAll(root, "base");
  return { root, base };
};

void test("hasObject and isAncestor answer from the local object store", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "a.txt"), "1\n2\n3\n4\n");
  const next = commitAll(root, "next");
  assert.equal(await hasObject(next, root), true);
  assert.equal(await hasObject("0".repeat(40), root), false);
  assert.equal(await isAncestor(base, next, root), true);
  assert.equal(await isAncestor(next, base, root), false);
});

void test("mergeTreeWriteTree returns the merged tree for a clean merge", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "a.txt"), "1\n2\n3\nours\n");
  const ours = commitAll(root, "ours");
  sh(root, `git checkout -q -b side ${base}`);
  writeFileSync(join(root, "b.txt"), "theirs\n");
  const theirs = commitAll(root, "theirs");
  const result = await mergeTreeWriteTree(ours, theirs, root);
  assert.equal(result.kind, "clean");
  assert.ok(result.kind === "clean" && /^[0-9a-f]{40}$/.test(result.tree));
  if (result.kind === "clean") {
    assert.equal(sh(root, `git show ${result.tree}:a.txt`), "1\n2\n3\nours");
    assert.equal(sh(root, `git show ${result.tree}:b.txt`), "theirs");
  }
});

void test("mergeTreeWriteTree reports a conflict as conflict, not error", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "b.txt"), "ours\n");
  const ours = commitAll(root, "ours");
  sh(root, `git checkout -q -b side ${base}`);
  writeFileSync(join(root, "b.txt"), "theirs\n");
  const theirs = commitAll(root, "theirs");
  const result = await mergeTreeWriteTree(ours, theirs, root);
  assert.equal(result.kind, "conflict");
  assert.ok(result.kind === "conflict" && /^[0-9a-f]{40}$/.test(result.tree ?? ""));
  assert.deepEqual(result.kind === "conflict" ? result.conflicted : null, ["b.txt"]);
});

void test("mergeTreeWriteTree reports an unknown revision as error", async (t) => {
  const { root, base } = repo(t);
  const result = await mergeTreeWriteTree(base, "f".repeat(40), root);
  assert.equal(result.kind, "error");
});

void test("fetchOid fetches a commit by oid from origin, and is false when origin lacks it", async (t) => {
  const { root } = repo(t);
  writeFileSync(join(root, "a.txt"), "only on origin\n");
  const onlyOrigin = commitAll(root, "only on origin");
  const clones = tmpDir(t, "purr-git-replay-clone-");
  mkdirSync(join(clones, "c"));
  sh(clones, `git init -q c && git -C c remote add origin ${root}`);
  const clone = join(clones, "c");
  const account = fakeAccount({ host: "github.com" });
  assert.equal(await hasObject(onlyOrigin, clone), false);
  sh(root, "git config uploadpack.allowAnySHA1InWant true");
  assert.equal(await fetchOid(onlyOrigin, clone, { account }), true);
  assert.equal(await hasObject(onlyOrigin, clone), true);
  assert.equal(await fetchOid("e".repeat(40), clone, { account }), false);
});

void test("fetchOid leaves FETCH_HEAD naming the PR head it already named", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "a.txt"), "only on origin\n");
  const onlyOrigin = commitAll(root, "only on origin");
  sh(root, "git config uploadpack.allowAnySHA1InWant true");
  const clones = tmpDir(t, "purr-git-replay-clone-");
  sh(clones, `git init -q c && git -C c remote add origin ${root}`);
  const clone = join(clones, "c");
  const account = fakeAccount({ host: "github.com" });
  // purr's clones keep no refs: FETCH_HEAD is how they name the PR head.
  sh(clone, `git fetch -q origin ${base}`);
  assert.equal(await fetchOid(onlyOrigin, clone, { account }), true);
  assert.equal(sh(clone, "git rev-parse FETCH_HEAD"), base);
});

void test("favorOurs resolves a content conflict to the FIRST tree's side", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "b.txt"), "ours\n");
  const ours = commitAll(root, "ours");
  sh(root, `git checkout -q -b side ${base}`);
  writeFileSync(join(root, "b.txt"), "theirs\n");
  writeFileSync(join(root, "c.txt"), "clean on theirs\n");
  const theirs = commitAll(root, "theirs");
  const result = await mergeTreeWriteTree(ours, theirs, root, { favorOurs: true });
  assert.equal(result.kind, "clean");
  if (result.kind === "clean") {
    assert.equal(sh(root, `git show ${result.tree}:b.txt`), "ours");
    assert.equal(sh(root, `git show ${result.tree}:c.txt`), "clean on theirs");
  }
});

void test("favorOurs still reports a structural (modify/delete) conflict as conflict", async (t) => {
  const { root, base } = repo(t);
  sh(root, "git rm -q b.txt");
  const ours = commitAll(root, "delete b");
  sh(root, `git checkout -q -b side ${base}`);
  writeFileSync(join(root, "b.txt"), "modified\n");
  const theirs = commitAll(root, "modify b");
  const result = await mergeTreeWriteTree(ours, theirs, root, { favorOurs: true });
  assert.equal(result.kind, "conflict");
  assert.deepEqual(result.kind === "conflict" ? result.conflicted : null, ["b.txt"]);
});

void test("mergeBasesAll lists every best common ancestor", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "x.txt"), "x\n");
  const x = commitAll(root, "x");
  assert.deepEqual(await mergeBasesAll(x, base, root), [base]);
  // criss-cross: two merges of each other's tips give two best ancestors
  sh(root, `git checkout -q -b y ${base}`);
  writeFileSync(join(root, "y.txt"), "y\n");
  const y = commitAll(root, "y");
  sh(
    root,
    `git checkout -q -b m1 ${x} && git -c user.email=t@t -c user.name=t merge -q --no-edit ${y}`,
  );
  const m1 = sh(root, "git rev-parse HEAD");
  sh(
    root,
    `git checkout -q -b m2 ${y} && git -c user.email=t@t -c user.name=t merge -q --no-edit ${x}`,
  );
  const m2 = sh(root, "git rev-parse HEAD");
  assert.deepEqual((await mergeBasesAll(m1, m2, root)).toSorted(), [x, y].toSorted());
});

void test("an unknown -X option reports unsupported, and later calls skip -X", async (t) => {
  resetMergeTreeCapabilityForTests();
  t.after(resetMergeTreeCapabilityForTests);
  const bin = tmpDir(t, "purr-fake-git-");
  // A git that rejects `-X` on merge-tree the way pre-2.43 git does, and passes everything else through.
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor a in "$@"; do if [ "$a" = "-X" ]; then echo "error: unknown switch \\\`X'" >&2; exit 129; fi; done\nexec ${execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim()} "$@"\n`,
  );
  chmodSync(join(bin, "git"), 0o755);
  const previous = process.env.PATH;
  process.env.PATH = `${bin}:${previous ?? ""}`;
  t.after(() => {
    process.env.PATH = previous;
  });
  const { root, base } = repo(t);
  writeFileSync(join(root, "a.txt"), "1\n2\n3\nours\n");
  const ours = commitAll(root, "ours");
  sh(root, `git checkout -q -b side ${base}`);
  writeFileSync(join(root, "b.txt"), "theirs\n");
  const theirs = commitAll(root, "theirs");
  assert.deepEqual(await mergeTreeWriteTree(ours, theirs, root, { favorOurs: true }), {
    kind: "unsupported",
  });
  const second = await mergeTreeWriteTree(ours, theirs, root, { favorOurs: true });
  assert.equal(second.kind, "clean", "the cached capability drops -X instead of failing again");
});

/**
 * `run`'s longest event-loop stall, the least of three tries: work that holds
 * the loop stalls every time, while a busy machine (the whole suite runs in
 * parallel) only delays some timer ticks.
 */
const leastStall = async <T>(run: () => Promise<T>): Promise<{ result: T; maxGap: number }> => {
  let best: { result: T; maxGap: number } | undefined;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let maxGap = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      maxGap = Math.max(maxGap, now - last);
      last = now;
    }, 1);
    const result = await run();
    clearInterval(timer);
    if (best === undefined || maxGap < best.maxGap) best = { result, maxGap };
  }
  return best!;
};

void test("treeWithEntriesOf keeps the event loop free even when it replaces a huge directory", async (t) => {
  const { root } = repo(t);
  // A directory of 100,000 files on one side, a different one on the other.
  const blob = sh(root, "printf x | git hash-object -w --stdin");
  const other = sh(root, "printf y | git hash-object -w --stdin");
  const dirOf = (oid: string): string =>
    execFileSync("git", ["-C", root, "mktree", "-z"], {
      encoding: "utf8",
      input: Array.from({ length: 100_000 }, (_, i) => `100644 blob ${oid}\tf${i}\0`).join(""),
    }).trim();
  const rootOf = (dir: string): string =>
    execFileSync("git", ["-C", root, "mktree"], {
      encoding: "utf8",
      input: `040000 tree ${dir}\td\n100644 blob ${blob}\tkeep\n`,
    }).trim();
  const from = rootOf(dirOf(blob));
  const to = rootOf(dirOf(other));
  const { result, maxGap } = await leastStall(() => treeWithEntriesOf(from, to, ["d"], root));
  assert.equal(result, to);
  assert.ok(maxGap < 50, `the event loop stalled for ${Math.round(maxGap)} ms`);
});

void test("treeWithEntriesOf works in a bare clone, as purr's cache clones are", async (t) => {
  const { root, base } = repo(t);
  writeFileSync(join(root, "b.txt"), "ours\n");
  sh(root, "git rm -q a.txt 2>/dev/null || true");
  const ours = commitAll(root, "ours");
  const bare = join(root, "bare.git");
  sh(root, `git clone -q --bare ${root} ${bare}`);
  const tree = sh(bare, `git rev-parse ${base}^{tree}`);
  // b.txt is replaced by ours's; a path ours lacks is removed.
  const oid = await treeWithEntriesOf(tree, ours, ["b.txt", "a.txt"], bare);
  assert.ok(oid, "the rewrite succeeds without a work tree");
  assert.equal(sh(bare, `git show ${oid}:b.txt`), "ours");
  assert.equal(sh(bare, `git ls-tree ${oid} -- a.txt`), "");
});

void test("treeWithEntriesOf keeps the event loop free replacing one file inside a huge directory", async (t) => {
  const { root } = repo(t);
  const blob = sh(root, "printf x | git hash-object -w --stdin");
  const other = sh(root, "printf y | git hash-object -w --stdin");
  const dirWith = (first: string): string =>
    execFileSync("git", ["-C", root, "mktree", "-z"], {
      encoding: "utf8",
      input: Array.from(
        { length: 100_000 },
        (_, i) => `100644 blob ${i === 0 ? first : blob}\tf${i}\0`,
      ).join(""),
    }).trim();
  const rootOf = (dir: string): string =>
    execFileSync("git", ["-C", root, "mktree"], {
      encoding: "utf8",
      input: `040000 tree ${dir}\td\n`,
    }).trim();
  const from = rootOf(dirWith(blob));
  const to = rootOf(dirWith(other));
  const { result, maxGap } = await leastStall(() => treeWithEntriesOf(from, to, ["d/f0"], root));
  assert.equal(result, to);
  assert.ok(maxGap < 50, `the event loop stalled for ${Math.round(maxGap)} ms`);
});

/** A tree from `path<TAB>content` lines, written through a scratch index. */
const treeOf = (root: string, files: Record<string, string>): string => {
  const index = join(root, ".git", `scratch-${Object.keys(files).join("-").replaceAll("/", "_")}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  for (const [path, content] of Object.entries(files)) {
    const oid = execFileSync("git", ["-C", root, "hash-object", "-w", "--stdin"], {
      encoding: "utf8",
      input: content,
    }).trim();
    execFileSync(
      "git",
      ["-C", root, "update-index", "--add", "--cacheinfo", `100644,${oid},${path}`],
      {
        env,
      },
    );
  }
  return execFileSync("git", ["-C", root, "write-tree"], { encoding: "utf8", env }).trim();
};

void test("treeWithEntriesOf takes a directory whole when a path inside it is listed too", async (t) => {
  const { root } = repo(t);
  const tree = treeOf(root, { d: "base's file\n" });
  const source = treeOf(root, { "d/f": "x's file\n" });
  for (const paths of [
    ["d/f", "d"],
    ["d", "d/f"],
  ]) {
    const oid = await treeWithEntriesOf(tree, source, paths, root);
    assert.equal(oid, source, paths.join(","));
  }
});

void test("treeWithEntriesOf leaves a file alone where an absent path would sit under it", async (t) => {
  const { root } = repo(t);
  const tree = treeOf(root, { "a/p": "a file\n", "a/q": "other\n" });
  const source = treeOf(root, { "a/q": "other\n" });
  // `a/p/f` is in neither: nothing to take, and the file `a/p` is unrelated.
  assert.equal(await treeWithEntriesOf(tree, source, ["a/p/f"], root), tree);
});
