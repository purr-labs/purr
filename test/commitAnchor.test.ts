// `commitAnchor`: a line's position in the PR's base...commit diff (what
// GitHub's commit-anchored review comment takes), and the check that GitHub's
// returned `diffHunk` really ends on that line.

import { test } from "node:test";
import assert from "node:assert/strict";

import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import type { DiffLine, Side } from "@purr/api-types";

import { diffPosition as positionIn, hunkEndsAt as endsAt } from "../src/commitAnchor.ts";
import { parseDiff } from "../src/git.ts";
import { commitDiffPosition, type Session } from "../src/review.ts";
import { tmpDir } from "./helpers/tmp.ts";

const PREFIX = { add: "+", del: "-", context: " ", meta: "\\ " } as const;

/** `diffPosition` over raw diff text, its row written back as the diff line. */
const diffPosition = (text: string, path: string, side: Side, line: number) => {
  const at = positionIn(parseDiff(text), path, side, line);
  return at && { position: at.position, diffLine: `${PREFIX[at.row.type]}${at.row.text}` };
};

/** `hunkEndsAt` with the intended row given as its diff line (`+}`, `-gone`). */
const hunkEndsAt = (diffHunk: string, side: Side, line: number, diffLine: string): boolean => {
  const type = diffLine[0] === "+" ? "add" : diffLine[0] === "-" ? "del" : "context";
  const row: DiffLine = { type, oldNumber: null, newNumber: null, text: diffLine.slice(1) };
  return endsAt(diffHunk, side, line, row);
};

const diff = [
  "diff --git a/other.txt b/other.txt",
  "index 1..2 100644",
  "--- a/other.txt",
  "+++ b/other.txt",
  "@@ -1 +1 @@",
  "-x",
  "+y",
  "diff --git a/f.txt b/f.txt",
  "index 3..4 100644",
  "--- a/f.txt",
  "+++ b/f.txt",
  "@@ -3,6 +3,7 @@ line 2",
  " line 3",
  " line 4",
  " line 5",
  "+added-in-c1",
  " line 6",
  " line 7",
  " line 8",
  "@@ -20,3 +21,2 @@ line 19",
  " line 20",
  "-line 21",
  " line 22",
  "\\ No newline at end of file",
].join("\n");

void test("diffPosition: counts from the line under the file's first @@ header (verified live: +added-in-c1 is 4)", () => {
  assert.deepEqual(diffPosition(diff, "f.txt", "RIGHT", 6), {
    position: 4,
    diffLine: "+added-in-c1",
  });
  assert.deepEqual(diffPosition(diff, "f.txt", "RIGHT", 3), { position: 1, diffLine: " line 3" });
});

void test("diffPosition: a later hunk's @@ header takes a position of its own", () => {
  // Hunk 1 holds 7 lines (positions 1-7); its successor's header is 8.
  assert.deepEqual(diffPosition(diff, "f.txt", "RIGHT", 21), { position: 9, diffLine: " line 20" });
  assert.deepEqual(diffPosition(diff, "f.txt", "LEFT", 21), { position: 10, diffLine: "-line 21" });
  assert.deepEqual(diffPosition(diff, "f.txt", "RIGHT", 22), {
    position: 11,
    diffLine: " line 22",
  });
});

void test("diffPosition: a LEFT line is numbered on the old side, a RIGHT line on the new", () => {
  // Old line 6 is " line 6" (new 7): LEFT 6 and RIGHT 7 are the same row.
  assert.equal(diffPosition(diff, "f.txt", "LEFT", 6)?.position, 5);
  assert.equal(diffPosition(diff, "f.txt", "RIGHT", 7)?.position, 5);
  // An added line has no old number; a deleted one no new number.
  assert.equal(diffPosition(diff, "f.txt", "LEFT", 7)?.diffLine, " line 7");
});

void test("diffPosition: null outside every hunk, for another file, or a file the diff lacks", () => {
  assert.equal(diffPosition(diff, "f.txt", "RIGHT", 1), null);
  assert.equal(diffPosition(diff, "f.txt", "RIGHT", 15), null);
  assert.equal(diffPosition(diff, "missing.txt", "RIGHT", 3), null);
  assert.deepEqual(diffPosition(diff, "other.txt", "RIGHT", 1), { position: 2, diffLine: "+y" });
});

void test("diffPosition: a renamed file is found by its new path", () => {
  const renamed = [
    "diff --git a/old.txt b/new.txt",
    "similarity index 90%",
    "rename from old.txt",
    "rename to new.txt",
    "index 1..2 100644",
    "--- a/old.txt",
    "+++ b/new.txt",
    "@@ -1,2 +1,2 @@",
    " a",
    "-b",
    "+c",
  ].join("\n");
  assert.deepEqual(diffPosition(renamed, "new.txt", "RIGHT", 2), { position: 3, diffLine: "+c" });
  assert.equal(diffPosition(renamed, "old.txt", "RIGHT", 2), null);
});

void test("diffPosition: a `\\ No newline` marker inside a file takes a position of its own", () => {
  const text = [
    "diff --git a/n.txt b/n.txt",
    "--- a/n.txt",
    "+++ b/n.txt",
    "@@ -1,2 +1,3 @@",
    " a",
    "-b",
    "\\ No newline at end of file",
    "+b",
    "+c",
  ].join("\n");
  // " a"=1, "-b"=2, marker=3, "+b"=4, "+c"=5.
  assert.deepEqual(diffPosition(text, "n.txt", "RIGHT", 2), { position: 4, diffLine: "+b" });
  assert.deepEqual(diffPosition(text, "n.txt", "RIGHT", 3), { position: 5, diffLine: "+c" });
});

void test("diffPosition: git-quoted and tab-terminated headers name the same file", () => {
  const quoted = [
    'diff --git "a/caf\\303\\251.ts" "b/caf\\303\\251.ts"',
    '--- "a/caf\\303\\251.ts"',
    '+++ "b/caf\\303\\251.ts"',
    "@@ -1 +1 @@",
    "-x",
    "+y",
  ].join("\n");
  assert.deepEqual(diffPosition(quoted, "café.ts", "RIGHT", 1), { position: 2, diffLine: "+y" });
  const spaced = [
    "diff --git a/my file.ts b/my file.ts",
    "--- a/my file.ts\t",
    "+++ b/my file.ts\t",
    "@@ -1 +1 @@",
    "-x",
    "+y",
  ].join("\n");
  assert.deepEqual(diffPosition(spaced, "my file.ts", "RIGHT", 1), { position: 2, diffLine: "+y" });
  const escaped = [
    'diff --git "a/q\\"t\\\\x" "b/q\\"t\\\\x"',
    '--- "a/q\\"t\\\\x"',
    '+++ "b/q\\"t\\\\x"',
    "@@ -1 +1 @@",
    "-x",
    "+y",
  ].join("\n");
  assert.equal(diffPosition(escaped, 'q"t\\x', "RIGHT", 1)?.position, 2);
});

void test("hunkEndsAt: the hunk's own numbering must end on the intended line, not just the same text", () => {
  // Two adjacent `+}` lines (new 6 and 7): the text alone cannot tell them apart.
  const endsAt7 = "@@ -3,4 +3,6 @@ ctx\n a\n b\n c\n+}\n+}";
  const endsAt6 = "@@ -3,4 +3,6 @@ ctx\n a\n b\n c\n+}";
  assert.equal(hunkEndsAt(endsAt7, "RIGHT", 7, "+}"), true);
  assert.equal(hunkEndsAt(endsAt7, "RIGHT", 6, "+}"), false);
  assert.equal(hunkEndsAt(endsAt6, "RIGHT", 6, "+}"), true);
  // Right line, wrong text.
  assert.equal(hunkEndsAt(endsAt6, "RIGHT", 6, "+{"), false);
  // LEFT lines count on the old side; a `+` line is never a LEFT end.
  assert.equal(hunkEndsAt("@@ -3,2 +3,1 @@\n a\n-gone", "LEFT", 4, "-gone"), true);
  assert.equal(hunkEndsAt("@@ -3,2 +3,1 @@\n a\n-gone", "LEFT", 3, "-gone"), false);
  assert.equal(hunkEndsAt("", "RIGHT", 1, "+x"), false);
});

void test("commitDiffPosition numbers against the PR's CURRENT merge base, even for a commit before a base merge", async (t) => {
  // main moves on (m1 inserts "top") and the branch merges it AFTER c1, so
  // head's merge base is m1. GitHub still numbers a comment at c1 in
  // m1...c1, not in c1's own base0...c1 (verified live on a throwaway PR:
  // the own-merge-base position landed on a different line).
  const dir = tmpDir(t, "purr-commit-anchor-mb-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "f.txt"), "a\nb\nc\nd\ne\n");
  git("add", ".");
  git("commit", "-qm", "base0");
  git("checkout", "-qb", "feature");
  writeFileSync(join(dir, "f.txt"), "a\nb\nc\nd\ne\nX\n");
  git("commit", "-aqm", "c1");
  const c1 = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
  writeFileSync(join(dir, "f.txt"), "top\na\nb\nc\nd\ne\n");
  git("commit", "-aqm", "m1");
  const m1 = git("rev-parse", "HEAD");
  git("checkout", "-q", "feature");
  git("merge", "-q", "--no-edit", "main");
  // oxlint-disable-next-line no-unsafe-type-assertion -- the two Session fields commitDiffPosition reads
  const session = { base: m1, dir } as unknown as Session;
  // m1...c1: "@@ -1,6 +1,6 @@" → "-top"=1, " a".." e"=2-6, "+X"=7.
  const at = await commitDiffPosition(session, c1, "f.txt", "RIGHT", 6);
  assert.equal(at?.position, 7);
  assert.equal(at?.row.text, "X");
});

void test("commitDiffPosition numbers with git's default Myers, not the histogram purr shows", async (t) => {
  // GitHub's positions were verified against git's default diff. Here the
  // two algorithms disagree: Myers deletes "b" and "}" and adds "{" and "b"
  // (RIGHT 3 is "+b", position 5); histogram adds "}" and "{" and keeps "b"
  // (RIGHT 3 is context, position 3).
  const dir = tmpDir(t, "purr-commit-anchor-alg-");
  const git = (...args: string[]): string =>
    execFileSync("git", ["-C", dir, ...args], { encoding: "utf8" }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  writeFileSync(join(dir, "f.txt"), "b\n}\n}\n");
  git("add", ".");
  git("commit", "-qm", "base");
  const base = git("rev-parse", "HEAD");
  writeFileSync(join(dir, "f.txt"), "}\n{\nb\n");
  git("commit", "-aqm", "c1");
  const c1 = git("rev-parse", "HEAD");
  // oxlint-disable-next-line no-unsafe-type-assertion -- the two Session fields commitDiffPosition reads
  const session = { base, dir } as unknown as Session;
  const at = await commitDiffPosition(session, c1, "f.txt", "RIGHT", 3);
  assert.equal(at?.position, 5);
  assert.equal(at?.row.type, "add");
});
