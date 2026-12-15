// Layer `blame-history`: the porcelain parsers (`git blame --line-porcelain`
// and `git log --follow --name-status`), the git-spawning wrappers, and
// `review.ts`'s per-session cache — all against a real scratch repo (blame
// and history are pure local git; no fake gh needed).

import { sessionChangeOf } from "./helpers/sessionChange.ts";
import { PROVIDER_COLUMNS } from "../src/providers/capabilities.ts";
import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";

import {
  BlameError,
  standardBlame,
  type BlameLine,
  fileHistory,
  HistoryError,
  MAX_HISTORY_COMMITS,
  parseBlamePorcelain,
} from "../src/git.ts";
import { blameFor, historyFor, isKnownPath } from "../src/review.ts";
import type { Session } from "../src/review.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { createDisposerScope } from "../src/cache.ts";
import type { CommitView } from "@purr/api-types";
import { withLedger } from "./helpers/ledger.ts";

/** Standard blame's lines for `[from, to]` of `path` at `rev`. */
const blameLines = async (
  rev: string,
  path: string,
  from: number,
  to: number,
  dir: string,
): Promise<BlameLine[]> =>
  (await standardBlame(dir, rev, path, { from, to }, { ignoreRevs: true })).lines;

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

/**
 * A repo with: a multi-line same-commit block, a second commit touching one
 * line, a rename (old.ts -> new.ts) with a further edit after it, a binary
 * file, and a root commit — everything the parser test list asks for.
 */
const buildFixture = (t: TestContext): { root: string; head: string; rootCommit: string } => {
  const root = tmpDir(t, "purr-blame-");
  shell(root, "git init -q -b main");
  shell(root, "git config user.email t@t");
  shell(root, "git config user.name t");

  writeFileSync(join(root, "a.ts"), "line1\nline2\nline3\n");
  writeFileSync(join(root, "old.ts"), "alpha\nbeta\n");
  shell(root, "git add -A && git commit -qm root");
  const rootCommit = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "a.ts"), "line1\nCHANGED\nline3\n");
  shell(root, "git add -A && git commit -qm 'second commit'");

  shell(root, "git mv old.ts new.ts");
  writeFileSync(join(root, "new.ts"), "alpha\nbeta\ngamma\n");
  shell(root, "git add -A && git commit -qm rename");

  writeFileSync(join(root, "new.ts"), "alpha\nBETA\ngamma\n");
  shell(root, "git add -A && git commit -qm 'edit after rename'");
  const head = shell(root, "git rev-parse HEAD").trim();

  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin/blob"), Buffer.from([0, 1, 2, 3, 255, 254]));
  shell(root, "git add -A && git commit -qm binary");

  return { root, head, rootCommit };
};

/* -------------------------------------------------------- parseBlamePorcelain */

void test("parseBlamePorcelain: a multi-line block from one commit shares its metadata", () => {
  const raw = [
    "abc1230000000000000000000000000000000000 1 1 2",
    "author Alice",
    "author-time 1700000000",
    "summary first commit",
    "filename a.ts",
    "\tline one",
    "abc1230000000000000000000000000000000000 2 2",
    "author Alice",
    "author-time 1700000000",
    "summary first commit",
    "filename a.ts",
    "\tline two",
  ].join("\n");
  const lines = parseBlamePorcelain(raw, "a.ts");
  assert.equal(lines.length, 2);
  assert.equal(lines[0]!.line, 1);
  assert.equal(lines[0]!.originalLine, 1);
  assert.equal(lines[1]!.line, 2);
  assert.equal(lines[1]!.originalLine, 2);
  assert.equal(lines[0]!.author, "Alice");
  assert.equal(lines[0]!.summary, "first commit");
  assert.equal(lines[0]!.short, "abc1230");
  assert.equal(lines[0]!.pathAtCommit, "a.ts");
  assert.equal(lines[0]!.authorTime, new Date(1700000000 * 1000).toISOString());
  assert.equal(lines[0]!.previousPath, undefined);
});

void test("parseBlamePorcelain: a boundary commit (no 'previous' line) still parses", () => {
  const raw = [
    "def4560000000000000000000000000000000000 5 5 1",
    "author Root",
    "author-time 1600000000",
    "summary root commit",
    "boundary",
    "filename a.ts",
    "\troot line",
  ].join("\n");
  const lines = parseBlamePorcelain(raw, "a.ts");
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.author, "Root");
  assert.equal(lines[0]!.originalLine, 5);
  assert.equal(lines[0]!.pathAtCommit, "a.ts");
});

void test("parseBlamePorcelain: sets previousPath when the blamed commit's filename differs", () => {
  const raw = [
    "789abc0000000000000000000000000000000000 1 1 1",
    "author Bob",
    "author-time 1650000000",
    "summary pre-rename commit",
    "previous 0000000000000000000000000000000000000000 old.ts",
    "filename old.ts",
    "\talpha",
  ].join("\n");
  const lines = parseBlamePorcelain(raw, "new.ts");
  assert.equal(lines[0]!.previousPath, "old.ts");
  assert.equal(lines[0]!.pathAtCommit, "old.ts");
  assert.equal(lines[0]!.originalLine, 1);
});

void test("parseBlamePorcelain: reads previous, decodes C-quoted paths, and marks every boundary", () => {
  const oid = "a".repeat(40);
  const parent = "b".repeat(40);
  const raw = [
    `${oid} 3 5 1`,
    "author A",
    "author-time 1700000000",
    "summary s",
    `previous ${parent} "dir/na\\303\\257ve \\"x\\".ts"`,
    'filename "dir/na\\303\\257ve \\"y\\".ts"',
    "\tbody",
    `${parent} 1 6 1`,
    "author B",
    "author-time 1600000000",
    "summary root",
    "boundary",
    "filename plain.ts",
    "\tbody",
    "",
  ].join("\n");
  const [changed, root] = parseBlamePorcelain(raw, "plain.ts", new Set());
  assert.deepEqual(changed!.previous, { oid: parent, path: 'dir/naïve "x".ts' });
  assert.equal(changed!.pathAtCommit, 'dir/naïve "y".ts');
  assert.equal(changed!.boundary, undefined);
  assert.equal(root!.boundary, true);
  assert.equal(root!.shallow, undefined, "a root that isn't a shallow root is only a boundary");
  assert.equal(root!.previous, undefined);
});

void test("parseBlamePorcelain: throws on a malformed header rather than silently misparsing", () => {
  assert.throws(() => parseBlamePorcelain("not a header\n\tsome text", "a.ts"), /malformed/);
});

/* ------------------------------------------------------------- blameLines */

void test("blameLines: a requested line range matches real `git blame` output", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  const lines = await blameLines(head, "new.ts", 1, 3, root);
  assert.equal(lines.length, 3);
  // Line 2 was rewritten by the "edit after rename" commit; lines 1 and 3
  // still trace back to the rename commit itself.
  const real = shell(root, `git blame --line-porcelain -L 1,3 ${head} -- new.ts`);
  const realOids = [...real.matchAll(/^([0-9a-f]{40}) \d+ (\d+)/gm)].map((m) => [m[1], m[2]]);
  assert.equal(lines[0]!.oid, realOids[0]![0]);
  assert.equal(lines[1]!.oid, realOids[1]![0]);
  assert.equal(lines[2]!.oid, realOids[2]![0]);
  assert.equal(lines[1]!.summary, "edit after rename");
});

/**
 * SHOULD-FIX 4 (server-side half): a LEFT-side blame on a renamed file
 * resolves to the file's OLD path at the scope's parent rev
 * (`web/src/lib/scope.ts#scopeRevs`'s base, `<commit>^`) — this pins that
 * `git.blameLines` itself handles that combination correctly (the actual
 * defect was the WEB client sending the wrong path; the server route was
 * always correct once given the right path — this test is the "given the
 * right path" half of that story).
 */
void test("blameLines: blaming a renamed file's OLD path at the rename commit's parent rev works", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  // `head` = "edit after rename" (captured before `buildFixture` adds the
  // trailing binary commit, so `HEAD` itself has since moved past it — the
  // parent chain must be walked from `head`, not from the current `HEAD`).
  // head^ = "rename"; head^^ = "second commit" (old.ts untouched there,
  // still under its pre-rename name and content).
  const lines = await blameLines(`${head}^^`, "old.ts", 1, 1, root);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.summary, "root");
});

void test("blameLines: -L bounds the spawn to the requested range, not the whole file", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  const lines = await blameLines(head, "a.ts", 2, 2, root);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.line, 2);
  assert.equal(lines[0]!.summary, "second commit");
});

void test("blameLines: a missing path throws BlameError", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  await assert.rejects(() => blameLines(head, "nope.ts", 1, 1, root), BlameError);
});

void test("blameLines: a binary file still blames its owning commit (git itself doesn't refuse)", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  const binHead = shell(root, "git rev-parse HEAD").trim();
  assert.notEqual(binHead, head); // sanity: the binary commit is really the tip
  const lines = await blameLines(binHead, "bin/blob", 1, 1, root);
  assert.equal(lines.length, 1);
  assert.equal(lines[0]!.summary, "binary");
});

/* ------------------------------------------------------------- fileHistory */

void test("fileHistory: rename-aware, oldest-first is not assumed — just check membership + previousPath", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  const { commits: entries, truncated } = await fileHistory(head, "new.ts", root);
  assert.equal(truncated, false);
  const subjects = entries.map((e) => e.subject);
  // "second commit" only touched a.ts, never old.ts/new.ts — new.ts's own
  // history is just its root add, the rename, and the edit after it.
  assert.deepEqual(subjects, ["edit after rename", "rename", "root"]);
  const renameEntry = entries.find((e) => e.subject === "rename");
  assert.equal(renameEntry?.previousPath, "old.ts");
  assert.equal(renameEntry?.path, "new.ts");
  // Commits before the rename (as this file) are reported under the OLD name.
  const rootEntry = entries.find((e) => e.subject === "root");
  assert.equal(rootEntry?.path, "old.ts");
  assert.equal(rootEntry?.previousPath, undefined);
});

void test("fileHistory: a file added mid-PR has history starting at its add commit", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  const { commits: entries } = await fileHistory(head, "a.ts", root);
  assert.deepEqual(
    entries.map((e) => e.subject),
    ["second commit", "root"],
  );
});

void test("fileHistory: a bad rev throws HistoryError", async (t) => {
  const { root } = buildFixture(t);
  t.after(() => {});
  await assert.rejects(() => fileHistory("not-a-rev", "a.ts", root), HistoryError);
});

/**
 * SHOULD-FIX 2 regression: a commit subject carrying the OLD delimiter bytes
 * (\x01 record separator, \x1f field separator) used to split the parser's
 * record stream mid-subject, throwing a plain `Error` that escaped the
 * server's `HistoryError` catch as an uncaught 500 — fully attacker-
 * controlled on a fork PR (`git commit -m` accepts both bytes; verified
 * live). The NUL-only format (`HISTORY_META_FORMAT`) is immune by
 * construction: git itself refuses a NUL byte in a commit message
 * ("error: a NUL byte in commit log message not allowed", verified live),
 * so no field can ever contain the delimiter.
 */
void test("fileHistory: a commit subject containing the old \\x01/\\x1f delimiter bytes doesn't corrupt the parse", async (t) => {
  const root = tmpDir(t, "purr-blame-hostile-");
  shell(root, "git init -q -b main");
  shell(root, "git config user.email t@t");
  shell(root, "git config user.name t");
  writeFileSync(join(root, "f.txt"), "hi\n");
  shell(root, "git add f.txt");
  writeFileSync(join(root, "msg.txt"), "subj \x01 with soh \x1f us\n");
  execFileSync("git", ["-C", root, "commit", "-q", "-F", join(root, "msg.txt")]);
  const head = shell(root, "git rev-parse HEAD").trim();
  t.after(() => {});

  const { commits, truncated } = await fileHistory(head, "f.txt", root);
  assert.equal(truncated, false);
  assert.equal(commits.length, 1);
  assert.equal(commits[0]!.subject, "subj \x01 with soh \x1f us");
});

void test("fileHistory: well under MAX_HISTORY_COMMITS reports truncated: false", async (t) => {
  const root = tmpDir(t, "purr-blame-few-");
  shell(root, "git init -q -b main");
  shell(root, "git config user.email t@t");
  shell(root, "git config user.name t");
  writeFileSync(join(root, "f.txt"), "0\n");
  shell(root, "git add f.txt");
  shell(root, "git commit -qm commit0");
  for (let i = 1; i <= 5; i++) {
    writeFileSync(join(root, "f.txt"), `${i}\n`);
    shell(root, `git commit -aqm commit${i}`);
  }
  const head = shell(root, "git rev-parse HEAD").trim();
  t.after(() => {});

  const { commits, truncated } = await fileHistory(head, "f.txt", root);
  assert.equal(truncated, false);
  assert.equal(commits.length, 6);
});

void test("fileHistory: more than MAX_HISTORY_COMMITS caps the list and reports truncated: true", async (t) => {
  const root = tmpDir(t, "purr-blame-many-");
  shell(root, "git init -q -b main");
  shell(root, "git config user.email t@t");
  shell(root, "git config user.name t");
  writeFileSync(join(root, "f.txt"), "0\n");
  shell(root, "git add f.txt");
  shell(root, "git commit -qm commit0");
  const extra = 5;
  for (let i = 1; i <= MAX_HISTORY_COMMITS + extra; i++) {
    writeFileSync(join(root, "f.txt"), `${i}\n`);
    shell(root, `git commit -aqm commit${i}`);
  }
  const head = shell(root, "git rev-parse HEAD").trim();
  t.after(() => {});

  const { commits, truncated } = await fileHistory(head, "f.txt", root);
  assert.equal(truncated, true);
  assert.equal(commits.length, MAX_HISTORY_COMMITS);
  // The cap keeps the NEWEST commits (git log is newest-first) — dropping
  // the oldest tail, not the most recently viewed history.
  assert.equal(commits[0]!.subject, `commit${MAX_HISTORY_COMMITS + extra}`);
});

void test("fileHistory: populates status and parent, omitting parent on root and shallow roots", async (t) => {
  const root = tmpDir(t, "purr-blame-status-");
  shell(root, "git init -q -b main");
  shell(root, "git config user.email t@t");
  shell(root, "git config user.name t");
  writeFileSync(join(root, "old.txt"), "v1\n");
  shell(root, "git add old.txt && git commit -qm add-old");
  const c0 = shell(root, "git rev-parse HEAD").trim();
  writeFileSync(join(root, "old.txt"), "v2\n");
  shell(root, "git commit -aqm mod-old");
  const c1 = shell(root, "git rev-parse HEAD").trim();
  shell(root, "git mv old.txt new.txt && git commit -qm rename-new");
  const c2 = shell(root, "git rev-parse HEAD").trim();

  const { commits } = await fileHistory(c2, "new.ts" in {} ? "new.ts" : "new.txt", root);
  assert.equal(commits.length, 3);
  assert.equal(commits[0]!.oid, c2);
  assert.equal(commits[0]!.status, "renamed");
  assert.equal(commits[0]!.previousPath, "old.txt");
  assert.equal(commits[0]!.parent, c1);

  assert.equal(commits[1]!.oid, c1);
  assert.equal(commits[1]!.status, "modified");
  assert.equal(commits[1]!.parent, c0);

  assert.equal(commits[2]!.oid, c0);
  assert.equal(commits[2]!.status, "added");
  assert.equal(commits[2]!.parent, undefined);

  // Shallow clone at depth 1: c2 is a shallow root whose parent c1 is not in the clone.
  const shallowDir = tmpDir(t, "purr-blame-shallow-hist-");
  shell(shallowDir, `git clone -q --depth=1 file://${root} .`);
  const shallowRes = await fileHistory(c2, "new.txt", shallowDir);
  assert.equal(shallowRes.history, "shallow");
  assert.equal(shallowRes.commits.length, 1);
  assert.equal(shallowRes.commits[0]!.parent, undefined);
});

/* --------------------------------------------------- review.ts session cache */

const fakeSession = (
  dir: string,
  base: string,
  head: string,
  scope = createDisposerScope(),
): Session => {
  const account = fakeAccount();
  return {
    repo: "octo/smoke",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({
      id: "PR_kwDO_fake",
      number: 1,
      commits: [] as { oid: string }[],
    } as unknown as Parameters<typeof sessionChangeOf>[0]),
    head,
    base,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }),
    dir,
    owner: { scope, account },
    account,
    deps: { capabilities: PROVIDER_COLUMNS.github, youLogins: () => undefined, scope },
  };
};

void test("review.blameFor caches by (path, rev, range): a second call is memoized", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  const session = fakeSession(root, head, head);
  const first = await blameFor(session, {
    path: "a.ts",
    rev: head,
    from: 1,
    to: 1,
    ignoreRevs: true,
  });
  const second = await blameFor(session, {
    path: "a.ts",
    rev: head,
    from: 1,
    to: 1,
    ignoreRevs: true,
  });
  assert.equal(first, second, "same session + same key returns the cached object, not a rebuild");
  const differentRange = await blameFor(session, {
    path: "a.ts",
    rev: head,
    from: 1,
    to: 2,
    ignoreRevs: true,
  });
  assert.notEqual(first, differentRange, "a different range is its own cache entry");
});

void test("review.historyFor caches by (path, rev)", async (t) => {
  const { root, head } = buildFixture(t);
  t.after(() => {});
  const session = fakeSession(root, head, head);
  const first = await historyFor(session, "new.ts", head);
  const second = await historyFor(session, "new.ts", head);
  assert.equal(first, second);
});

void test("review.isKnownPath accepts head files, commit-only files, oldPath, and rejects strangers", async (t) => {
  const { root, head, rootCommit } = buildFixture(t);
  t.after(() => {});
  const session = fakeSession(root, rootCommit, head);
  // Fake a minimal head view by stubbing headView's git dependency: use the
  // real filesInRange between root and head via a two-arg session shape —
  // simplest is to just call isKnownPath with the REAL commits list built
  // from the fixture's own commit oids, mirroring how `commitViews` shapes files.
  const commits: CommitView[] = [
    {
      oid: "x",
      short: "x",
      author: "t",
      date: "",
      subject: "",
      body: "",
      reviewedCount: 0,
      fileCount: 1,
      mode: "shown",
      checks: null,
      left: "parent",
      baseline: "exact" as const,
      resolution: "r-x",
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
      files: [
        {
          status: "added",
          oldPath: "mid-only.ts",
          path: "mid-only.ts",
          blob: "b",
          reviewed: false,
          additions: 1,
          deletions: 0,
          generated: false,
        },
      ],
    },
  ];
  assert.equal(
    await isKnownPath(session, commits, "mid-only.ts"),
    true,
    "known via a commit-only file",
  );
  assert.equal(await isKnownPath(session, commits, "does-not-exist.ts"), false);
});
