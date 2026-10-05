// Standard blame (design 2026-10-03 §2.2): GitHub's answer, honouring
// `.git-blame-ignore-revs` as it is at the viewed revision, and nothing from
// the user's system or global git config.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { BlameConfigError, standardBlame } from "../src/git.ts";
import { tmpDir } from "./helpers/tmp.ts";

const sh = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

/** `f.js` written by `author`, reformatted by `reformat`, then an ignore file. */
const fixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-standard-blame-");
  sh(root, "init", "-q", "-b", "main");
  sh(root, "config", "user.email", "t@t");
  sh(root, "config", "user.name", "t");
  const commit = (files: Record<string, string>, message: string): string => {
    for (const [path, content] of Object.entries(files)) writeFileSync(join(root, path), content);
    sh(root, "add", "-A");
    sh(root, "commit", "-qm", message);
    return sh(root, "rev-parse", "HEAD");
  };
  const author = commit({ "f.js": "function f(a,b){return a+b}\n" }, "author");
  const reformat = commit({ "f.js": "function f(a, b) { return a + b }\n" }, "reformat");
  return { root, author, reformat, commit };
};

const blameAt = (root: string, rev: string, ignoreRevs = true) =>
  standardBlame(root, rev, "f.js", { from: 1, to: 1 }, { ignoreRevs });

void test("a reformat listed in the ignore file at the viewed rev is skipped", async (t) => {
  const { root, author, reformat, commit } = fixture(t);
  const head = commit({ ".git-blame-ignore-revs": `# formatting\n${reformat}\n` }, "ignore");
  const blame = await blameAt(root, head);
  assert.equal(blame.lines[0]?.oid, author);
  assert.equal(blame.ignoredRevs, 1);
  assert.equal(blame.ignoreList, sh(root, "rev-parse", `${head}:.git-blame-ignore-revs`));

  const plain = await blameAt(root, head, false);
  assert.equal(plain.lines[0]?.oid, reformat);
  assert.equal(plain.ignoredRevs, 0);
  assert.equal(plain.ignoreList, null);
});

void test("absent ids, non-commit ids and malformed lines are counted and never reach git", async (t) => {
  const { root, reformat, commit } = fixture(t);
  const blob = sh(root, "rev-parse", "HEAD:f.js");
  const head = commit(
    {
      ".git-blame-ignore-revs": [reformat, "f".repeat(40), blob, "not-an-id", ""].join("\n"),
    },
    "ignore",
  );
  const blame = await blameAt(root, head);
  assert.equal(blame.ignoredRevs, 1);
  assert.equal(blame.ignoredUnavailable, 1);
  assert.equal(blame.ignoredInvalid, 2);
});

void test("the ignore file is read at the viewed rev, not at an older or newer one", async (t) => {
  const { root, reformat, commit } = fixture(t);
  commit({ ".git-blame-ignore-revs": `${reformat}\n` }, "ignore");
  const head = commit({ ".git-blame-ignore-revs": "" }, "unignore");
  const blame = await blameAt(root, head);
  assert.equal(blame.lines[0]?.oid, reformat);
  assert.equal(blame.ignoredRevs, 0);
});

void test("a repo-local blame.ignoreRevsFile git can't read is a BlameConfigError naming it", async (t) => {
  const { root, reformat } = fixture(t);
  sh(root, "config", "blame.ignoreRevsFile", "missing.txt");
  await assert.rejects(blameAt(root, reformat), (error: unknown) => {
    assert.ok(error instanceof BlameConfigError);
    assert.match(error.message, /blame\.ignoreRevsFile/);
    assert.match(error.message, /missing\.txt/);
    return true;
  });
});

void test("the user's global config never changes the answer", async (t) => {
  const { root, reformat } = fixture(t);
  const home = tmpDir(t, "purr-standard-blame-home-");
  writeFileSync(join(home, ".gitconfig"), "[blame]\n\tignoreRevsFile = nowhere.txt\n");
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = previous;
  });
  const blame = await blameAt(root, reformat);
  assert.equal(blame.lines[0]?.oid, reformat);
});

void test("a textconv driver in .gitattributes is not run", async (t) => {
  const { root, commit } = fixture(t);
  sh(root, "config", "diff.fail.textconv", "false");
  const head = commit({ ".gitattributes": "*.js diff=fail\n" }, "attributes");
  const blame = await blameAt(root, head);
  assert.equal(blame.lines.length, 1);
});
