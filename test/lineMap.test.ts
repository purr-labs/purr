// `git.lineMap` / `parseHunkRanges` (the server side of thread placement)
// against a scratch repo, plus the GET .../linemap route's validation.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

import { lineMap, parseHunkRanges } from "../src/git.ts";

void test("parseHunkRanges: reads -U0 hunk headers, defaulting omitted counts to 1", () => {
  const text = [
    "diff --git a/x b/x",
    "index 1..2 100644",
    "--- a/x",
    "+++ b/x",
    "@@ -5,2 +4,0 @@ context",
    "-gone",
    "-gone too",
    "@@ -10,0 +11,2 @@",
    "+new",
    "+newer",
    "@@ -20 +22,2 @@",
    "-old",
    "+a",
    "+b",
  ].join("\n");
  assert.deepEqual(parseHunkRanges(text), [
    { fromStart: 5, fromCount: 2, toStart: 4, toCount: 0 },
    { fromStart: 10, fromCount: 0, toStart: 11, toCount: 2 },
    { fromStart: 20, fromCount: 1, toStart: 22, toCount: 2 },
  ]);
  assert.deepEqual(parseHunkRanges(""), []);
});

const git = (dir: string, ...args: string[]): string =>
  execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();

void test("lineMap: same blob, absent blob, and the -U0 regions between two revisions of a file", async (t) => {
  const dir = tmpDir(t, "purr-linemap-");
  execFileSync("git", ["init", "-q", dir]);
  git(dir, "config", "user.email", "s@s");
  git(dir, "config", "user.name", "smoke");
  mkdirSync(join(dir, "src"));
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(dir, "src/app.ts"), `${lines.join("\n")}\n`);
  writeFileSync(join(dir, "untouched.txt"), "same\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "one");
  const one = git(dir, "rev-parse", "HEAD");
  // Delete lines 3-4, insert after 8, rewrite 12.
  const edited = [...lines];
  edited.splice(11, 1, "twelve rewritten");
  edited.splice(8, 0, "inserted a", "inserted b");
  edited.splice(2, 2);
  writeFileSync(join(dir, "src/app.ts"), `${edited.join("\n")}\n`);
  git(dir, "commit", "-aqm", "two");
  const two = git(dir, "rev-parse", "HEAD");
  // A rename in a third commit: the map is between BLOBS, so paths may differ.
  git(dir, "mv", "src/app.ts", "src/renamed.ts");
  git(dir, "commit", "-qm", "three");
  const three = git(dir, "rev-parse", "HEAD");

  assert.deepEqual(await lineMap(one, "untouched.txt", two, "untouched.txt", dir), {
    status: "same",
    hunks: [],
  });
  assert.deepEqual(await lineMap(one, "src/app.ts", two, "nope.ts", dir), {
    status: "absent",
    hunks: [],
  });
  assert.deepEqual(await lineMap(one, "src/app.ts", two, "src/app.ts", dir), {
    status: "mapped",
    hunks: [
      { fromStart: 3, fromCount: 2, toStart: 2, toCount: 0 },
      { fromStart: 8, fromCount: 0, toStart: 7, toCount: 2 },
      { fromStart: 12, fromCount: 1, toStart: 12, toCount: 1 },
    ],
  });
  // Rename-proof: the renamed blob at `three` is `two`'s blob.
  assert.deepEqual(await lineMap(two, "src/app.ts", three, "src/renamed.ts", dir), {
    status: "same",
    hunks: [],
  });
  assert.equal((await lineMap(one, "src/app.ts", three, "src/renamed.ts", dir)).status, "mapped");
});
