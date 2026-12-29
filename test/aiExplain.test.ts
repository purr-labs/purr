// Explain: what the model is asked about some lines of a change, and the code its answer names.
import assert from "node:assert/strict";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { explain } from "../src/ai/features/explain.ts";
import { placesIn } from "../src/ai/places.ts";
import { RevisionMissingError } from "../src/git.ts";
import { BadRequest } from "../src/scope.ts";
import { builderGit } from "./helpers/fixtureGit.ts";
import { tmpDir } from "./helpers/tmp.ts";

const numbered = (count: number, word = "line"): string[] =>
  Array.from({ length: count }, (_, index) => `${word} ${String(index + 1)}`);

const file = (lines: readonly string[]): string => `${lines.join("\n")}\n`;

/**
 * A change that edits `src/long.ts` at lines 50 and 500, renames `old.ts` to `new.ts` with an
 * edit, removes `gone.ts`, and leaves `same.ts` and the binary `logo.bin` alone.
 */
const change = (t: TestContext) => {
  const dir = tmpDir(t, "purr-ai-explain-");
  builderGit("init", "-q", "-b", "main", dir);
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };
  const commit = (): string => {
    builderGit("-C", dir, "add", "-A");
    builderGit("-C", dir, "commit", "-qm", "change");
    return builderGit("-C", dir, "rev-parse", "HEAD");
  };
  const long = numbered(1000);
  write("src/long.ts", file(long));
  write("old.ts", file(numbered(20, "moved")));
  write("gone.ts", file(["const gone = 1;", "const also = 2;"]));
  write("same.ts", file(["const same = 1;"]));
  write("logo.bin", "\0\0\0");
  const before = commit();
  write("src/long.ts", file(long.with(49, "fifty").with(499, "five hundred")));
  renameSync(join(dir, "old.ts"), join(dir, "new.ts"));
  write("new.ts", file(["first", ...numbered(20, "moved")]));
  rmSync(join(dir, "gone.ts"));
  return { dir, before, after: commit() };
};

const asked = async (repo: ReturnType<typeof change>, subject: unknown): Promise<string> =>
  (await explain.read(subject).begin({ repo, title: "Spell numbers" })).prompt;

const refusedWith = (message: RegExp) => (error: unknown) =>
  error instanceof BadRequest && message.test(error.message);

void test("the question has the lines, and what the change does around them", async (t) => {
  const repo = change(t);
  const prompt = await asked(repo, { path: "src/long.ts", side: "RIGHT", from: 49, to: 51 });
  assert.match(prompt, /titled: Spell numbers\n/);
  assert.match(prompt, /Explain lines 49-51 of src\/long\.ts, as they are after the change\./);
  assert.match(prompt, /<code>\n49\tline 49\n50\tfifty\n51\tline 51\n/);
  assert.match(prompt, / 49\tline 49\n-50\tline 50\n\+50\tfifty\n 51\tline 51\n/);
  assert.doesNotMatch(prompt, /five hundred/);
});

void test("a removed line is read where it was, a renamed file under its old name", async (t) => {
  const repo = change(t);
  const gone = await asked(repo, { path: "gone.ts", side: "LEFT", from: 2, to: 2 });
  assert.match(gone, /Explain line 2 of gone\.ts, as they are before the change\./);
  assert.match(gone, /<code>\n2\tconst also = 2;\n<\/code>/);
  assert.match(gone, /-1\tconst gone = 1;\n-2\tconst also = 2;/);

  const old = await asked(repo, { path: "new.ts", side: "LEFT", from: 1, to: 1 });
  assert.match(old, /line 1 of old\.ts, .* before the change\. The change renamed it from old\.ts/);
  assert.match(old, /\+1\tfirst\n 2\tmoved 1\n/);
  const renamed = await asked(repo, { path: "new.ts", side: "RIGHT", from: 1, to: 1 });
  assert.match(renamed, /line 1 of new\.ts, .* after the change\. The change renamed it from old/);
  // The rename is followed: what did not change is not shown as added.
  assert.doesNotMatch(renamed, /\+\d+\tmoved/);
});

void test("lines the change leaves alone are said to be", async (t) => {
  const repo = change(t);
  for (const subject of [
    { path: "same.ts", side: "RIGHT", from: 1, to: 1 },
    { path: "src/long.ts", side: "RIGHT", from: 200, to: 210 },
  ]) {
    const prompt = await asked(repo, subject);
    assert.match(prompt, /leaves these lines as they are/);
    assert.doesNotMatch(prompt, /<diff>/);
  }
});

void test("a long selection is quoted in part, and all of it asked about", async (t) => {
  const repo = change(t);
  const prompt = await asked(repo, { path: "src/long.ts", side: "RIGHT", from: 1, to: 1000 });
  assert.match(prompt, /Explain lines 1-1000 of/);
  assert.match(prompt, /\n400\tline 400\n\[More lines follow\. Read on from line 401\.\]/);
  assert.doesNotMatch(prompt, /\n401\t/);
});

void test("lines that are not there are refused before anything is paid for", async (t) => {
  const repo = change(t);
  const cases: [unknown, RegExp][] = [
    [{ path: "none.ts", side: "RIGHT", from: 1, to: 1 }, /No file none\.ts on the after side/],
    [{ path: "gone.ts", side: "RIGHT", from: 1, to: 1 }, /No file gone\.ts on the after side/],
    [{ path: "same.ts", side: "RIGHT", from: 9, to: 9 }, /no line 9/],
    [{ path: "logo.bin", side: "RIGHT", from: 1, to: 1 }, /binary/],
    [{ path: "../same.ts", side: "RIGHT", from: 1, to: 1 }, /No file/],
  ];
  for (const [subject, message] of cases) {
    await assert.rejects(asked(repo, subject), refusedWith(message));
  }
  for (const wrong of [{}, { path: "same.ts", side: "after", from: 1, to: 1 }]) {
    assert.throws(() => explain.read(wrong), BadRequest);
  }
});

void test("a revision the clone lost is not an answerable question", async (t) => {
  const repo = change(t);
  const subject = { path: "same.ts", side: "RIGHT", from: 1, to: 1 };
  await assert.rejects(asked({ ...repo, before: "1".repeat(40) }, subject));
  await assert.rejects(
    placesIn("`same.ts:1`", { ...repo, after: "1".repeat(40) }, AbortSignal.timeout(5000)),
    RevisionMissingError,
  );
});

void test("a diff that cannot be read is not taken for lines the change left alone", async (t) => {
  const repo = change(t);
  const old = builderGit("-C", repo.dir, "rev-parse", `${repo.before}:src/long.ts`);
  rmSync(join(repo.dir, ".git", "objects", old.slice(0, 2), old.slice(2)));
  await assert.rejects(asked(repo, { path: "src/long.ts", side: "RIGHT", from: 50, to: 50 }));
});

void test("the code an answer names is found, after the change or else before it", async (t) => {
  const repo = change(t);
  const found = await placesIn(
    [
      "See `src/long.ts:50-52`, `src/long.ts:50-52` again and `gone.ts:2`.",
      "Not `src/long.ts:2000`, `src:1`, `none.ts:1`, `./same.ts:1`, `same.ts`, same.ts:1,",
      "`const x: 1`, `same.ts:0`, `http://localhost:80` nor `new.ts:3-2`.",
    ].join("\n"),
    repo,
    AbortSignal.timeout(5000),
  );
  assert.deepEqual(found, [
    { text: "src/long.ts:50-52", path: "src/long.ts", line: 50, side: "RIGHT", rev: repo.after },
    { text: "gone.ts:2", path: "gone.ts", line: 2, side: "LEFT", rev: repo.before },
  ]);
});

void test("looking for the code an answer names has an end, and keeps what it found by then", async (t) => {
  const repo = change(t);
  const long = `\`${"a/".repeat(490)}b.ts:1\` `;
  const names = Array.from({ length: 12 }, (_, index) =>
    long.replace(":1", `:${String(index + 1)}`),
  );
  const signal = AbortSignal.timeout(5000);
  assert.equal((await placesIn(`\`same.ts:1\` ${names.join("")}`, repo, signal)).length, 1);
  assert.deepEqual(await placesIn(`${names.join("")}\`same.ts:1\``, repo, signal), []);
  assert.deepEqual(await placesIn("`same.ts:1`", repo, AbortSignal.abort()), []);
});
