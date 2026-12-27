// The tools that show a model what a change does: the files it touches, and one file's diff.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { changeTools, diffOf } from "../src/ai/tools/change.ts";
import type { RepoSides } from "../src/ai/tools/repo.ts";
import { RevisionMissingError } from "../src/git.ts";
import { change, changeOf, file, numbered } from "./helpers/aiChange.ts";

const MAX_CHARS = 60_000;

const use = async (
  repo: RepoSides,
  name: "changed_files" | "read_diff",
  input: unknown,
  signal = AbortSignal.timeout(20_000),
) => {
  const tool = changeTools(repo).find((candidate) => candidate.name === name);
  assert.ok(tool);
  const answer = await tool.call(input, signal);
  assert.ok(answer.text.length <= MAX_CHARS + 200, String(answer.text.length));
  return answer;
};

const textOf = async (...asked: Parameters<typeof use>): Promise<string> => {
  const { text, refused } = await use(...asked);
  assert.equal(refused, false, text);
  return text;
};

/** A change to a file whose diff is `lines` long, a removed and an added line for each of its own. */
const rewritten = (t: TestContext, line: (word: string, index: number) => string, count: number) =>
  changeOf(
    t,
    { "all.ts": file(numbered(count).map((_, index) => line("old", index))) },
    { "all.ts": file(numbered(count).map((_, index) => line("new", index))) },
  );

void test("changed_files lists every file with its kind and size", async (t) => {
  const repo = change(t);
  assert.equal(
    await textOf(repo, "changed_files", {}),
    ["D +0 -2 gone.ts", "R +1 -0 old.ts → new.ts", "M +2 -2 src/long.ts"].join("\n"),
  );
  assert.equal(await textOf(repo, "changed_files", { under: "src/" }), "M +2 -2 src/long.ts");
  assert.equal(await textOf(repo, "changed_files", { under: "old.ts" }), "R +1 -0 old.ts → new.ts");
  assert.match(await textOf(repo, "changed_files", { under: "sr" }), /changes nothing under sr/);
  const binary = changeOf(t, { "logo.bin": "\0a" }, { "logo.bin": "\0b", "new.ts": "one\n" });
  assert.equal(await textOf(binary, "changed_files", {}), "M binary logo.bin\nA +1 -0 new.ts");
  const nothing = { ...repo, after: repo.before };
  assert.match(await textOf(nothing, "changed_files", {}), /changes nothing/);
});

void test("a list of very many files says how to narrow it", async (t) => {
  const names = (count: number, under: string): Record<string, string> =>
    Object.fromEntries(numbered(count, "f").map((name) => [`${under}/${name}.ts`, "x\n"]));
  const many = changeOf(t, { "a.ts": "a\n" }, { ...names(1005, "many"), ...names(3, "few") });
  const all = (await textOf(many, "changed_files", {})).split("\n");
  assert.equal(all.length, 1001);
  assert.equal(all.at(-1), "[8 more files. Use under to list one directory.]");
  assert.equal((await textOf(many, "changed_files", { under: "few" })).split("\n").length, 3);

  const long = `${"d".repeat(200)}/`.repeat(5);
  const wide = changeOf(t, { "a.ts": "a\n" }, names(100, long));
  const cut = (await textOf(wide, "changed_files", {})).split("\n");
  assert.equal(
    cut.at(-1),
    `[${String(101 - cut.length)} more files. Use under to list one directory.]`,
  );
});

void test("read_diff shows one file's changes with line numbers", async (t) => {
  const repo = change(t);
  const diff = await textOf(repo, "read_diff", { path: "src/long.ts" });
  assert.match(diff, /^@@ -47,7 \+47,7 @@/);
  assert.match(diff, /\n 49\tline 49\n-50\tline 50\n\+50\tfifty\n 51\tline 51\n/);
  assert.match(diff, /\n-500\tline 500\n\+500\tfive hundred\n/);
  // A renamed one is found by either name.
  for (const path of ["new.ts", "old.ts"]) {
    const renamed = await textOf(repo, "read_diff", { path });
    assert.match(renamed, /^\[The change renames old\.ts to new\.ts\.\]\n@@ /);
    assert.match(renamed, /\n\+1\tfirst\n 2\tmoved 1\n/);
    assert.doesNotMatch(renamed, /\+\d+\tmoved/);
  }
  assert.match(await textOf(repo, "read_diff", { path: "gone.ts" }), /-1\tconst gone = 1;/);
  assert.match(await textOf(repo, "read_diff", { path: "same.ts" }), /does not touch same\.ts/);
});

void test("read_diff of a file with no lines to show says why", async (t) => {
  const repo = changeOf(
    t,
    { "logo.bin": "\0a", "old.ts": file(numbered(9)) },
    { "logo.bin": "\0b", "old.ts": null, "new.ts": file(numbered(9)), "empty.ts": "" },
  );
  assert.match(await textOf(repo, "read_diff", { path: "logo.bin" }), /binary/);
  assert.match(
    await textOf(repo, "read_diff", { path: "new.ts" }),
    /renames old\.ts to new\.ts\.\]\n\[It changes no line/,
  );
  assert.match(await textOf(repo, "read_diff", { path: "empty.ts" }), /changes no line/);
});

void test("a file that took another's old name is the one that name means", async (t) => {
  const repo = changeOf(
    t,
    { "a.ts": file(numbered(30, "moved")) },
    { "b.ts": file(numbered(30, "moved")), "a.ts": file(["quite another file"]) },
  );
  const files = await textOf(repo, "changed_files", {});
  assert.match(files, /a\.ts/);
  assert.match(await textOf(repo, "read_diff", { path: "a.ts" }), /\+1\tquite another file/);
});

void test("a long diff is cut, and from goes on", async (t) => {
  const repo = rewritten(t, (word, index) => `${word} ${String(index)} ${"x".repeat(60)}`, 2000);
  let from = 1;
  let shown = "";
  for (let part = 0; part < 10; part += 1) {
    const text = await textOf(repo, "read_diff", { path: "all.ts", from });
    const next = /\n\[More follows\. Read on with from: (\d+)\.\]$/.exec(text);
    shown += `${next ? text.slice(0, next.index) : text}\n`;
    if (next === null) break;
    assert.ok(Number(next[1]) > from);
    from = Number(next[1]);
  }
  for (const line of ["-1\told 0 ", "-2000\told 1999 ", "+1\tnew 0 ", "+2000\tnew 1999 "]) {
    assert.equal(shown.split(line).length, 2, line);
  }
  assert.equal(shown.trimEnd().split("\n").length, 4001);
  assert.match(await textOf(repo, "read_diff", { path: "all.ts", from: 9999 }), /ends before/);

  const wide = rewritten(t, (word) => word.repeat(2000), 3);
  assert.match(
    await textOf(wide, "read_diff", { path: "all.ts" }),
    /old\[line cut\]\n|\[line cut\]/,
  );
});

void test("a diff too long to read is not read at all", async (t) => {
  const repo = rewritten(t, (word, index) => `${word}${String(index)}${"x".repeat(1000)}`, 3000);
  const { text, refused } = await use(repo, "read_diff", { path: "all.ts" });
  assert.equal(refused, true);
  assert.match(text, /too long[^]*read_file[^]*both sides/);
});

void test("a revision the clone lost ends the turn, and a stopped one stops the tools", async (t) => {
  const repo = change(t);
  const gone = { ...repo, before: "1".repeat(40) };
  const calls = [
    ["changed_files", {}],
    ["read_diff", { path: "same.ts" }],
  ] as const;
  for (const [name, input] of calls) {
    await assert.rejects(use(gone, name, input), RevisionMissingError);
    await assert.rejects(
      use(repo, name, input, AbortSignal.abort(new Error("stopped"))),
      /stopped/,
    );
    const stopping = new AbortController();
    const asked = use(repo, name, input, stopping.signal);
    stopping.abort(new Error("stopped"));
    await assert.rejects(asked, /stopped/);
  }
  // The diff itself is read after the list of files.
  const long = { path: "src/long.ts", oldPath: "src/long.ts" };
  await assert.rejects(diffOf(repo, long, AbortSignal.abort(new Error("stopped"))), /stopped/);
});
