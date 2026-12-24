// The line-history walk against real repositories (design 2026-10-03 §2.3–§2.6).

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { LineHistoryEnding } from "@purr/api-types";

import { createCorrespondenceService } from "../src/correspondenceService.ts";
import {
  readFailure,
  readIgnoreList,
  setGitLauncherForTests,
  shallowRoots,
  standardBlame,
} from "../src/git.ts";
import {
  boundEntry,
  step,
  topEntry,
  type StepContext,
  type StepEntry,
  type WalkState,
} from "../src/lineHistory.ts";
import {
  filler,
  historyRepo,
  skipIfGitFetchesRegardless,
  partialClone,
} from "./helpers/historyFixtures.ts";
import { withEnv } from "./helpers/env.ts";
import { tmpDir } from "./helpers/tmp.ts";

const contextFor = async (
  t: TestContext,
  dir: string,
  overrides: Partial<StepContext> = {},
): Promise<StepContext> => {
  const correspond = createCorrespondenceService({ budgetMs: 5000 });
  t.after(() => correspond.terminate());
  return {
    dir,
    deep: false,
    prCommits: new Set(),
    ignored: new Set(),
    shallowRoots: await shallowRoots(dir),
    signal: new AbortController().signal,
    deadline: Date.now() + 60_000,
    correspond,
    ...overrides,
  };
};

interface Walked {
  entries: StepEntry[];
  ending: LineHistoryEnding | null;
  retry?: string;
}

/** Steps from `start` until the walk ends (or 30 steps). */
const walk = async (ctx: StepContext, start: WalkState): Promise<Walked> => {
  const entries: StepEntry[] = [];
  let state: WalkState | null = start;
  for (let i = 0; i < 30 && state; i++) {
    const result = await step(state, ctx);
    if (result.kind === "retry") return { entries, ending: null, retry: result.reason };
    if (result.kind === "error") throw new Error(result.message);
    entries.push(result.entry);
    if (result.ending) return { entries, ending: result.ending };
    state = result.next;
  }
  return { entries, ending: null };
};

const lines = (...rows: string[]): string => `${rows.join("\n")}\n`;

void test("in-place edits are followed back to where the line was first seen", async (t) => {
  const repo = historyRepo(t);
  const a = repo.commit({ "f.ts": lines("start();", "const total = price * qty;", "end();") }, "a");
  const b = repo.commit({ "f.ts": lines("start();", "const total = price * quantity;", "end();") });
  const c = repo.commit({
    "f.ts": lines("start();", "const total = price * quantity * 2;", "end();"),
  });
  const { entries, ending } = await walk(await contextFor(t, repo.root), {
    rev: c,
    path: "f.ts",
    line: 2,
  });
  assert.deepEqual(
    entries.map((e) => [e.commit.oid, e.kind, e.predecessor?.line ?? null]),
    [
      [c, "change", 2],
      [b, "change", 2],
      [a, "first-seen", null],
    ],
  );
  assert.equal(ending, "first-seen");
  assert.equal(entries[2]!.before, null, "a root commit has no parent snapshot");
  const tracked = entries[0]!.rows[entries[0]!.trackedRow]!;
  assert.deepEqual([tracked.type, tracked.text], ["add", "const total = price * quantity * 2;"]);
  assert.ok(entries[0]!.rows.some((row) => row.type === "del" && row.text.includes("quantity;")));
});

void test("a rename is crossed and the walk continues at the old path", async (t) => {
  const repo = historyRepo(t);
  const body = filler("r", 6);
  repo.commit({ "old.ts": lines(...body) }, "a");
  repo.git("mv", "old.ts", "new.ts");
  const edited = [...body];
  edited[2] = 'const rValue2 = computeSomethingElse(2, "r");';
  const c = repo.commit({ "new.ts": lines(...edited) }, "rename and edit");
  const { entries } = await walk(await contextFor(t, repo.root), {
    rev: c,
    path: "new.ts",
    line: 3,
  });
  assert.equal(entries[0]!.commit.oid, c);
  assert.equal(entries[0]!.predecessor?.path, "old.ts");
  assert.equal(entries[1]!.after.path, "old.ts");
});

void test("a JS reindent is whitespace-only, a Python dedent is not", async (t) => {
  const repo = historyRepo(t);
  repo.commit({
    "f.js": lines("if (x) {", "    run(value);", "}"),
    "f.py": lines("if x:", "    run(value)", "run(other)"),
  });
  const c = repo.commit({
    "f.js": lines("if (x) {", "  run(value);", "}"),
    "f.py": lines("if x:", "    pass", "run(value)", "run(other)"),
  });
  const ctx = await contextFor(t, repo.root);
  const js = await step({ rev: c, path: "f.js", line: 2 }, ctx);
  assert.ok(js.kind === "entry");
  assert.equal(js.entry.whitespaceOnly, true);
  const py = await step({ rev: c, path: "f.py", line: 3 }, ctx);
  assert.ok(py.kind === "entry");
  assert.equal(py.entry.whitespaceOnly, false);
});

void test("a merge whose change came through the second parent compares with that parent", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": lines("one();", "two();") }, "base");
  repo.git("switch", "-q", "-c", "side");
  const side = repo.commit({ "f.ts": lines("one();", "two(side);") }, "side");
  repo.git("switch", "-q", "main");
  repo.commit({ "g.ts": lines("other();") }, "main");
  repo.git("merge", "-q", "--no-ff", "-m", "merge", "side");
  const merge = repo.git("rev-parse", "HEAD");
  const { entries } = await walk(await contextFor(t, repo.root), {
    rev: merge,
    path: "f.ts",
    line: 2,
  });
  assert.equal(entries[0]!.commit.oid, side, "blame names the side commit");
});

void test("a shallow root ends as a snapshot", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": lines("a();", "b();") }, "a");
  repo.commit({ "f.ts": lines("a();", "b(1);") }, "b");
  const clone = join(tmpDir(t, "purr-history-shallow-"), "c");
  execFileSync("git", ["clone", "-q", "--no-local", "--depth=1", repo.root, clone]);
  const head = execFileSync("git", ["-C", clone, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const { entries, ending } = await walk(await contextFor(t, clone), {
    rev: head,
    path: "f.ts",
    line: 2,
  });
  assert.equal(ending, "shallow");
  assert.equal(entries.at(-1)!.kind, "snapshot");
  assert.equal(entries.at(-1)!.before, null);
});

void test("a line inserted into an existing file is first seen, with the file before it", async (t) => {
  const repo = historyRepo(t);
  const a = repo.commit({ "f.ts": lines("header();") }, "a");
  const b = repo.commit(
    { "f.ts": lines("header();", "brandNewCallWithArguments(alpha, beta);") },
    "b",
  );
  const { entries, ending } = await walk(await contextFor(t, repo.root), {
    rev: b,
    path: "f.ts",
    line: 2,
  });
  assert.equal(ending, "first-seen");
  assert.equal(entries[0]!.kind, "first-seen");
  assert.deepEqual(entries[0]!.before, { oid: a, path: "f.ts", exists: true, focusLine: null });
});

void test("a block moved within a file is followed to where it was", async (t) => {
  const repo = historyRepo(t);
  const block = filler("m", 4);
  const other = filler("o", 4);
  repo.commit({ "f.ts": lines(...block, ...other) }, "a");
  const b = repo.commit({ "f.ts": lines(...other, ...block) }, "move");
  const { entries } = await walk(await contextFor(t, repo.root), { rev: b, path: "f.ts", line: 6 });
  const first = entries[0]!;
  assert.equal(first.commit.oid, b);
  assert.equal(first.source?.relation, "moved");
  assert.equal(first.predecessor?.line, 2);
});

void test("a cross-file move picks the right one of two duplicates", async (t) => {
  const repo = historyRepo(t);
  const block = filler("x", 5);
  const keep = filler("keep", 6);
  repo.commit(
    { "a.ts": lines(...keep, ...block), "b.ts": lines(...filler("y", 3), ...block) },
    "a",
  );
  // The block leaves a.ts (which stays) for c.ts, among new lines of its own.
  const c = repo.commit(
    {
      "a.ts": lines(...keep),
      "c.ts": lines(...filler("fresh", 8), ...block, ...filler("tail", 8)),
    },
    "move a.ts's block",
  );
  const { entries } = await walk(await contextFor(t, repo.root), {
    rev: c,
    path: "c.ts",
    line: 10,
  });
  assert.equal(entries[0]!.commit.oid, c);
  assert.equal(entries[0]!.source?.path, "a.ts", "the deleted file, not b.ts's duplicate");
  assert.equal(entries[0]!.source?.line, 8);
  assert.equal(entries[0]!.source?.relation, "moved");
});

void test("a copy into a new file is labelled copied", async (t) => {
  const repo = historyRepo(t);
  const block = filler("k", 5);
  repo.commit({ "a.ts": lines(...block) }, "a");
  const c = repo.commit({ "b.ts": lines(...filler("own", 10), ...block) }, "copy");
  const result = await step({ rev: c, path: "b.ts", line: 12 }, await contextFor(t, repo.root));
  assert.ok(result.kind === "entry");
  assert.equal(result.entry.source?.path, "a.ts");
  assert.equal(result.entry.source?.relation, "copied");
});

void test("deep search finds a copy into an existing file from an unchanged one", async (t) => {
  const repo = historyRepo(t);
  const block = filler("k", 5);
  const own = filler("own", 4);
  repo.commit({ "a.ts": lines(...block), "b.ts": lines(...own) }, "a");
  const c = repo.commit({ "b.ts": lines(...own, ...block) }, "copy into b.ts");
  const ctx = await contextFor(t, repo.root);
  const { ending } = await walk(ctx, { rev: c, path: "b.ts", line: 6 });
  assert.equal(ending, "first-seen", "only files the commit changed are searched by default");
  const deep = await step({ rev: c, path: "b.ts", line: 6 }, { ...ctx, deep: true });
  assert.ok(deep.kind === "entry");
  assert.equal(deep.entry.source?.path, "a.ts");
  assert.equal(deep.entry.source?.relation, "copied");
});

void test("a copy out of a file that was renamed in the same commit is still copied", async (t) => {
  const repo = historyRepo(t);
  const block = filler("s", 6);
  repo.commit({ "source.ts": lines(...block) }, "a");
  repo.git("mv", "source.ts", "renamed.ts");
  // dest.ts is a new file in its own right (not similar enough to be a rename).
  const c = repo.commit(
    { "dest.ts": lines(...filler("own", 10), ...block.slice(0, 4)) },
    "rename and copy",
  );
  const result = await step({ rev: c, path: "dest.ts", line: 12 }, await contextFor(t, repo.root));
  assert.ok(result.kind === "entry");
  assert.equal(result.entry.source?.path, "source.ts");
  assert.ok(result.kind === "entry");
  assert.equal(result.entry.source?.relation, "copied", JSON.stringify(result.entry.source));
});

void test("code moved into a new file is moved", async (t) => {
  const repo = historyRepo(t);
  const block = filler("n", 5);
  const keep = filler("keep", 3);
  repo.commit({ "a.ts": lines(...keep, ...block) }, "a");
  const c = repo.commit({ "a.ts": lines(...keep), "fresh.ts": lines(...block) }, "extract");
  const result = await step({ rev: c, path: "fresh.ts", line: 3 }, await contextFor(t, repo.root));
  assert.ok(result.kind === "entry");
  assert.equal(result.entry.source?.path, "a.ts");
  assert.equal(result.entry.source?.relation, "moved");
});

void test("a copy too short for git's thresholds is first seen, never 'added'", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "a.ts": lines("x();", "y();") }, "a");
  const c = repo.commit({ "b.ts": lines("x();") }, "short copy");
  const { entries, ending } = await walk(await contextFor(t, repo.root), {
    rev: c,
    path: "b.ts",
    line: 1,
  });
  assert.equal(ending, "first-seen");
  assert.equal(entries[0]!.source, undefined);
});

void test("a binary file's line ends inconsistent", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "bin.dat": "a\0b\nline\n" }, "a");
  const c = repo.commit({ "bin.dat": "a\0b\nline changed\n" }, "b");
  const { ending } = await walk(await contextFor(t, repo.root), {
    rev: c,
    path: "bin.dat",
    line: 2,
  });
  assert.equal(ending, "inconsistent");
});

void test("a path with spaces, quotes and non-ASCII is followed through a rename", async (t) => {
  const repo = historyRepo(t);
  const body = filler("q", 5);
  repo.commit({ 'dir/naïve "x".ts': lines(...body) }, "a");
  repo.git("mv", 'dir/naïve "x".ts', "dir/plain name.ts");
  const edited = [...body];
  edited[1] = 'const qValue1 = computeSomethingElse(1, "q");';
  const c = repo.commit({ "dir/plain name.ts": lines(...edited) }, "rename");
  const { entries } = await walk(await contextFor(t, repo.root), {
    rev: c,
    path: "dir/plain name.ts",
    line: 2,
  });
  assert.equal(entries[0]!.predecessor?.path, 'dir/naïve "x".ts');
  assert.equal(entries[1]!.after.path, 'dir/naïve "x".ts');
});

const reasonOf = (result: Awaited<ReturnType<typeof step>>): string =>
  result.kind === "retry" ? result.reason : result.kind;

void test("a partial clone's missing blob pauses as unavailable and fetches nothing", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  const a = repo.commit({ "f.ts": lines("one();", "two();") }, "a");
  repo.commit({ ".git-blame-ignore-revs": `${a}\n` }, "ignore");
  const c = repo.commit({ "f.ts": lines("one();", "two(2);") }, "b");
  const clone = partialClone(t, repo);
  const missing = execFileSync(
    "git",
    ["-C", clone, "rev-list", "--objects", "--all", "--missing=print"],
    {
      encoding: "utf8",
    },
  );
  assert.ok(
    missing.split("\n").some((line) => line.startsWith("?")),
    "the fixture lacks blobs",
  );
  // Git's own trace sees the lazy fetch it runs internally; a PATH spy can't.
  const trace = join(tmpDir(t, "purr-history-trace-"), "trace");
  withEnv(t, { GIT_TRACE: trace });
  const ignore = await readIgnoreList(c, clone);
  assert.deepEqual(ignore.revs, [], "an ignore file the clone doesn't hold can't be applied");
  const result = await step({ rev: c, path: "f.ts", line: 2 }, await contextFor(t, clone));
  assert.equal(reasonOf(result), "unavailable");
  const traced = existsSync(trace) ? readFileSync(trace, "utf8") : "";
  assert.ok(!/run_command: git.* fetch|built-in: git fetch/.test(traced), "nothing was fetched");
});

/**
 * A partial clone holding f.ts at `c`, not its older versions: blame from
 * `c` fails on an older blob, which git names only by its id.
 */
const olderBlobMissing = (t: TestContext): { clone: string; c: string } => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": lines("one();", "two();") }, "a");
  repo.commit({ "f.ts": lines("zero();", "one();", "two();") }, "b");
  const c = repo.commit({ "f.ts": lines("zero();", "one();", "two(2);") }, "c");
  return { clone: partialClone(t, repo, { hydrate: [`${c}:f.ts`] }), c };
};

void test("a partial clone missing only an older version's blob pauses as unavailable", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const { clone, c } = olderBlobMissing(t);
  const result = await step({ rev: c, path: "f.ts", line: 2 }, await contextFor(t, clone));
  assert.equal(reasonOf(result), "unavailable");
});

void test("a missing older blob of a file whose name has a newline pauses as unavailable", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  // The last two also match text across two lines of git's own.
  for (const name of ["x\ny.ts", "available\nfatal", "\nf"]) {
    const repo = historyRepo(t);
    repo.commit({ [name]: lines("one();", "two();") }, "a");
    const c = repo.commit({ [name]: lines("one();", "two(2);") }, "b");
    const clone = partialClone(t, repo, { hydrate: [`${c}:${name}`] });
    const ctx = await contextFor(t, clone);
    const reason = async () => reasonOf(await step({ rev: c, path: name, line: 2 }, ctx));
    assert.equal(await reason(), "unavailable", name);
    // git's own complaint about something else, before the read that failed.
    writeFileSync(join(clone, "objects", "info", "alternates"), "/nonexistent/objects\n");
    assert.equal(await reason(), "unavailable", name);
  }
});

void test("a missing older blob its file is named after pauses as unavailable", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  const old = lines("one();", "two();");
  repo.commit({ "old.ts": old }, "a");
  const oid = repo.git("rev-parse", "HEAD:old.ts");
  // The names hold what git says of the blob, but git doesn't print them here. The second is in
  // its message all the same, across a warning's end ("may not be available") and the next line.
  const names = [`x\nfatal: could not fetch ${oid}.ts`, `available\nfatal: could not fetch ${oid}`];
  const named = (text: string): Record<string, string> =>
    Object.fromEntries(names.map((name) => [name, text]));
  repo.commit(named(old), "b");
  const c = repo.commit(named(lines("one();", "two(2);")), "c");
  const clone = partialClone(t, repo, { hydrate: names.map((name) => `${c}:${name}`) });
  const ctx = await contextFor(t, clone);
  for (const name of names) {
    const result = await step({ rev: c, path: name, line: 2 }, ctx);
    assert.equal(reasonOf(result), "unavailable", name);
  }
  // Whichever git runs here: 2.43 prints that warning.
  const message = `warning: lazy fetching disabled; some objects may not be available\nfatal: could not fetch ${oid} from promisor remote\n`;
  const read = { rev: c, path: names[1]! };
  assert.equal(await readFailure(message, [read], { dir: clone }), "missing");
});

void test("a missing blob from before a rename pauses as unavailable", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  const body = filler("r", 6);
  repo.commit({ "old.ts": lines(...body) }, "a");
  const edited = [...body];
  edited[1] = 'const rValue1 = computeSomethingElse(1, "r");';
  repo.commit({ "old.ts": lines(...edited) }, "edit");
  repo.git("mv", "old.ts", "new.ts");
  const c = repo.commit({}, "rename");
  // Blame follows new.ts back into old.ts, whose older blob the clone lacks.
  const clone = partialClone(t, repo, { hydrate: [`${c}:new.ts`] });
  const result = await step({ rev: c, path: "new.ts", line: 2 }, await contextFor(t, clone));
  assert.equal(reasonOf(result), "unavailable");
});

void test("a path deleted at the revision is an error, though history holds its blob", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "deleted.ts": lines("gone();") }, "a");
  const c = repo.commit({ "deleted.ts": null, "other.ts": lines("other();") }, "delete");
  const clone = partialClone(t, repo);
  const result = await step({ rev: c, path: "deleted.ts", line: 1 }, await contextFor(t, clone));
  assert.equal(reasonOf(result), "error");
});

void test("git's messages are read in English whatever purr's locale", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const { clone, c } = olderBlobMissing(t);
  const ctx = await contextFor(t, clone);
  // No git catalog may be installed here to translate with; what matters is
  // that every git run gets the C locale, which a translated catalog obeys.
  withEnv(t, { LC_ALL: "fr_FR.UTF-8", LANGUAGE: "fr", LANG: "fr_FR.UTF-8" });
  const locales = new Set<string>();
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => {
      locales.add(`${options.env?.LC_ALL}|${options.env?.LANGUAGE}`);
      return base.spawn(args, options);
    },
  }));
  try {
    const result = await step({ rev: c, path: "f.ts", line: 2 }, ctx);
    assert.equal(reasonOf(result), "unavailable");
  } finally {
    restore();
  }
  assert.deepEqual([...locales], ["C|"]);
});

void test("a line past the end of a file whose name reads like git's diagnostics is an error", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "other.ts": lines("other();") }, "a");
  const lacked = repo.git("rev-parse", "HEAD:other.ts");
  // git's "has only 1 line" message echoes the name: an object id the clone
  // lacks, then a read-failure phrase with it ("fatal: file bad object
  // <oid>.ts has only 1 line"). Neither is an object git failed to read. Nor is
  // a whole diagnostic a name puts on a line of its own, after a newline or
  // after U+2028 (which ends a line to a JavaScript regex, not to git).
  const names = [
    `${lacked}.ts`,
    `bad object ${lacked}.ts`,
    `x\nfatal: bad object ${lacked} and more`,
    `x\u2028fatal: bad object ${lacked}`,
    `x\u0001\nfatal: bad object ${lacked}`,
  ];
  const c = repo.commit(
    {
      "other.ts": lines("other(1);"),
      ...Object.fromEntries(names.map((n) => [n, lines("only();")])),
    },
    "b",
  );
  const clone = partialClone(t, repo, { hydrate: names.map((name) => `${c}:${name}`) });
  const ctx = await contextFor(t, clone);
  for (const name of names) {
    const result = await step({ rev: c, path: name, line: 2 }, ctx);
    assert.equal(reasonOf(result), "error", name);
  }
  // git cuts a long message short, name and all.
  const cut = `fatal: file x\nfatal: bad object ${lacked}`;
  const read = { rev: c, path: names[2]! };
  assert.equal(await readFailure(cut, [read], { dir: clone }), "error");
});

void test("a checked-out clone without its parent's trees pauses as unavailable", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "f.ts": lines("one();", "two();"), "sub/g.ts": lines("g();") }, "a");
  const c = repo.commit({ "f.ts": lines("one(1);", "two();") }, "b");
  // The checkout holds the tip's trees, not its parent's: blame says
  // "unable to read tree (<oid>)", the id in parentheses.
  const clone = partialClone(t, repo, { filter: "tree:0", checkout: true });
  const result = await step({ rev: c, path: "f.ts", line: 1 }, await contextFor(t, clone));
  assert.equal(reasonOf(result), "unavailable");
});

void test("a clone without the revision's trees pauses as unavailable", async (t) => {
  if (skipIfGitFetchesRegardless(t)) return;
  const repo = historyRepo(t);
  repo.commit({ "sub/file.ts": lines("one();", "two();") }, "a");
  const c = repo.commit({ "sub/file.ts": lines("one();", "two(2);") }, "b");
  const clone = partialClone(t, repo, { filter: "tree:0" });
  const result = await step({ rev: c, path: "sub/file.ts", line: 2 }, await contextFor(t, clone));
  assert.equal(reasonOf(result), "unavailable");
});

void test("an entry of six 2,000-character CJK rows stays within 32 KB", () => {
  const text = "漢".repeat(2000);
  const entry = boundEntry({
    commit: {
      oid: "a".repeat(40),
      short: "aaaaaaa",
      author: "x",
      authorTime: "2020-01-01T00:00:00Z",
      summary: "s",
      inPr: false,
    },
    kind: "change",
    parent: null,
    before: null,
    after: { oid: "a".repeat(40), path: "f.ts", exists: true, focusLine: 3 },
    predecessor: null,
    whitespaceOnly: false,
    ignoredByBlame: false,
    rows: Array.from({ length: 6 }, (_, i) => ({
      type: "context" as const,
      oldNumber: i,
      newNumber: i,
      text,
    })),
    trackedRow: 2,
    truncated: false,
  });
  assert.ok(Buffer.byteLength(JSON.stringify(entry)) <= 32 * 1024);
  assert.equal(entry.truncated, true);
  assert.equal(entry.rows[entry.trackedRow]!.text.slice(0, 10), text.slice(0, 10));
});

void test("the top shows what standard blame's commit did, at that commit's coordinates", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.js": lines("// header", "function f(a,b){return a+b}") }, "a");
  const author = repo.commit(
    { "f.js": lines("// header", "function f(a,b){return a+b+1}") },
    "author",
  );
  const reformat = repo.commit(
    { "f.js": lines("// header", "", "function f(a, b) { return a + b + 1 }") },
    "reformat",
  );
  const head = repo.commit({ ".git-blame-ignore-revs": `${reformat}\n` }, "ignore");
  const blame = await standardBlame(
    repo.root,
    head,
    "f.js",
    { from: 3, to: 3 },
    { ignoreRevs: true },
  );
  assert.equal(blame.lines[0]!.oid, author);
  const top = await topEntry(blame.lines[0]!, await contextFor(t, repo.root));
  assert.ok(top.kind === "entry");
  assert.equal(top.entry.after.focusLine, 2, "the line as it was at the author's commit");
  assert.ok(
    top.entry.rows.some((row) => row.type === "del" && row.text === "function f(a,b){return a+b}"),
  );
});

void test("a repository's color.ui=always doesn't hide the hunks", async (t) => {
  const repo = historyRepo(t);
  repo.git("config", "color.ui", "always");
  repo.commit({ "f.ts": lines("const total = price * qty;") }, "a");
  const b = repo.commit({ "f.ts": lines("const total = price * quantity;") });
  const result = await step({ rev: b, path: "f.ts", line: 1 }, await contextFor(t, repo.root));
  assert.ok(result.kind === "entry");
  assert.equal(result.entry.kind, "change");
  assert.equal(result.entry.predecessor?.line, 1);
});

void test("a window deep inside a large hunk shows no unchanged rows from its edges", async (t) => {
  const repo = historyRepo(t);
  const block = filler("big", 20);
  repo.commit({ "f.ts": lines("before();", "after();") }, "a");
  const b = repo.commit({ "f.ts": lines("before();", ...block, "after();") }, "add a block");
  const result = await step({ rev: b, path: "f.ts", line: 12 }, await contextFor(t, repo.root));
  assert.ok(result.kind === "entry");
  assert.ok(
    result.entry.rows.every((row) => row.type === "add"),
    JSON.stringify(result.entry.rows.map((row) => row.type)),
  );
  // Near the hunk's top edge, the unchanged line above it borders the window.
  const edge = await step({ rev: b, path: "f.ts", line: 2 }, await contextFor(t, repo.root));
  assert.ok(edge.kind === "entry");
  assert.equal(edge.entry.rows[0]?.text, "before();");
});

void test("an entry whose paths alone pass 32 KB goes without rows, and bounding ends", () => {
  const path = "p".repeat(20_000);
  const entry = boundEntry({
    commit: {
      oid: "a".repeat(40),
      short: "aaaaaaa",
      author: "x",
      authorTime: "2020-01-01T00:00:00Z",
      summary: "s",
      inPr: false,
    },
    kind: "change",
    parent: null,
    before: { oid: "b".repeat(40), path, exists: true, focusLine: 1 },
    after: { oid: "a".repeat(40), path, exists: true, focusLine: 1 },
    predecessor: null,
    whitespaceOnly: false,
    ignoredByBlame: false,
    rows: [{ type: "add", oldNumber: null, newNumber: 1, text: "line" }],
    trackedRow: 0,
    truncated: false,
  });
  assert.deepEqual([entry.rows, entry.trackedRow, entry.truncated], [[], -1, true]);
  assert.equal(entry.after.path, path, "paths are never cut");
});

void test("a source relocated within its own file while copied elsewhere is copied", async (t) => {
  const repo = historyRepo(t);
  const line = "return someExtremelyLongFunctionName(argumentOne, argumentTwo, argumentThree);";
  const others = Array.from({ length: 10 }, (_, i) => `uniqueNeighbor${i}();`);
  repo.commit({ src: lines(line, ...others), dest: lines("header") }, "a");
  const c = repo.commit(
    { src: lines(...others, line), dest: lines("header", line) },
    "relocate and copy",
  );
  const result = await step({ rev: c, path: "dest", line: 2 }, await contextFor(t, repo.root));
  assert.ok(result.kind === "entry");
  assert.equal(result.entry.source?.path, "src");
  assert.equal(result.entry.source?.relation, "copied", JSON.stringify(result.entry.source));
});

void test("a deletion beside the change ends the context: rows never claim its old lines", async (t) => {
  const repo = historyRepo(t);
  repo.commit(
    { "f.ts": "above();\ndeleted();\nkeep();\nconst total = price * qty;\nend();\n" },
    "a",
  );
  const c = repo.commit(
    { "f.ts": "above();\nkeep();\nconst total = price * quantity;\nend();\n" },
    "delete one line, edit another",
  );
  const result = await step({ rev: c, path: "f.ts", line: 3 }, await contextFor(t, repo.root));
  assert.ok(result.kind === "entry");
  const oldText = ["above();", "deleted();", "keep();", "const total = price * qty;", "end();"];
  const newText = ["above();", "keep();", "const total = price * quantity;", "end();"];
  for (const row of result.entry.rows) {
    if (row.oldNumber !== null)
      assert.equal(row.text, oldText[row.oldNumber - 1], JSON.stringify(row));
    if (row.newNumber !== null)
      assert.equal(row.text, newText[row.newNumber - 1], JSON.stringify(row));
  }
  assert.ok(result.entry.rows.some((row) => row.text === "keep();"));
});

void test("a step waiting behind other comparisons past its deadline pauses", async (t) => {
  const repo = historyRepo(t);
  repo.commit({ "f.ts": "keep();\nconst total = price * qty;\n" }, "a");
  const c = repo.commit({ "f.ts": "keep();\nconst total = price * quantity;\n" }, "edit");
  // A queue that never reaches this comparison.
  const stuck = {
    run: (_input: unknown, signal?: AbortSignal) =>
      new Promise<never>((_resolve, reject) => {
        signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
      }),
    terminate: () => Promise.resolve(),
  };
  // AbortSignal.timeout doesn't hold the event loop open; a server does.
  const server = setTimeout(() => {}, 10_000);
  t.after(() => clearTimeout(server));
  const ctx = await contextFor(t, repo.root, { correspond: stuck, deadline: Date.now() + 300 });
  assert.deepEqual(await step({ rev: c, path: "f.ts", line: 2 }, ctx), {
    kind: "retry",
    reason: "paused",
  });
});
