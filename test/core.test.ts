import { test } from "node:test";
import { sessionChangeOf } from "./helpers/sessionChange.ts";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync, mkdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { tmpDir } from "./helpers/tmp.ts";
import { writeStateFile } from "./helpers/stateFile.ts";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { ALL_CONTEXT } from "@purr/scope";

import {
  decodeDiffPath,
  parseDiff,
  filesInCommit,
  blobsAt,
  rawDiffOrNull,
  fileContentAt,
  commitMeta,
  grepAtRev,
  grepFilesAtRev,
  grepRecordsAtRev,
  gitOrNull,
  GrepError,
  RepoMissingError,
  setGitLauncherForTests,
} from "../src/git.ts";
import {
  stateDir,
  save,
  load,
  listSessions,
  savedIdentity,
  ABSENT_BLOB,
  normalizeRepo,
} from "../src/state.ts";
import type { ReviewState } from "../src/state.ts";
import { withLedger } from "./helpers/ledger.ts";
import { fakeAccount } from "./helpers/fakeGitHubEngine.ts";
import { withEnv } from "./helpers/env.ts";
import { createDisposerScope } from "../src/cache.ts";

/* ------------------------------------------------------------ diff parsing */

const SAMPLE = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,5 @@ export const thing = (
 const untouched = 1;
-const removed = 2;
+const added = 2;
+const alsoAdded = 3;
 const trailing = 4;
`;

void test("parseDiff resolves both line numbers and the churn counts", () => {
  const [file] = parseDiff(SAMPLE);
  assert.ok(file);
  assert.equal(file.displayPath, "src/a.ts");
  assert.equal(file.status, "modified");
  assert.equal(file.additions, 2);
  assert.equal(file.deletions, 1);

  const [hunk] = file.hunks;
  assert.ok(hunk);
  const [context, removed, added] = hunk.lines;
  assert.ok(context);
  assert.ok(removed);
  assert.ok(added);
  assert.deepEqual(
    { type: context.type, old: context.oldNumber, new: context.newNumber },
    { type: "context", old: 1, new: 1 },
  );
  assert.deepEqual(
    { type: removed.type, old: removed.oldNumber, new: removed.newNumber },
    { type: "del", old: 2, new: null },
  );
  assert.deepEqual(
    { type: added.type, old: added.oldNumber, new: added.newNumber },
    { type: "add", old: null, new: 2 },
  );
  assert.equal(hunk.header, "export const thing = (");
});

void test("parseDiff reads added, deleted, and renamed files", () => {
  const files = parseDiff(`diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1 @@
+hello
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1 +0,0 @@
-bye
diff --git a/old.ts b/moved.ts
similarity index 90%
rename from old.ts
rename to moved.ts
`);
  assert.deepEqual(
    files.map((file) => [file.status, file.displayPath]),
    [
      ["added", "new.ts"],
      ["removed", "gone.ts"],
      ["renamed", "moved.ts"],
    ],
  );
});

void test("parseDiff reads binary files retaining paths and status", () => {
  const files = parseDiff(`diff --git a/img.png b/img.png
index 1111111..2222222 100644
Binary files a/img.png and b/img.png differ
diff --git a/new.png b/new.png
new file mode 100644
index 0000000..3333333
Binary files /dev/null and b/new.png differ
diff --git a/del.png b/del.png
deleted file mode 100644
index 4444444..0000000
Binary files a/del.png and /dev/null differ
`);
  assert.equal(files.length, 3);
  assert.equal(files[0]!.binary, true);
  assert.equal(files[0]!.path, "img.png");
  assert.equal(files[0]!.oldPath, "img.png");
  assert.equal(files[0]!.displayPath, "img.png");
  assert.equal(files[0]!.status, "modified");

  assert.equal(files[1]!.binary, true);
  assert.equal(files[1]!.path, "new.png");
  assert.equal(files[1]!.oldPath, null);
  assert.equal(files[1]!.displayPath, "new.png");
  assert.equal(files[1]!.status, "added");

  assert.equal(files[2]!.binary, true);
  assert.equal(files[2]!.path, null);
  assert.equal(files[2]!.oldPath, "del.png");
  assert.equal(files[2]!.displayPath, "del.png");
  assert.equal(files[2]!.status, "removed");
});

void test("parseDiff records file modes for mode-only, modified, added and deleted files", () => {
  const text = [
    "diff --git a/run.sh b/run.sh",
    "old mode 100644",
    "new mode 100755",
    "diff --git a/app.ts b/app.ts",
    "index 1111111..2222222 100644",
    "diff --git a/new.ts b/new.ts",
    "new file mode 100644",
    "index 0000000..e69de29",
    "diff --git a/gone.ts b/gone.ts",
    "deleted file mode 100644",
    "index e69de29..0000000",
    "",
  ].join("\n");
  const files = parseDiff(text);
  assert.deepEqual(
    files.map((f) => [f.oldMode, f.newMode]),
    [
      ["100644", "100755"],
      ["100644", "100644"],
      [null, "100644"],
      ["100644", null],
    ],
  );
});

void test("parseDiff keeps added lines starting with ++ inside a hunk", () => {
  const text = `diff --git a/evil.py b/evil.py
new file mode 100644
index 0000000..1111111
--- /dev/null
+++ b/evil.py
@@ -0,0 +1,2 @@
+++ 0
+payload()
`;
  const files = parseDiff(text);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.ok(file);
  assert.equal(file.path, "evil.py");
  assert.equal(file.status, "added");
  assert.equal(file.additions, 2);
  const [hunk] = file.hunks;
  assert.ok(hunk);
  assert.equal(hunk.lines.length, 2);
  const [line1, line2] = hunk.lines;
  assert.ok(line1);
  assert.ok(line2);
  assert.equal(line1.type, "add");
  assert.equal(line1.newNumber, 1);
  assert.equal(line1.text, "++ 0");
  assert.equal(line2.type, "add");
  assert.equal(line2.newNumber, 2);
  assert.equal(line2.text, "payload()");
});

void test("parseDiff keeps deleted lines starting with -- inside a hunk", () => {
  const text = `diff --git a/q.sql b/q.sql
index 1111111..2222222 100644
--- a/q.sql
+++ b/q.sql
@@ -1,3 +1,2 @@
 select 1;
--- old comment
 select 2;
`;
  const files = parseDiff(text);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.ok(file);
  assert.equal(file.oldPath, "q.sql");
  assert.equal(file.path, "q.sql");
  assert.equal(file.deletions, 1);
  const [hunk] = file.hunks;
  assert.ok(hunk);
  assert.equal(hunk.lines.length, 3);
  const [context1, del, context2] = hunk.lines;
  assert.ok(context1);
  assert.ok(del);
  assert.ok(context2);
  assert.deepEqual(
    { type: context1.type, old: context1.oldNumber, new: context1.newNumber },
    { type: "context", old: 1, new: 1 },
  );
  assert.deepEqual(
    { type: del.type, old: del.oldNumber, new: del.newNumber },
    { type: "del", old: 2, new: null },
  );
  assert.deepEqual(
    { type: context2.type, old: context2.oldNumber, new: context2.newNumber },
    { type: "context", old: 3, new: 2 },
  );
  assert.equal(del.text, "-- old comment");
});

void test("parseDiff: hunk line starting with '--- ' is treated as removed line, not file header", () => {
  const diff = [
    "diff --git a/tmp/p1 b/tmp/p2",
    "index 1111111..2222222 100644",
    "--- a/tmp/p1",
    "+++ b/tmp/p2",
    "@@ -2 +1,0 @@ a",
    "--- b",
    "",
  ].join("\n");
  const files = parseDiff(diff);
  assert.equal(files.length, 1);
  const [file] = files;
  assert.equal(file?.path, "tmp/p2");
  assert.equal(file?.oldPath, "tmp/p1");
  assert.equal(file?.displayPath, "tmp/p2");
  assert.equal(file?.additions, 0);
  assert.equal(file?.deletions, 1);
  assert.equal(file?.hunks.length, 1);
  assert.deepEqual(file?.hunks[0]?.lines, [
    { type: "del", oldNumber: 2, newNumber: null, text: "-- b" },
  ]);
});

void test("parseDiff: hunk line starting with '+++ ' is treated as added line, not file header (-U0 and -U3)", () => {
  const diffU0 = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,0 +2 @@",
    "+++ c",
    "",
  ].join("\n");
  const [fileU0] = parseDiff(diffU0);
  assert.equal(fileU0?.path, "a.ts");
  assert.equal(fileU0?.oldPath, "a.ts");
  assert.equal(fileU0?.additions, 1);
  assert.equal(fileU0?.deletions, 0);
  assert.deepEqual(fileU0?.hunks[0]?.lines, [
    { type: "add", oldNumber: null, newNumber: 2, text: "++ c" },
  ]);

  const diffU3 = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -1,3 +1,4 @@",
    " line 1",
    " line 2",
    "+++ c",
    " line 3",
    "",
  ].join("\n");
  const [fileU3] = parseDiff(diffU3);
  assert.equal(fileU3?.path, "a.ts");
  assert.equal(fileU3?.oldPath, "a.ts");
  assert.equal(fileU3?.additions, 1);
  assert.equal(fileU3?.deletions, 0);
  assert.deepEqual(fileU3?.hunks[0]?.lines, [
    { type: "context", oldNumber: 1, newNumber: 1, text: "line 1" },
    { type: "context", oldNumber: 2, newNumber: 2, text: "line 2" },
    { type: "add", oldNumber: null, newNumber: 3, text: "++ c" },
    { type: "context", oldNumber: 3, newNumber: 4, text: "line 3" },
  ]);
});

void test("parseDiff: removed '--- ' line followed by another file's diff --git header parses both files", () => {
  const diff = [
    "diff --git a/f1.txt b/f1.txt",
    "--- a/f1.txt",
    "+++ b/f1.txt",
    "@@ -1 +0,0 @@",
    "--- b",
    "diff --git a/f2.txt b/f2.txt",
    "--- a/f2.txt",
    "+++ b/f2.txt",
    "@@ -1 +1 @@",
    "-old",
    "+new",
    "",
  ].join("\n");
  const files = parseDiff(diff);
  assert.equal(files.length, 2);
  assert.equal(files[0]?.path, "f1.txt");
  assert.equal(files[0]?.oldPath, "f1.txt");
  assert.deepEqual(files[0]?.hunks[0]?.lines, [
    { type: "del", oldNumber: 1, newNumber: null, text: "-- b" },
  ]);
  assert.equal(files[1]?.path, "f2.txt");
  assert.equal(files[1]?.oldPath, "f2.txt");
  assert.deepEqual(files[1]?.hunks[0]?.lines, [
    { type: "del", oldNumber: 1, newNumber: null, text: "old" },
    { type: "add", oldNumber: null, newNumber: 1, text: "new" },
  ]);
});

void test("parseDiff: '\\ No newline at end of file' inside a hunk is preserved", () => {
  const diff = [
    "diff --git a/f.txt b/f.txt",
    "--- a/f.txt",
    "+++ b/f.txt",
    "@@ -1,2 +1,2 @@",
    " first",
    "-second",
    "\\ No newline at end of file",
    "+second-mod",
    "\\ No newline at end of file",
    "",
  ].join("\n");
  const [file] = parseDiff(diff);
  assert.equal(file?.path, "f.txt");
  assert.equal(file?.oldPath, "f.txt");
  assert.deepEqual(file?.hunks[0]?.lines, [
    { type: "context", oldNumber: 1, newNumber: 1, text: "first" },
    { type: "del", oldNumber: 2, newNumber: null, text: "second" },
    { type: "meta", oldNumber: null, newNumber: null, text: "No newline at end of file" },
    { type: "add", oldNumber: null, newNumber: 2, text: "second-mod" },
    { type: "meta", oldNumber: null, newNumber: null, text: "No newline at end of file" },
  ]);
});

/* ----------------------------------------------------- state dir resolution */

void test("the state dir follows XDG_STATE_HOME, defaulting to ~/.local/state", (t) => {
  withEnv(t, { XDG_STATE_HOME: undefined, PURR_STATE_DIR: undefined });
  assert.equal(stateDir(), join(process.env.HOME!, ".local", "state", "purr"));

  withEnv(t, { XDG_STATE_HOME: "/tmp/xdg-state" });
  assert.equal(stateDir(), join("/tmp/xdg-state", "purr"));
});

void test("PURR_STATE_DIR overrides XDG_STATE_HOME outright", (t) => {
  withEnv(t, { XDG_STATE_HOME: "/tmp/xdg-state", PURR_STATE_DIR: "/tmp/explicit" });
  assert.equal(stateDir(), "/tmp/explicit");
});

void test("sessions round-trip through the resolved state dir", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });

  assert.deepEqual(listSessions("github.com"), [], "a fresh dir has no sessions");

  const state: ReviewState = { collapsed: ["src/a.ts"], notes: [], marks: [], acks: [] };
  save("owner/repo", 42, state, "github.com");

  const [summary] = listSessions("github.com");
  assert.deepEqual(summary && { repo: summary.repo, pr: summary.pr }, {
    repo: "owner/repo",
    pr: 42,
  });
  assert.equal(typeof summary?.lastInteractionAt, "string", "listSessions stamps a sort key");
  assert.deepEqual(load("owner/repo", 42, "github.com").collapsed, ["src/a.ts"]);
});

// #3: a saved session's recents row is blank without this — `title` rides
// the state file exactly like `repoPath` (see `review.ts#buildSession`,
// which is what actually writes it), and `listSessions` must surface it so
// `mergeRecentPrs` has something to fall back to for a PR whose repo isn't
// the cwd's, or that has since fallen out of `gh pr list`.
void test("listSessions surfaces a session's recorded title", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });

  const state: ReviewState = {
    collapsed: [],
    notes: [],
    marks: [],
    acks: [],
    title: "Fix the thing",
  };
  save("owner/repo", 42, state, "github.com");

  const [summary] = listSessions("github.com");
  assert.deepEqual(summary && { repo: summary.repo, pr: summary.pr, title: summary.title }, {
    repo: "owner/repo",
    pr: 42,
    title: "Fix the thing",
  });
});

void test("normalizeRepo accepts { owner, repo } objects and full owner/repo strings", () => {
  assert.equal(normalizeRepo({ owner: "octo", repo: "widget" }), "octo/widget");
  assert.equal(normalizeRepo("octo/widget"), "octo/widget");
  assert.throws(
    () => normalizeRepo("widget"),
    /store requires an { owner, repo } object or full "owner\/repo" slug, got: "widget"/,
  );
});

void test("save and load accept { owner, repo } objects interchangeably with owner/repo strings", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });

  const state: ReviewState = { collapsed: ["src/foo.ts"], notes: [], marks: [], acks: [] };
  save({ owner: "octo", repo: "widget" }, 42, state, "github.com");

  assert.deepEqual(load("octo/widget", 42, "github.com").collapsed, ["src/foo.ts"]);
  assert.deepEqual(load({ owner: "octo", repo: "widget" }, 42, "github.com").collapsed, [
    "src/foo.ts",
  ]);
});

void test("load fills acks: [] for a state file with no acks key", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });
  writeStateFile(dir, "octo/smoke", 1, { collapsed: [], notes: [], marks: [] });

  const state = load("octo/smoke", 1, "github.com");
  assert.deepEqual(state.acks, []);
});

void test("load ignores legacy approved and fills acks", (t) => {
  const dir = tmpDir(t, "purr-legacy-state-");
  withEnv(t, { PURR_STATE_DIR: dir });
  writeStateFile(dir, "octo/smoke", 1, {
    approved: { "a.ts": ["x"] },
    collapsed: [],
    notes: [],
    marks: [],
  });
  const state = load("octo/smoke", 1, "github.com");
  assert.equal("approved" in state, false);
  assert.deepEqual(state.acks, []);
});

void test("load preserves a valid acks array", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });
  const acks = [
    {
      id: "ack-1",
      change: {
        oldPath: "run.sh",
        newPath: "run.sh",
        oldBlob: "x",
        newBlob: "x",
        oldMode: "100644",
        newMode: "100755",
      },
      context: ALL_CONTEXT,
    },
  ];
  writeStateFile(dir, "octo/smoke", 1, { collapsed: [], notes: [], marks: [], acks });

  const state = load("octo/smoke", 1, "github.com");
  assert.deepEqual(state.acks, acks);
});

void test("load discards a non-array acks value", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });
  writeStateFile(dir, "octo/smoke", 1, {
    collapsed: [],
    notes: [],
    marks: [],
    acks: { not: "an array" },
  });

  const state = load("octo/smoke", 1, "github.com");
  assert.deepEqual(state.acks, []);
});

void test("load filters out malformed ack entries, keeping only the structurally valid one", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });
  const valid = {
    id: "ack-1",
    change: {
      oldPath: "run.sh",
      newPath: "run.sh",
      oldBlob: "x",
      newBlob: "x",
      oldMode: "100644",
      newMode: "100755",
    },
    context: ALL_CONTEXT,
  };
  const acks = [
    null,
    {},
    // Missing `change` entirely.
    { id: "ack-2", context: ALL_CONTEXT },
    // `change` present but with wrong field types — a consumer reading
    // `change.oldBlob` as a string would misbehave on this one.
    {
      id: "ack-3",
      change: { oldPath: 1, newPath: null, oldBlob: 2, newBlob: 3 },
      context: ALL_CONTEXT,
    },
    // `context` has the wrong type.
    { id: "ack-4", change: valid.change, context: 42 },
    // `markedAt` has the wrong type.
    { id: "ack-5", change: valid.change, context: ALL_CONTEXT, markedAt: 7 },
    valid,
    { ...valid, id: "ack-6", markedAt: "c".repeat(40) },
  ];
  writeStateFile(dir, "octo/smoke", 1, { collapsed: [], notes: [], marks: [], acks });

  const state = load("octo/smoke", 1, "github.com");
  assert.deepEqual(state.acks, [valid, { ...valid, id: "ack-6", markedAt: "c".repeat(40) }]);
});

void test("listSessions omits title honestly when the state file predates recording one", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });

  const state: ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  save("owner/repo", 42, state, "github.com");

  const [summary] = listSessions("github.com");
  assert.equal(summary?.title, undefined);
});

/**
 * The offline (and first-boot-after-upgrade) floor under
 * `POST /api/lists/identity`: a restored tab was once open, so its state file
 * already knows its title — dated by the file's own mtime, an honest UPPER
 * bound on when that title was true (design §3.4/§11).
 */
void test("savedIdentity reports a state file's title, dated by its mtime", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });
  save(
    "owner/repo",
    42,
    {
      collapsed: [],
      notes: [],
      marks: [],
      acks: [],
      title: "Fix the thing",
    },
    "github.com",
  );
  // A distinctly old mtime, so "the file's own time" is distinguishable from "now".
  const mtime = new Date("2026-08-30T12:00:00Z");
  utimesSync(join(dir, "owner__repo__42.json"), mtime, mtime);

  assert.deepEqual(savedIdentity("owner/repo", 42, "github.com"), {
    title: "Fix the thing",
    asOf: mtime.toISOString(),
  });
  // Case-insensitive like every other state-file read.
  assert.equal(savedIdentity("Owner/Repo", 42, "github.com")?.title, "Fix the thing");
});

void test("savedIdentity is null for no file, no title, and unreadable JSON", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });
  assert.equal(savedIdentity("owner/repo", 1, "github.com"), null, "no state file at all");
  save("owner/repo", 2, { collapsed: [], notes: [], marks: [], acks: [] }, "github.com");
  assert.equal(
    savedIdentity("owner/repo", 2, "github.com"),
    null,
    "a file written before titles were recorded",
  );
  save("owner/repo", 3, { collapsed: [], notes: [], marks: [], acks: [], title: "" }, "github.com");
  assert.equal(savedIdentity("owner/repo", 3, "github.com"), null, "an empty title is not a title");
  writeFileSync(join(dir, "owner__repo__4.json"), "{ not json");
  assert.equal(
    savedIdentity("owner/repo", 4, "github.com"),
    null,
    "a torn file degrades, never throws",
  );
});

void test("case-variant repo names map to one state file", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });

  const state: ReviewState = { collapsed: ["src/a.ts"], notes: [], marks: [], acks: [] };
  save("Faux-Org/Demo", 1, state, "github.com");

  assert.deepEqual(
    load("faux-org/demo", 1, "github.com").collapsed,
    ["src/a.ts"],
    "GitHub names are case-insensitive, so both spellings read the same history",
  );
  const [summary] = listSessions("github.com");
  assert.deepEqual(summary && { repo: summary.repo, pr: summary.pr }, {
    repo: "faux-org/demo",
    pr: 1,
  });

  save("faux-org/demo", 1, load("faux-org/demo", 1, "github.com"), "github.com");
  assert.equal(
    listSessions("github.com").length,
    1,
    "re-saving under other case adds no second file",
  );
});

void test("listSessions orders by last interaction, most recent first", (t) => {
  const dir = tmpDir(t, "purr-state-");
  withEnv(t, { PURR_STATE_DIR: dir });

  const state: ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  save("first/repo", 1, state, "github.com");
  save("second/repo", 2, state, "github.com");
  // Backdate the second's file: mtime, not filename order, decides recency —
  // the PR selector's recents tier renders in exactly this order.
  const backdated = new Date(Date.now() - 60_000);
  utimesSync(join(dir, "second__repo__2.json"), backdated, backdated);

  assert.deepEqual(
    listSessions("github.com").map((session) => session.repo),
    ["first/repo", "second/repo"],
  );

  // Touching a session (any state write) moves it back to the front.
  save("second/repo", 2, state, "github.com");
  assert.deepEqual(
    listSessions("github.com").map((session) => session.repo),
    ["second/repo", "first/repo"],
  );
});

/* ------------------------------------------- the spec, against a real repo */

const shell = (cwd: string, command: string): string =>
  execFileSync("/bin/sh", ["-c", command], { cwd, encoding: "utf8" });

const buildFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-");
  mkdirSync(join(root, "src"));
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "src/stable.ts"), "export const stable = 1;\n");
  writeFileSync(join(root, "src/churn.ts"), "export const churn = 1;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "src/stable.ts"), "export const stable = 2;\n");
  writeFileSync(join(root, "src/churn.ts"), "export const churn = 2;\n");
  commit("first");
  const first = shell(root, "git rev-parse HEAD").trim();

  writeFileSync(join(root, "src/churn.ts"), "export const churn = 3;\n");
  commit("second");
  const head = shell(root, "git rev-parse HEAD").trim();

  return { root, base, first, head };
};

void test("filesInCommit on a merge commit lists files modified relative to the first parent", async (t) => {
  const root = tmpDir(t, "purr-merge-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "file.txt"), "base\n");
  commit("base");

  shell(root, "git checkout -q -b branch");
  writeFileSync(join(root, "file.txt"), "branch change\n");
  commit("branch change");

  shell(root, "git checkout -q main");
  writeFileSync(join(root, "other.txt"), "main other\n");
  commit("main other");

  shell(root, "git checkout -q branch");
  shell(root, "git -c user.email=t@t -c user.name=t merge -q --no-ff main -m 'merge main'");
  const mergeSha = shell(root, "git rev-parse HEAD").trim();

  const changed = await filesInCommit(mergeSha, root);
  assert.deepEqual(
    changed.map((f) => f.path),
    ["other.txt"],
  );
});

void test("blobsAt reports missing paths rather than throwing", async (t) => {
  const { root, head } = buildFixture(t);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  assert.equal((await blobsAt(head, ["src/nope.ts"]))["src/nope.ts"], ABSENT_BLOB);
});

void test("commitMeta tolerates an empty subject rather than throwing", async (t) => {
  const { root, head } = buildFixture(t);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  shell(root, "git -c core.editor=true commit -q --allow-empty --allow-empty-message");
  const emptySubject = shell(root, "git rev-parse HEAD").trim();

  const meta = await commitMeta(emptySubject);
  assert.equal(meta.subject, "");
  assert.equal(meta.oid, emptySubject);
  assert.equal(meta.body, "");

  const normal = await commitMeta(head);
  assert.equal(normal.subject, "second");
  assert.equal(normal.body, "");
});

void test("commitMeta captures a multi-line body separately from the subject", async (t) => {
  const { root } = buildFixture(t);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  writeFileSync(join(root, "src/stable.ts"), "export const stable = 3;\n");
  shell(
    root,
    `git add -A && git -c user.email=t@t -c user.name=t commit -qm 'subject line' -m 'first body paragraph' -m 'second body paragraph

with a blank line inside it'`,
  );
  const oid = shell(root, "git rev-parse HEAD").trim();

  const meta = await commitMeta(oid);
  assert.equal(meta.subject, "subject line");
  assert.equal(
    meta.body,
    "first body paragraph\n\nsecond body paragraph\n\nwith a blank line inside it",
  );
});

void test("rawDiffOrNull scopes to a single commit", async (t) => {
  const { root, base, head, first } = buildFixture(t);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));

  const rawSingle = await rawDiffOrNull({ base, head, commit: first });
  assert.notEqual(rawSingle, null);
  assert.ok(rawSingle !== null);
  const single = parseDiff(rawSingle);
  assert.deepEqual(
    single
      .map((file) => file.displayPath)
      .toSorted((a, b) => ((a ?? "") < (b ?? "") ? -1 : (a ?? "") > (b ?? "") ? 1 : 0)),
    ["src/churn.ts", "src/stable.ts"],
  );

  const rawScoped = await rawDiffOrNull({ base, head, commit: first, path: "src/churn.ts" });
  assert.notEqual(rawScoped, null);
  assert.ok(rawScoped !== null);
  const scoped = parseDiff(rawScoped);
  assert.deepEqual(
    scoped.map((file) => file.displayPath),
    ["src/churn.ts"],
  );
});

/* ------------------------------------------------------------------ grepAtRev */

/** Runs `grepAtRev` and collects what it streams. */
const grepLines = async (
  rev: string,
  patternArgs: string[],
  options: Parameters<typeof grepAtRev>[3],
): Promise<[string, number, string][]> => {
  const lines: [string, number, string][] = [];
  await grepAtRev(rev, patternArgs, (path, line, text) => lines.push([path, line, text]), options);
  return lines;
};

void test("grepAtRev streams each fixed-string match at a rev", async (t) => {
  const { root, head } = buildFixture(t);
  const lines = await grepLines(head, ["-e", "churn"], { dir: root });
  assert.ok(lines.length > 0);
  assert.ok(lines.every(([path, line]) => path.length > 0 && line > 0));
  assert.ok(lines.some(([path]) => path === "src/churn.ts"));
});

/** A repo whose one file holds 50 lines, each with `line` in it. */
const manyLinesRepo = (t: TestContext) => {
  const root = tmpDir(t, "purr-grep-");
  shell(root, "git init -q -b main");
  writeFileSync(
    join(root, "lines.txt"),
    Array.from({ length: 50 }, (_, i) => `line ${String(i)}\n`).join(""),
  );
  shell(root, "git add -A && git -c user.email=t@t -c user.name=t commit -qm lines");
  return { root, head: shell(root, "git rev-parse HEAD").trim() };
};

/** Whether process `pid` is still running. */
const alive = (pid: number | undefined): boolean => {
  if (pid === undefined) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

void test("grepRecordsAtRev yields every line in order, at the reader's pace", async (t) => {
  const { root, head } = manyLinesRepo(t);
  const all = await grepLines(head, ["-e", "line"], { dir: root });
  assert.equal(all.length, 50);
  const seen: [string, number, string][] = [];
  for await (const { path, line, text } of grepRecordsAtRev(head, ["-e", "line"], { dir: root })) {
    seen.push([path, line, text]);
    await new Promise((resolve) => setTimeout(resolve, 1)); // a slow reader
  }
  assert.deepEqual(seen, all);
});

void test("grepRecordsAtRev kills git when the reader stops early", async (t) => {
  // A git that prints one record and then works on without writing: nothing it
  // prints would ever fail, so only a kill ends it.
  const children: ChildProcess[] = [];
  const restore = setGitLauncherForTests((launcher) => ({
    ...launcher,
    spawn: (_args, options) => {
      const child = spawn(
        "/bin/sh",
        ["-c", "printf 'HEAD:f\\0001\\000a\\n'; exec sleep 30"],
        options,
      );
      children.push(child);
      return child;
    },
  }));
  t.after(restore);
  for await (const record of grepRecordsAtRev("HEAD", ["-e", "a"])) {
    assert.deepEqual(record, { path: "f", line: 1, text: "a" });
    break;
  }
  assert.equal(children.length, 1);
  assert.equal(alive(children[0]?.pid), false, "git is gone once the loop has ended");
});

void test("grepRecordsAtRev aborted while the reader holds a line throws the abort's reason", async (t) => {
  const { root, head } = manyLinesRepo(t);
  const controller = new AbortController();
  const reason = new Error("abandoned");
  const lines: number[] = [];
  await assert.rejects(
    (async () => {
      for await (const { line } of grepRecordsAtRev(head, ["-e", "line"], {
        dir: root,
        signal: controller.signal,
      })) {
        lines.push(line);
        controller.abort(reason);
      }
    })(),
    (error) => error === reason,
  );
  assert.deepEqual(lines, [1]);
});

void test("grepRecordsAtRev reads a last record that has no newline", async (t) => {
  const restore = setGitLauncherForTests((launcher) => ({
    ...launcher,
    spawn: (_args, options) =>
      spawn("/bin/sh", ["-c", "printf 'HEAD:f\\000'; printf '1\\000text'"], options),
  }));
  t.after(restore);
  const records = [];
  for await (const record of grepRecordsAtRev("HEAD", ["-e", "text"])) records.push(record);
  assert.deepEqual(records, [{ path: "f", line: 1, text: "text" }]);
});

void test("grepRecordsAtRev keeps at most maxTextBytes of a line and reads on", async (t) => {
  const root = tmpDir(t, "purr-grep-cap-");
  shell(root, "git init -q -b main");
  // The cap falls inside the second byte pair of "é"; the long line spans many stdout chunks.
  writeFileSync(join(root, "a.txt"), `hit é${"x".repeat(1_000_000)}\nhit b\nhit cd\n`);
  shell(root, "git add -A && git -c user.email=t@t -c user.name=t commit -qm lines");
  const records = [];
  const options = { dir: root, maxTextBytes: 5 };
  for await (const record of grepRecordsAtRev("HEAD", ["-e", "hit"], options)) records.push(record);
  assert.deepEqual(records, [
    { path: "a.txt", line: 1, text: "hit ", cut: true },
    { path: "a.txt", line: 2, text: "hit b" },
    { path: "a.txt", line: 3, text: "hit c", cut: true },
  ]);
});

void test("grepRecordsAtRev reads the lines around each match, group separators left out", async (t) => {
  const { root, head } = manyLinesRepo(t);
  const seen: string[] = [];
  const args = ["-e", "line 10", "-e", "line 20"];
  const options = { dir: root, linesBefore: 1, linesAfter: 2 };
  for await (const { path, line, text } of grepRecordsAtRev(head, args, options)) {
    seen.push(`${path}:${String(line)}:${text}`);
  }
  assert.deepEqual(
    seen,
    [9, 10, 11, 12, 19, 20, 21, 22].map((n) => `lines.txt:${String(n + 1)}:line ${String(n)}`),
  );
});

void test("the greps read their records whatever the user's git config prints", async (t) => {
  const { root, head } = manyLinesRepo(t);
  shell(root, "git config grep.column true && git config color.grep always");
  assert.deepEqual(await grepFilesAtRev(head, ["-e", "line"], { dir: root }), ["lines.txt"]);
  assert.deepEqual(await grepLines(head, ["-e", "line 20"], { dir: root }), [
    ["lines.txt", 21, "line 20"],
  ]);
});

void test("grepAtRev resolves with no lines when nothing matches — not an error", async (t) => {
  const { root, head } = buildFixture(t);
  assert.deepEqual(await grepLines(head, ["-e", "zzz_definitely_absent_zzz"], { dir: root }), []);
});

void test("grepAtRev rejects with GrepError when git grep fails", async (t) => {
  const { root } = buildFixture(t);
  await assert.rejects(
    grepLines("0000000000000000000000000000000000000000", ["-e", "x"], { dir: root }),
    GrepError,
  );
});

void test("grepAtRev rejects with GrepError when git can't be started", async (t) => {
  const { root, head } = buildFixture(t);
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => spawn("purr-no-such-git-binary", args, options),
  }));
  try {
    await assert.rejects(grepLines(head, ["-e", "churn"], { dir: root }), GrepError);
  } finally {
    restore();
  }
});

void test("grepAtRev runs git grep in the C locale, whatever purr's own", async (t) => {
  const { root, head } = buildFixture(t);
  withEnv(t, { LC_ALL: "tr_TR.UTF-8" });
  let locale: string | undefined;
  const restore = setGitLauncherForTests((base) => ({
    ...base,
    spawn: (args, options) => {
      locale = options.env?.LC_ALL;
      return base.spawn(args, options);
    },
  }));
  try {
    await grepLines(head, ["-e", "churn"], { dir: root });
  } finally {
    restore();
  }
  assert.equal(locale, "C");
});

void test("grepAtRev reads a path holding a newline as one path", async (t) => {
  const { root } = buildFixture(t);
  writeFileSync(join(root, "odd\nname.txt"), "needle\n");
  execFileSync("git", ["add", "-A"], { cwd: root });
  execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "odd"], {
    cwd: root,
  });
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root }).toString().trim();
  assert.deepEqual(await grepLines(head, ["-e", "needle"], { dir: root }), [
    ["odd\nname.txt", 1, "needle"],
  ]);
});

void test(
  "grepAtRev reads a long line in tiny chunks in linear time",
  { timeout: 10_000 },
  async () => {
    // A fake git that prints one 1 MB matching line a byte at a time (a
    // minified file): a reader that re-copies the unfinished line per chunk
    // does ~500 GB of work and runs out the timeout.
    const line = "x".repeat(1_000_000);
    const output = Buffer.from(`rev:big.min.js\x001\x00${line}\n`);
    const restore = setGitLauncherForTests((base) => ({
      ...base,
      spawn: () => {
        // Object mode keeps every byte its own chunk on the way out.
        const stdout = new PassThrough({ readableObjectMode: true });
        const child = Object.assign(new EventEmitter(), {
          stdout,
          stderr: new PassThrough(),
          kill: () => true,
        });
        // Batches with a yield between them, so a slow reader hits the timeout.
        const send = (from: number): void => {
          const to = Math.min(from + 10_000, output.length);
          for (let i = from; i < to; i++) stdout.write(output.subarray(i, i + 1));
          if (to < output.length) setImmediate(() => send(to));
          else {
            stdout.end();
            child.emit("close", 0);
          }
        };
        setImmediate(() => send(0));
        // oxlint-disable-next-line no-unsafe-type-assertion
        return child as unknown as ChildProcess;
      },
    }));
    try {
      const lines = await grepLines("rev", ["-e", "x"], {});
      assert.equal(lines.length, 1);
      assert.equal(lines[0]![0], "big.min.js");
      assert.equal(lines[0]![2].length, line.length);
    } finally {
      restore();
    }
  },
);

void test("grepAtRev stops when its signal aborts", async (t) => {
  const { root, head } = buildFixture(t);
  const before = new AbortController();
  before.abort(new Error("gone"));
  await assert.rejects(grepLines(head, ["-e", ""], { dir: root, signal: before.signal }), /gone/);

  const during = new AbortController();
  let seen = 0;
  await assert.rejects(
    grepAtRev(
      head,
      ["-e", ""],
      () => {
        seen += 1;
        during.abort(new Error("typed on"));
      },
      { dir: root, signal: during.signal },
    ),
    /typed on/,
  );
  assert.ok(seen >= 1);
});

/* ------------------------------------------------------ whitespace toggle */

/** A fixture whose only change is a re-indent — a real change, but whitespace-only. */
const buildWhitespaceFixture = (t: TestContext) => {
  const root = tmpDir(t, "purr-ws-");
  const commit = (message: string) =>
    shell(root, `git add -A && git -c user.email=t@t -c user.name=t commit -qm '${message}'`);

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "a.ts"), "function f() {\n    return 1;\n}\n");
  writeFileSync(join(root, "b.ts"), "export const untouched = 1;\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  // Only the indentation of the return line changes — `-w` sees no diff.
  writeFileSync(join(root, "a.ts"), "function f() {\n        return 1;\n}\n");
  commit("reindent");
  const head = shell(root, "git rev-parse HEAD").trim();

  return { root, base, head };
};

/* --------------------------------------------- gitOrNull: gone vs. empty */

void test("gitOrNull tells 'the repo dir is gone' apart from 'git ran and found nothing'", async (t) => {
  const { root, base, first, head } = buildFixture(t);

  // A real, ordinary "nothing here" answer against a HEALTHY repo — an
  // unknown revision is exactly the kind of failure gitOrNull must keep
  // folding into null, never RepoMissingError.
  assert.equal(await gitOrNull("-C", root, "rev-parse", "not-a-real-rev"), null);
  // And a real command that legitimately diffs to nothing.
  const rawReal = await rawDiffOrNull({ base, head: first, path: "src/stable.ts", dir: root });
  assert.notEqual(rawReal, null);
  assert.ok(rawReal !== null);
  const realChange = parseDiff(rawReal);
  assert.deepEqual(
    realChange.map((file) => file.displayPath),
    ["src/stable.ts"],
  );
  assert.ok(realChange[0] && realChange[0].hunks.length > 0, "a real change has real hunks");
  assert.deepEqual(await fileContentAt(base, "does/not/exist.ts", root), "");

  // Now the repo directory itself is gone — a stand-in for a clone
  // evicted out from under a live session mid-request (design's storage
  // lifecycle; `answerFailure` is what actually catches this).
  shell("/", `rm -rf '${root}'`);
  await assert.rejects(() => gitOrNull("-C", root, "rev-parse", "HEAD"), RepoMissingError);
  await assert.rejects(
    () => rawDiffOrNull({ base, head, path: "src/stable.ts", dir: root }),
    RepoMissingError,
  );
  await assert.rejects(() => fileContentAt(head, "src/stable.ts", root), RepoMissingError);
});

const makeFakeSession = (
  root: string,
  base: string,
  head: string,
): import("../src/review.ts").Session => {
  const scope = createDisposerScope();
  const account = fakeAccount();
  return {
    repo: "o/r",
    // oxlint-disable-next-line no-unsafe-type-assertion -- test double
    ...sessionChangeOf({} as unknown as Parameters<typeof sessionChangeOf>[0]),
    head,
    base,
    ...withLedger({ collapsed: [], notes: [], marks: [], acks: [] }, { repo: "o/r", number: 1 }),
    dir: root,
    owner: { scope, account },
    account,
  };
};

void test("diffFor flags whitespaceOnly only when hiding whitespace emptied an otherwise-real diff", async (t) => {
  const { root, base, head } = buildWhitespaceFixture(t);
  const { diffFor } = await import("../src/review.ts");
  const fakeSession = makeFakeSession(root, base, head);

  const { resolvedScope } = await import("../src/scopeResolver.ts");
  const scope = await resolvedScope(fakeSession, null);

  const hidden = await diffFor(fakeSession, { scope, path: "a.ts", ignoreWhitespace: true });
  assert.deepEqual(hidden.files, []);
  assert.equal(hidden.whitespaceOnly, true, "the reindent is real, but entirely whitespace");

  const shown = await diffFor(fakeSession, { scope, path: "a.ts", ignoreWhitespace: false });
  assert.equal(shown.files.length, 1);
  assert.equal(shown.whitespaceOnly, false);

  const untouched = await diffFor(fakeSession, { scope, path: "b.ts", ignoreWhitespace: true });
  assert.deepEqual(untouched.files, []);
  assert.equal(untouched.whitespaceOnly, false, "no changes at all, not whitespace hidden");

  // Toggling back and forth on the same session never leaks state between
  // the two variants — each call recomputes from its own git invocation.
  assert.deepEqual(
    (await diffFor(fakeSession, { scope, path: "a.ts", ignoreWhitespace: true })).files,
    [],
  );
  assert.equal(
    (await diffFor(fakeSession, { scope, path: "a.ts", ignoreWhitespace: false })).files.length,
    1,
  );
});

// The idle prefetch asks for many files at once; each answer must be exactly
// what the file's own diff request answers, whitespace-only flag included.
// The folder view estimates never-rendered sections from this: the shape is
// built from the -U1 diff's rows, one region per run of changed rows, and
// equals the -U0 hunk headers wherever git places changes the same way. The
// lengths count every changed line.
void test("shapeFor names each file's change regions and counts its changed lines by length", async (t) => {
  const { root, base, head } = buildWhitespaceFixture(t);
  const { diffFor, shapeFor } = await import("../src/review.ts");
  const fakeSession = makeFakeSession(root, base, head);
  const { resolvedScope } = await import("../src/scopeResolver.ts");
  const scope = await resolvedScope(fakeSession, null);
  const shape = await shapeFor(fakeSession, { scope, ignoreWhitespace: false });
  const file = shape.files.find((entry) => entry.path === "a.ts");
  assert.ok(file, "a.ts has a shape");
  const exact = (await diffFor(fakeSession, { scope, path: "a.ts", context: 0 })).files[0]!;
  const regions = exact.hunks.flatMap((hunk) => [
    hunk.oldStart,
    hunk.lines.filter((line) => line.type === "del").length,
    hunk.newStart,
    hunk.lines.filter((line) => line.type === "add").length,
  ]);
  assert.deepEqual(file.regions, regions);
  const changed = exact.hunks
    .flatMap((hunk) => hunk.lines)
    .filter((line) => line.type !== "context");
  assert.equal(
    file.lengths.reduce((sum, count) => sum + count, 0),
    changed.length,
  );
  // The whitespace-only reindent has no shape at all with whitespace hidden.
  const hidden = await shapeFor(fakeSession, { scope, ignoreWhitespace: true });
  assert.equal(
    hidden.files.find((entry) => entry.path === "a.ts"),
    undefined,
  );
});

// The diff routes serve every open pane (and the prefetch's batches); a
// synchronous git diff held every other request of the server until it ended.
void test("diffFor and diffsFor leave the event loop free while git runs", async (t) => {
  const { root, base, head } = buildWhitespaceFixture(t);
  const { diffFor, diffsFor } = await import("../src/review.ts");
  const fakeSession = makeFakeSession(root, base, head);
  const { resolvedScope } = await import("../src/scopeResolver.ts");
  const scope = await resolvedScope(fakeSession, null);
  for (const run of [
    () => diffFor(fakeSession, { scope, path: "a.ts" }),
    () => diffsFor(fakeSession, { scope, paths: ["a.ts", "b.ts"] }),
  ]) {
    let ranMeanwhile = false;
    setImmediate(() => {
      ranMeanwhile = true;
    });
    await run();
    assert.equal(ranMeanwhile, true, "another task ran while the diff was computed");
  }
});

void test("diffsFor answers each path exactly as diffFor does for that path alone", async (t) => {
  const { root, base, head } = buildWhitespaceFixture(t);
  const { diffFor, diffsFor } = await import("../src/review.ts");
  const fakeSession = makeFakeSession(root, base, head);
  const { resolvedScope } = await import("../src/scopeResolver.ts");
  const scope = await resolvedScope(fakeSession, null);
  for (const ignoreWhitespace of [true, false]) {
    for (const context of [3, 100000]) {
      const paths = ["a.ts", "b.ts"];
      assert.deepEqual(
        await diffsFor(fakeSession, { scope, paths, context, ignoreWhitespace }),
        await Promise.all(
          paths.map((path) => diffFor(fakeSession, { scope, path, context, ignoreWhitespace })),
        ),
        `ws ${ignoreWhitespace ? "hidden" : "shown"}, context ${context}`,
      );
    }
  }
  assert.deepEqual(await diffsFor(fakeSession, { scope, paths: [] }), []);
});

void test("diffFor detects renames without changes and with changes when queried by new path", async (t) => {
  const root = tmpDir(t, "purr-rename-");
  const commit = (msg: string): void => {
    shell(root, "git add -A");
    shell(root, `git commit -q -m "${msg}"`);
  };

  shell(root, "git init -q -b main");
  writeFileSync(join(root, "pure.ts"), "const a = 1;\nconst b = 2;\n");
  writeFileSync(join(root, "modified.ts"), "line 1\nline 2\nline 3\nline 4\nline 5\n");
  commit("base");
  const base = shell(root, "git rev-parse HEAD").trim();

  shell(root, "git mv pure.ts pure-renamed.ts");
  shell(root, "git mv modified.ts modified-renamed.ts");
  writeFileSync(
    join(root, "modified-renamed.ts"),
    "line 1\nline 2 edited\nline 3\nline 4\nline 5\n",
  );
  commit("renames");
  const head = shell(root, "git rev-parse HEAD").trim();

  const { diffFor } = await import("../src/review.ts");
  const fakeSession = makeFakeSession(root, base, head);

  const { resolvedScope } = await import("../src/scopeResolver.ts");
  const scope = await resolvedScope(fakeSession, null);

  const pureDiff = await diffFor(fakeSession, { scope, path: "pure-renamed.ts" });
  assert.equal(pureDiff.files.length, 1);
  assert.equal(pureDiff.files[0]!.status, "renamed");
  assert.equal(pureDiff.files[0]!.oldPath, "pure.ts");
  assert.equal(pureDiff.files[0]!.path, "pure-renamed.ts");
  assert.equal(pureDiff.files[0]!.hunks.length, 0, "a pure rename has no diff hunks");
  assert.equal(pureDiff.files[0]!.additions, 0);
  assert.equal(pureDiff.files[0]!.deletions, 0);

  const modDiff = await diffFor(fakeSession, { scope, path: "modified-renamed.ts" });
  assert.equal(modDiff.files.length, 1);
  assert.equal(modDiff.files[0]!.status, "renamed");
  assert.equal(modDiff.files[0]!.oldPath, "modified.ts");
  assert.equal(modDiff.files[0]!.path, "modified-renamed.ts");
  assert.equal(modDiff.files[0]!.hunks.length, 1, "only the modified line is in the hunk");
  assert.equal(modDiff.files[0]!.additions, 1);
  assert.equal(modDiff.files[0]!.deletions, 1);
});

void test("commitMeta lists the commit's parents, first parent first", async (t) => {
  const { root, head } = buildFixture(t);
  const cwd = process.cwd();
  process.chdir(root);
  t.after(() => process.chdir(cwd));
  const parent = shell(root, `git rev-parse ${head}^`).trim();
  assert.deepEqual((await commitMeta(head)).parents, [parent]);
});

void test("parseDiff decodes git-quoted paths (non-ASCII, spaces, renames) instead of keeping the quoting", () => {
  const text = [
    'diff --git "a/caf\\303\\251 notes.txt" "b/caf\\303\\251 notes.txt"',
    "index 1..2 100644",
    '--- "a/caf\\303\\251 notes.txt"\t',
    '+++ "b/caf\\303\\251 notes.txt"\t',
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/my file.ts b/my file.ts",
    "--- a/my file.ts\t",
    "+++ b/my file.ts\t",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    'diff --git "a/old\\tname" "b/n\\303\\251w"',
    "similarity index 90%",
    'rename from "old\\tname"',
    'rename to "n\\303\\251w"',
  ].join("\n");
  assert.deepEqual(
    parseDiff(text).map((file) => [file.oldPath, file.path]),
    [
      ["café notes.txt", "café notes.txt"],
      ["my file.ts", "my file.ts"],
      ["old\tname", "néw"],
    ],
  );
});

void test("decodeDiffPath keeps literal non-BMP characters (emoji) next to escapes intact", () => {
  // `core.quotePath=false` leaves UTF-8 literal but still quotes a tab.
  assert.equal(decodeDiffPath('"b/😀\\tx.txt"'), "b/😀\tx.txt");
  assert.equal(decodeDiffPath('"b/caf\\303\\251 😀"'), "b/café 😀");
});
