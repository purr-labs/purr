// The changed-since-review signal (spec §5): a reviewed line a later push
// took away stands out until the change that did it is reviewed, in any
// view and in any order. It never fires for code nobody reviewed, code the
// base absorbed, a push that put the reviewed code back, or a review a
// force-push stranded.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

import type { ChangedSinceReviewEntry, Mark, ReviewSummary, WhitespaceMode } from "@purr/api-types";
import { commitTree, type Commit } from "./helpers/reviewScenario.ts";
import { flakyBlobRead, flakyCatFile, flakyGit } from "./helpers/flakyGit.ts";
import { initRepo, sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { changedSinceReview, ensureSignalScopes } from "../src/changedSinceReview.ts";
import { scopeCoverage } from "../src/coverage.ts";
import { sessionIncarnations } from "../src/incarnations.ts";
import { headShape, headView, summary, warmMergeCommits, type Session } from "../src/review.ts";
import { ensureScope } from "../src/scopeResolver.ts";
import { parseScope } from "@purr/scope";
import { applyReviewWrite, undoReviewWrite } from "../src/reviewWrites.ts";
import { resetForTests as resetUndo } from "../src/reviewUndo.ts";
import type { ReviewState } from "../src/state.ts";
import { setWhitespaceMode } from "../src/whitespaceMode.ts";

const git = (root: string, ...args: string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();

interface Pr {
  root: string;
  state: ReviewState;
  /** Commits `files` on the checked-out branch (or detached HEAD); returns the oid. */
  commit: (files: Commit, message?: string) => string;
  /** The PR from `oids[0]` (its base) to the last oid, over the shared review state. */
  at: (oids: string[]) => Session;
  /** `at`, with every merge commit's scope resolved, as a session build does. */
  atResolved: (oids: string[]) => Promise<Session>;
  /** A file check in `scope` ("head", a commit oid, or `since:<oid>`). */
  check: (s: Session, path: string, scope?: string) => Promise<void>;
}

/** A PR repo whose review state saves under a throwaway directory. */
const setup = (t: TestContext, prefix: string): Pr => {
  resetUndo();
  const root = initRepo(t, prefix);
  const prev = process.env.PURR_STATE_DIR;
  process.env.PURR_STATE_DIR = tmpDir(t, `${prefix}state-`);
  t.after(() => {
    if (prev === undefined) delete process.env.PURR_STATE_DIR;
    else process.env.PURR_STATE_DIR = prev;
  });
  const state: ReviewState = { collapsed: [], notes: [], marks: [], acks: [] };
  return {
    root,
    state,
    commit: (files, message = "c") => commitTree(root, files, message),
    at: (oids) => sessionFor(root, oids, state),
    atResolved: async (oids) => {
      const s = sessionFor(root, oids, state);
      await warmMergeCommits(s);
      return s;
    },
    check: async (s, path, scope = "head") => {
      await applyReviewWrite(s, {
        scope,
        expectedHead: scope === "head" || scope.startsWith("since:") ? s.head : scope,
        changes: [],
        files: [{ path, reviewed: true }],
        mode: "shown",
      });
    },
  };
};

/** Resolves `scope` as the write route does before its handler runs. */
const resolve = async (s: Session, scope: string): Promise<void> => {
  const parsed = parseScope(scope);
  if (parsed && parsed.kind !== "head") await ensureScope(s, parsed);
};

/** The signal as a request reads it: its since scopes resolved first (`ensureSignalScopes`). */
const signalOf = async (s: Session): Promise<ReturnType<typeof changedSinceReview>> => {
  await ensureSignalScopes(s);
  return changedSinceReview(s);
};

const left = (start: number, end = start) => ({ side: "LEFT" as const, start, end });
const right = (start: number, end = start) => ({ side: "RIGHT" as const, start, end });

/** A summary's progress numbers, without the signal's entries. */
const progressOf = ({
  total,
  reviewed,
  remaining,
  size,
  sizeExcludingGenerated,
}: ReviewSummary) => ({ total, reviewed, remaining, size, sizeExcludingGenerated });

/**
 * f's reviewed X (added in `a`, checked in All changes at `a`) is gone at
 * `b`; its reviewed Y stands. The PR from `base` to `b`, and `a`.
 */
const goneFixture = async (
  t: TestContext,
  prefix: string,
): Promise<{ pr: Pr; s: Session; a: string; b: string }> => {
  const pr = setup(t, prefix);
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\nY\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\nY\n" });
  return { pr, s: pr.at([base, a, b]), a, b };
};

void test("an item whose blob git cannot read raises nothing, and the next call asks again", async (t) => {
  const pr = setup(t, "purr-csr-unreadable-");
  const base = pr.commit({ f: "1\n2\n", h: "1\nD\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\n", h: "1\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  await pr.check(pr.at([base, a]), "h");
  // f's reviewed line goes with the file; h's reviewed deletion comes back.
  const b = pr.commit({ f: null, h: "1\nD\n2\n" });
  const s = pr.at([base, a, b]);
  // Lookups answer; only the blob contents fail.
  const gits = flakyBlobRead(t);
  gits.fail();
  assert.deepEqual((await changedSinceReview(s)).entries, []);
  gits.heal();
  assert.deepEqual(
    (await changedSinceReview(s)).entries.map((e) => e.path),
    ["f", "h"],
  );
});

void test("a review write reruns the signal without asking git again", async (t) => {
  const pr = setup(t, "purr-csr-warm-");
  const base = pr.commit({ f: "1\n2\n", h: "1\nD\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\n", h: "1\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  await pr.check(pr.at([base, a]), "h");
  // f's reviewed line goes; h's reviewed deletion comes back.
  const b = pr.commit({ f: "1\n2\n", h: "1\nD\n2\n" });
  const s = pr.at([base, a, b]);
  assert.deepEqual(
    (await changedSinceReview(s)).entries.map((e) => e.path),
    ["f", "h"],
  );
  // Every review write replaces the marks array, which misses the signal's
  // memo; the blobs it read are the same blobs, so the rerun stays off git.
  s.state.marks = [...s.state.marks];
  const gits = flakyCatFile(t);
  const before = gits.calls();
  assert.deepEqual(
    (await changedSinceReview(s)).entries.map((e) => e.path),
    ["f", "h"],
  );
  assert.equal(gits.calls(), before);
});

void test("when the merge base cannot be found, a rewrite raises nothing, other items stand, and the next call asks again", async (t) => {
  const pr = setup(t, "purr-csr-no-merge-base-");
  const oldBase = pr.commit({ f: "1\nL\n3\n", g: "1\n2\n", "other.txt": "o\n" }, "base");
  const a = pr.commit({ f: "1\n3\n", g: "1\nX\n2\n" });
  await pr.check(pr.at([oldBase, a]), "f");
  await pr.check(pr.at([oldBase, a]), "g");
  git(pr.root, "checkout", "-q", "--detach", oldBase);
  const newBase = pr.commit({ f: "1\nL2\n3\n" }, "base moves");
  // The merge took the base's side: f's rewrite comes back, g's added line goes.
  const m = git(pr.root, "commit-tree", `${newBase}^{tree}`, "-p", a, "-p", newBase, "-m", "merge");
  const s = await pr.atResolved([newBase, a, m]);
  await headShape(s);
  await sessionIncarnations(s);
  const gits = flakyGit(t, "merge-base");
  gits.fail();
  assert.deepEqual(
    (await changedSinceReview(s)).entries.map((e) => e.path),
    ["g"],
  );
  gits.heal();
  assert.deepEqual(
    (await changedSinceReview(s)).entries.map((e) => e.path),
    ["f", "g"],
  );
});

void test("a file with a reviewed line a later push took away is not reviewed, and progress counts the line", async (t) => {
  const { s, a } = await goneFixture(t, "purr-csr-cov-gone-");

  assert.deepEqual((await scopeCoverage(s, undefined, "shown")).get("f"), {
    path: "f",
    covered: 1,
    total: 1,
    outstanding: 1,
    reviewed: false,
  });
  const view = (await headView(s, "shown")).find((f) => f.path === "f");
  assert.equal(view?.reviewed, false);
  assert.deepEqual(view?.coverage, {
    covered: 1,
    total: 1,
    outstanding: 1,
  });
  const before = await summary(s, "shown");
  assert.deepEqual(progressOf(before), {
    total: 1,
    reviewed: 0,
    remaining: 1,
    size: { total: 2, reviewed: 1 },
    sizeExcludingGenerated: { total: 2, reviewed: 1 },
  });
  assert.equal(before.changedSinceReview.length, 1);
  assert.equal(before.unplacedReviews, 0);

  // Reviewing the push that took X away clears it: f is reviewed in All
  // changes again, and every payload the write returns says so.
  await resolve(s, `since:${a}`);
  const { response, headChanges } = await applyReviewWrite(s, {
    scope: `since:${a}`,
    expectedHead: s.head,
    changes: [],
    files: [{ path: "f", reviewed: true }],
    mode: "shown",
  });
  assert.deepEqual(
    response.views.find((v) => v.scope === "head"),
    { scope: "head", path: "f", reviewed: true, coverage: { covered: 1, total: 1 } },
  );
  assert.deepEqual(response.files[0]?.headCoverage, { covered: 1, total: 1 });
  assert.deepEqual(headChanges, [{ path: "f", reviewed: true }]);
  assert.deepEqual(progressOf(response.summary), {
    total: 1,
    reviewed: 1,
    remaining: 0,
    size: { total: 1, reviewed: 1 },
    sizeExcludingGenerated: { total: 1, reviewed: 1 },
  });
  assert.deepEqual(response.summary.changedSinceReview, []);

  // Undoing that review brings the item back, and GitHub Viewed follows.
  const undone = await undoReviewWrite(s, response.transactionId, "shown");
  assert.equal(undone.undone, true);
  assert.deepEqual(undone.headChanges, [{ path: "f", reviewed: false }]);
  assert.equal((await summary(s, "shown")).changedSinceReview.length, 1);
});

void test("a file All changes no longer lists stays pending in progress until what the push took away is reviewed", async (t) => {
  // The push put f back to the base: All changes lists nothing.
  const reverted = setup(t, "purr-csr-cov-revert-");
  const base = reverted.commit({ f: "1\n2\n" }, "base");
  const a = reverted.commit({ f: "1\nX\n2\nY\n" });
  await reverted.check(reverted.at([base, a]), "f");
  const b = reverted.commit({ f: "1\n2\n" });
  const s = reverted.at([base, a, b]);
  assert.deepEqual((await headShape(s)).files, []);
  assert.deepEqual(progressOf(await summary(s, "shown")), {
    total: 1,
    reviewed: 0,
    remaining: 1,
    size: { total: 2, reviewed: 0 },
    sizeExcludingGenerated: { total: 2, reviewed: 0 },
  });
  await resolve(s, `since:${a}`);
  await reverted.check(s, "f", `since:${a}`);
  const cleared = await summary(s, "shown");
  assert.deepEqual(progressOf(cleared), {
    total: 0,
    reviewed: 0,
    remaining: 0,
    size: { total: 0, reviewed: 0 },
    sizeExcludingGenerated: { total: 0, reviewed: 0 },
  });
  assert.deepEqual(cleared.changedSinceReview, []);

  // The PR added new.ts, it was reviewed, and a later push removed it again.
  const added = setup(t, "purr-csr-cov-added-removed-");
  const base2 = added.commit({ keep: "k\n" }, "base");
  const a2 = added.commit({ "new.ts": "x\ny\n" });
  await added.check(added.at([base2, a2]), "new.ts");
  const b2 = added.commit({ "new.ts": null });
  const gone = await summary(added.at([base2, a2, b2]), "shown");
  assert.deepEqual(progressOf(gone), {
    total: 1,
    reviewed: 0,
    remaining: 1,
    size: { total: 2, reviewed: 0 },
    sizeExcludingGenerated: { total: 2, reviewed: 0 },
  });
  assert.deepEqual(
    gone.changedSinceReview.map((e) => [e.status, e.headPath]),
    [["removed", null]],
  );
});

void test("a generated file's lines that stand out count toward size progress, not toward the size without generated files", async (t) => {
  // A path no built-in pattern matches: only `.gitattributes` makes it generated.
  const attrs = { ".gitattributes": "out.js linguist-generated\n" };
  // Listed in All changes: judged by the head's generated flag.
  const listed = setup(t, "purr-csr-cov-gen-listed-");
  const base = listed.commit({ ...attrs, "out.js": "1\n2\n" }, "base");
  const a = listed.commit({ "out.js": "1\nX\n2\nY\n" });
  await listed.check(listed.at([base, a]), "out.js");
  const b = listed.commit({ "out.js": "1\n2\nY\n" });
  const inHead = await summary(listed.at([base, a, b]), "shown");
  assert.deepEqual(inHead.size, { total: 2, reviewed: 1 });
  assert.deepEqual(inHead.sizeExcludingGenerated, { total: 0, reviewed: 0 });

  // Not listed (put back to the base): judged by head's attributes for its path.
  const unlisted = setup(t, "purr-csr-cov-gen-unlisted-");
  const base2 = unlisted.commit({ ...attrs, "out.js": "1\n2\n" }, "base");
  const a2 = unlisted.commit({ "out.js": "1\nX\n2\nY\n" });
  await unlisted.check(unlisted.at([base2, a2]), "out.js");
  const b2 = unlisted.commit({ "out.js": "1\n2\n" });
  const notInHead = await summary(unlisted.at([base2, a2, b2]), "shown");
  assert.equal(notInHead.total, 1);
  assert.deepEqual(notInHead.size, { total: 2, reviewed: 0 });
  assert.deepEqual(notInHead.sizeExcludingGenerated, { total: 0, reviewed: 0 });
});

void test("only All changes carries what stands out: commit and since views keep their own verdicts", async (t) => {
  const { s, a } = await goneFixture(t, "purr-csr-cov-views-");
  assert.deepEqual((await scopeCoverage(s, { kind: "commit", oid: a }, "shown")).get("f"), {
    path: "f",
    covered: 2,
    total: 2,
    outstanding: 0,
    reviewed: true,
  });
  await resolve(s, `since:${a}`);
  assert.equal((await scopeCoverage(s, `since:${a}`, "shown")).get("f")?.outstanding, 0);
});

void test("coverage asks for the signal again after git only half answered it", async (t) => {
  const { s } = await goneFixture(t, "purr-csr-cov-retry-");
  // Lookups answer; only the blob contents fail.
  const gits = flakyBlobRead(t);
  gits.fail();
  assert.equal((await scopeCoverage(s, undefined, "shown")).get("f")?.outstanding ?? 0, 0);
  gits.heal();
  assert.deepEqual((await scopeCoverage(s, undefined, "shown")).get("f"), {
    path: "f",
    covered: 1,
    total: 1,
    outstanding: 1,
    reviewed: false,
  });
});

void test("a review that matches no file of the PR counts as unplaced, not as changed since review", async (t) => {
  const { s } = await goneFixture(t, "purr-csr-cov-unplaced-");
  const bogus: Mark = {
    id: "bogus",
    newBlob: "1".repeat(40),
    oldBlob: "2".repeat(40),
    newRange: [1, 1],
    oldRange: null,
    markedAt: "3".repeat(40),
    path: "f",
  };
  s.state.marks = [...s.state.marks, bogus];
  const result = await summary(s, "shown");
  assert.equal(result.unplacedReviews, 1);
  assert.deepEqual(
    result.changedSinceReview.map((e) => e.path),
    ["f"],
  );
});

void test("an unresolved replayed since scope leaves its group to navigation, and the answer is not kept", async (t) => {
  const pr = setup(t, "purr-csr-p1-unresolved-");
  const root = pr.root;
  const base0 = pr.commit({ f: "line 1\nline 2\n" }, "base");
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const a = pr.commit({ f: "line 1\nreviewed block 1\nreviewed block 2\nline 2\n" }, "a");
  await pr.check(pr.at([base0, a]), "f");
  git(root, "checkout", "-q", "main");
  const pad = Array.from({ length: 100 }, (_, i) => `pad ${i + 1}\n`).join("");
  const mainHead = pr.commit({ f: `${pad}line 1\nline 2\n` }, "main inserts 100 lines");
  git(root, "checkout", "-q", "pr");
  git(
    root,
    "-c",
    "user.name=tester",
    "-c",
    "user.email=tester@example.com",
    "merge",
    "-q",
    "--no-edit",
    "main",
  );
  const mergeOid = git(root, "rev-parse", "HEAD");
  const b = pr.commit({ f: `${pad}line 1\nline 2\n` }, "b removes block");
  const s = await pr.atResolved([mainHead, a, mergeOid, b]);

  // Not resolved yet: never the unreplayed R's numbers, only navigation.
  const before = (await changedSinceReview(s)).entries[0]?.groups[0];
  assert.deepEqual([before?.viewPath, before?.viewRows], [null, []]);

  // Resolved as a request does: the same session now maps into the replayed view.
  await ensureSignalScopes(s);
  const after = (await changedSinceReview(s)).entries[0]?.groups[0];
  assert.deepEqual([after?.viewPath, after?.viewRows], ["f", [left(102, 103)]]);
});

void test("spec §0 (a): main inserts 100 lines above a reviewed block and is merged, then push removes the block: notice snippet is removed block and Mark reviewed clears item", async (t) => {
  const pr = setup(t, "purr-csr-p1-a-");
  const root = pr.root;
  const base0 = pr.commit({ f: "line 1\nline 2\n" }, "base");
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const a = pr.commit({ f: "line 1\nreviewed block 1\nreviewed block 2\nline 2\n" }, "a");
  await pr.check(pr.at([base0, a]), "f");

  git(root, "checkout", "-q", "main");
  const pad = Array.from({ length: 100 }, (_, i) => `pad ${i + 1}\n`).join("");
  const mainHead = pr.commit({ f: `${pad}line 1\nline 2\n` }, "main inserts 100 lines");

  git(root, "checkout", "-q", "pr");
  git(
    root,
    "-c",
    "user.name=tester",
    "-c",
    "user.email=tester@example.com",
    "merge",
    "-q",
    "--no-edit",
    "main",
  );
  const mergeOid = git(root, "rev-parse", "HEAD");

  const b = pr.commit({ f: `${pad}line 1\nline 2\n` }, "b removes block");

  const s = await pr.atResolved([mainHead, a, mergeOid, b]);
  const resolved = await ensureScope(s, { kind: "since", oid: a });
  assert.equal(resolved.baseline, "replayed");

  const result = await changedSinceReview(s);
  assert.deepEqual(result.entries, [
    {
      path: "f",
      headPath: null,
      status: "changed",
      lines: 2,
      groups: [
        {
          since: `since:${a}`,
          path: "f",
          viewPath: "f",
          rows: [left(2, 3)],
          viewRows: [left(102, 103)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);

  // Server integration test for P2: pinning resolved.left succeeds; pinning a throws stale
  await assert.rejects(
    () =>
      applyReviewWrite(s, {
        scope: `since:${a}`,
        expectedBase: a,
        expectedHead: s.head,
        changes: [],
        files: [{ path: "f", reviewed: true }],
        mode: "shown",
      }),
    /stale revisions/,
  );

  await applyReviewWrite(s, {
    scope: `since:${a}`,
    expectedBase: resolved.left,
    expectedHead: s.head,
    changes: [],
    files: [{ path: "f", reviewed: true }],
    mode: "shown",
  });
  assert.deepEqual((await changedSinceReview(s)).entries, []);
});

void test("spec §0 (a2): one group holding both gone LEFT rows and undone RIGHT rows after replay: LEFT rows mapped, RIGHT rows unchanged", async (t) => {
  const pr = setup(t, "purr-csr-p1-a2-");
  const root = pr.root;
  const base0 = pr.commit({ f: "line 1\ndeleted at a\nline 2\n" }, "base");
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const a = pr.commit({ f: "line 1\nadded at a\nline 2\n" }, "a");
  await pr.check(pr.at([base0, a]), "f");

  git(root, "checkout", "-q", "main");
  const pad = Array.from({ length: 100 }, (_, i) => `pad ${i + 1}\n`).join("");
  const mainHead = pr.commit(
    { f: `${pad}line 1\ndeleted at a\nline 2\n` },
    "main inserts 100 lines",
  );

  git(root, "checkout", "-q", "pr");
  git(
    root,
    "-c",
    "user.name=tester",
    "-c",
    "user.email=tester@example.com",
    "merge",
    "-q",
    "--no-edit",
    "main",
  );
  const mergeOid = git(root, "rev-parse", "HEAD");

  const b = pr.commit({ f: `${pad}line 1\ndeleted at a\nline 2\n` }, "b reverts to base text");

  const s = pr.at([mainHead, a, mergeOid, b]);
  const resolved = await ensureScope(s, { kind: "since", oid: a });
  assert.equal(resolved.baseline, "replayed");

  const result = await changedSinceReview(s);
  assert.deepEqual(result.entries, [
    {
      path: "f",
      headPath: null,
      status: "changed",
      lines: 2,
      groups: [
        {
          since: `since:${a}`,
          path: "f",
          viewPath: "f",
          rows: [left(2), right(102)],
          viewRows: [left(102), right(102)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
});

void test("spec §0 (b): main renames file a->c while file survives at head", async (t) => {
  const pr = setup(t, "purr-csr-p1-b-");
  const root = pr.root;
  const baseContent = Array.from({ length: 150 }, (_, i) => `line ${i + 1}\n`).join("");
  const base0 = pr.commit({ "a.ts": baseContent }, "base");
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const aContent = baseContent.replace(
    "line 50\n",
    "line 50\nreviewed block 1\nreviewed block 2\n",
  );
  const a = pr.commit({ "a.ts": aContent }, "a");
  await pr.check(pr.at([base0, a]), "a.ts");

  git(root, "checkout", "-q", "main");
  const pad = Array.from({ length: 100 }, (_, i) => `pad ${i + 1}\n`).join("");
  const mainHead = pr.commit(
    { "a.ts": null, "c.ts": `${pad}${baseContent}` },
    "main renames to c.ts and inserts 100 lines",
  );

  git(root, "checkout", "-q", "pr");
  git(
    root,
    "-c",
    "user.name=tester",
    "-c",
    "user.email=tester@example.com",
    "merge",
    "-q",
    "--no-edit",
    "main",
  );
  const mergeOid = git(root, "rev-parse", "HEAD");

  const b = pr.commit(
    { "c.ts": `${pad}${baseContent}head extra\n` },
    "b removes block and keeps extra",
  );

  const s = await pr.atResolved([mainHead, a, mergeOid, b]);
  const resolved = await ensureScope(s, { kind: "since", oid: a });
  assert.equal(resolved.baseline, "replayed");

  const result = await changedSinceReview(s);
  assert.deepEqual(result.entries, [
    {
      path: "a.ts",
      headPath: "c.ts",
      status: "changed",
      lines: 2,
      groups: [
        {
          since: `since:${a}`,
          path: "a.ts",
          viewPath: "c.ts",
          rows: [left(51, 52)],
          viewRows: [left(151, 152)],
        },
      ],
      renamedFrom: "a.ts",
      modeFrom: null,
      headMode: "100644",
    },
  ]);

  await pr.check(s, "c.ts", `since:${a}`);
  assert.deepEqual((await changedSinceReview(s)).entries, []);
});

void test("spec §0 (c): replayed cross-file move that deletes source file entirely: reviewing removal clears item", async (t) => {
  const pr = setup(t, "purr-csr-p1-c-");
  const root = pr.root;
  const destBase = Array.from({ length: 20 }, (_, i) => `dest line ${i + 1}\n`).join("");
  const base0 = pr.commit(
    { "source.ts": "line 1\nline 2\n", "dest.ts": destBase, "other.ts": "other 1\n" },
    "base",
  );
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const a = pr.commit({ "source.ts": "line 1\nreviewed code 1\nline 2\n" }, "a");
  await pr.check(pr.at([base0, a]), "source.ts");

  git(root, "checkout", "-q", "main");
  const mainHead = pr.commit({ "other.ts": "other 1\nmain change\n" }, "main update");

  git(root, "checkout", "-q", "pr");
  git(
    root,
    "-c",
    "user.name=tester",
    "-c",
    "user.email=tester@example.com",
    "merge",
    "-q",
    "--no-edit",
    "main",
  );
  const mergeOid = git(root, "rev-parse", "HEAD");

  git(root, "rm", "-q", "source.ts");
  const b = pr.commit(
    { "dest.ts": `${destBase}line 1\nreviewed code 1\nline 2\n` },
    "b moves code and removes source",
  );

  const s = await pr.atResolved([mainHead, a, mergeOid, b]);
  const resolved = await ensureScope(s, { kind: "since", oid: a });
  assert.equal(resolved.baseline, "replayed");

  const before = await changedSinceReview(s);
  assert.deepEqual(before.entries, [
    {
      path: "source.ts",
      headPath: "source.ts",
      status: "removed",
      lines: 1,
      groups: [
        {
          since: `since:${a}`,
          path: "source.ts",
          viewPath: "source.ts",
          rows: [left(2)],
          viewRows: [left(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);

  await pr.check(s, "source.ts", `since:${a}`);
  assert.deepEqual((await changedSinceReview(s)).entries, []);
});

void test("spec §0 (d): a group whose rows cannot be mapped offers navigation only", async (t) => {
  const pr = setup(t, "purr-csr-p1-d-");
  const root = pr.root;
  const baseContent = Array.from({ length: 10 }, (_, i) => `line ${i + 1}\n`).join("");
  const base0 = pr.commit({ "a.ts": baseContent, "other.txt": "init\n" }, "base");
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const aContent = baseContent.replace("line 5\n", "line 5\nreviewed addition\n");
  const a = pr.commit({ "a.ts": aContent }, "a");
  await pr.check(pr.at([base0, a]), "a.ts");

  git(root, "checkout", "-q", "main");
  git(root, "mv", "a.ts", "c.ts");
  const mainHead = pr.commit({ "c.ts": baseContent }, "main renames a.ts to c.ts");

  git(root, "checkout", "-q", "pr");
  git(
    root,
    "-c",
    "user.name=tester",
    "-c",
    "user.email=tester@example.com",
    "merge",
    "-q",
    "--no-edit",
    "main",
  );
  const mergeOid = git(root, "rev-parse", "HEAD");

  git(root, "rm", "-q", "c.ts");
  const b = pr.commit({ "other.txt": "updated\n" }, "b deletes c.ts");

  const s = pr.at([mainHead, a, mergeOid, b]);
  const resolved = await ensureScope(s, { kind: "since", oid: a });
  assert.equal(resolved.baseline, "replayed");

  const result = await changedSinceReview(s);
  assert.deepEqual(result.entries, [
    {
      path: "a.ts",
      headPath: "c.ts",
      status: "removed",
      lines: 1,
      groups: [
        {
          since: `since:${a}`,
          path: "a.ts",
          viewPath: null,
          rows: [left(6)],
          viewRows: [],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
});

void test("an entry with no All-changes row survives unchecking another file", async (t) => {
  const pr = setup(t, "purr-csr-forget-no-row-");
  const oldBase = pr.commit({ f: "1\nL\n3\n", "other.txt": "o\n" }, "base");
  const a = pr.commit({ f: "1\n3\n" });
  await pr.check(pr.at([oldBase, a]), "f");
  git(pr.root, "checkout", "-q", "--detach", oldBase);
  const newBase = pr.commit({ f: "1\nL2\n3\n" }, "base moves");
  const m = git(pr.root, "commit-tree", `${newBase}^{tree}`, "-p", a, "-p", newBase, "-m", "merge");
  // One more PR commit gives All changes a row of its own.
  git(pr.root, "checkout", "-q", "--detach", m);
  const h = pr.commit({ "other.txt": "o2\n" }, "edit other");
  const s = await pr.atResolved([newBase, a, m, h]);
  assert.deepEqual(
    (await signalOf(s)).entries.map((e) => [e.path, e.headPath]),
    [["f", null]],
  );
  assert.ok((await headView(s, "shown")).some((f) => f.path === "other.txt"));
  await applyReviewWrite(s, {
    scope: "head",
    expectedHead: h,
    changes: [],
    files: [{ path: "other.txt", reviewed: false }],
    mode: "shown",
  });
  assert.deepEqual(
    (await signalOf(s)).entries.map((e) => [e.path, e.headPath]),
    [["f", null]],
  );
});

/** Marks `lines` of f reviewed at head on the new side, as ticking those lines does. */
const markLines = async (s: Session, path: string, start: number, end = start): Promise<void> => {
  await applyReviewWrite(s, {
    scope: "head",
    expectedBase: s.base,
    expectedHead: s.head,
    changes: [{ path, side: "RIGHT", start, end, on: true }],
    mode: "shown",
  });
};

void test("a line the reviewed version already held is not restored, whichever copy git kept", async (t) => {
  const pr = setup(t, "purr-csr-kept-");
  const base = pr.commit({ f: "a\n}\nb\n}\nc\n}\nd\n" }, "base");
  const a = pr.commit({ f: "a\n}\nNEW\n}\nd\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "a\n}\nOTHER\nx\n}\nc\nd\n" });
  const s = pr.at([base, a, b]);
  // `c` came back; the `}` above it (line 5) was there all along.
  const groups = (await signalOf(s)).entries.flatMap((e) => e.groups);
  assert.deepEqual(
    groups.map((g) => g.rows),
    [[left(3), right(6)]],
  );
});

void test("a duplicate brought back stands on the copy that is new", async (t) => {
  const pr = setup(t, "purr-csr-twin-back-");
  const base = pr.commit({ f: "x\nx\n" }, "base");
  const a = pr.commit({ f: "x\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "y\nx\nx\n" });
  const s = pr.at([base, a, b]);
  assert.deepEqual(
    (await signalOf(s)).entries.flatMap((e) => e.groups.map((g) => g.viewRows)),
    [[right(2)]],
  );
});

void test("a rewrite of a deleted region by the base restores only the lines the review did not have", async (t) => {
  const pr = setup(t, "purr-csr-base-kept-");
  const root = pr.root;
  const base = pr.commit({ f: "top\nold one\nold two\nend\n" }, "base");
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const a = pr.commit({ f: "top\nshared line\nend\n" });
  await pr.check(pr.at([base, a]), "f");
  git(root, "checkout", "-q", "main");
  const moved = pr.commit({ f: "top\nshared line\nfrom the base\nend\n" }, "main rewrites it");
  git(root, "checkout", "-q", "pr");
  git(root, "-c", "user.name=t", "-c", "user.email=t@e.c", "merge", "-q", "-X", "theirs", "main");
  const merge = git(root, "rev-parse", "HEAD");
  const b = pr.commit({ f: "top\nshared line\nfrom the base\nend\n", g: "g\n" });
  const s = await pr.atResolved([moved, a, merge, b]);
  const groups = (await signalOf(s)).entries.flatMap((e) => e.groups);
  assert.deepEqual(
    groups.map((g) => g.rows),
    [[right(3)]],
  );
});

/** `n`, added and reviewed in the PR, lands in the base through another branch and is merged back. */
const landed = async (
  t: TestContext,
  prefix: string,
  inBase: string,
  after: Commit,
): Promise<Session> => {
  const pr = setup(t, prefix);
  const root = pr.root;
  const base = pr.commit({ k: "k\n" }, "base");
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const a = pr.commit({ n: "one\ntwo\nthree\n" });
  await pr.check(pr.at([base, a]), "n");
  git(root, "checkout", "-q", "main");
  const main = pr.commit({ n: inBase }, "the parent lands");
  git(root, "checkout", "-q", "pr");
  git(root, "-c", "user.name=t", "-c", "user.email=t@e.c", "merge", "-q", "-X", "theirs", "main");
  const merge = git(root, "rev-parse", "HEAD");
  const b = pr.commit(after);
  return pr.atResolved([main, a, merge, b]);
};

void test("a reviewed file that landed in the base is not removed, but shows what the merge dropped", async (t) => {
  const kept = await landed(t, "purr-csr-landed-", "one\ntwo\nthree\nfour\n", { k: "k2\n" });
  assert.deepEqual((await signalOf(kept)).entries, []);
  // Taking the base's copy lost a reviewed line: nothing else would say so.
  const lost = await landed(t, "purr-csr-landed-lost-", "one\nthree\nfour\n", { k: "k2\n" });
  assert.deepEqual(
    (await signalOf(lost)).entries.map((e) => [e.path, e.status, e.groups.map((g) => g.viewRows)]),
    [["n", "changed", [[left(2)]]]],
  );
});

void test("a line this PR removes after its file landed in the base stands out until reviewed", async (t) => {
  const s = await landed(t, "purr-csr-landed-cut-", "one\ntwo\nthree\nfour\n", {
    n: "one\nthree\nfour\n",
  });
  const { entries } = await signalOf(s);
  assert.deepEqual(
    entries.map((e) => [e.headPath, e.status, e.lines]),
    [["n", "changed", 1]],
  );
  await applyReviewWrite(s, {
    scope: "head",
    expectedHead: s.head,
    changes: [],
    files: [{ path: "n", reviewed: true }],
    mode: "shown",
  });
  assert.deepEqual((await signalOf(s)).entries, []);
});

/** old.ts, reviewed at `a`, comes back from another branch as new.ts without its line 6. */
const mergeRenamed = async (
  t: TestContext,
  prefix: string,
  between?: (root: string) => void,
): Promise<{ s: Session; a: string; mid: string }> => {
  const pr = setup(t, prefix);
  const root = pr.root;
  const body = Array.from({ length: 12 }, (_, i) => `line ${i}\n`);
  const base = pr.commit({ k: "k\n" }, "base");
  const a = pr.commit({ "old.ts": body.join("") });
  await pr.check(pr.at([base, a]), "old.ts");
  between?.(root);
  const mid = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-q", "-b", "side");
  // Rewritten far enough in one commit that git reads a removal and an add...
  const rewrite = pr.commit({ "old.ts": null, "new.ts": "other\n" });
  const side = pr.commit({ "new.ts": [...body.slice(0, 5), ...body.slice(6)].join("") });
  git(root, "checkout", "-q", "--detach", mid);
  const own = pr.commit({ k: "k2\n" });
  // ...while the merge, against its first parent, shows a rename.
  git(root, "-c", "user.name=t", "-c", "user.email=t@e.c", "merge", "-q", "--no-ff", "side");
  const merge = git(root, "rev-parse", "HEAD");
  const chain = [...new Set([base, a, mid, rewrite, side, own, merge])];
  return { s: await pr.atResolved(chain), a, mid };
};

void test("a file another branch renamed is followed through the merge that takes it", async (t) => {
  const { s } = await mergeRenamed(t, "purr-csr-merge-rename-");
  assert.deepEqual(
    (await signalOf(s)).entries.map((e) => [e.headPath, e.status, e.groups.map((g) => g.viewRows)]),
    [["new.ts", "changed", [[left(6)]]]],
  );
});

const GUARDED = `function open(id) {
  const session = read(id);
  if (!session) {
    throw new Error("no session");
  }
  if (Date.now() - session.issuedAt > MAX_AGE) {
    log("session expired", id);
    throw new Error("session expired");
  }
  return session;
}
`;

void test("reviewing a changed line does not clear the removal git put in its hunk", async (t) => {
  const pr = setup(t, "purr-csr-hunk-");
  const base = pr.commit({ k: "k\n" }, "base");
  const a = pr.commit({ f: GUARDED });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({
    f: `function open(id) {
  const session = read(id);
  if (!session) {
    throw new Error(\`no session for \${id}\`);
  }
  return session;
}
`,
  });
  const s = pr.at([base, a, b]);
  await markLines(s, "f", 4);
  const { entries } = await signalOf(s);
  // The message was rewritten and is reviewed; the expiry check is gone.
  assert.deepEqual(
    entries.flatMap((e) => e.groups.map((g) => g.rows)),
    [[left(6, 8)]],
  );
});

void test("a blank line removed with a block goes once the block's removal is reviewed", async (t) => {
  const pr = setup(t, "purr-csr-blank-");
  const base = pr.commit({ k: "k\n" }, "base");
  const a = pr.commit({ f: "top\none\ntwo\n\nend\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "top\nend\n" });
  const s = pr.at([base, a, b]);
  await signalOf(s);
  const removal = async (start: number, end: number): Promise<number[]> => {
    await applyReviewWrite(s, {
      scope: `since:${a}`,
      expectedHead: b,
      changes: [{ path: "f", side: "LEFT", start, end, on: true }],
      mode: "shown",
    });
    return (await signalOf(s)).entries.map((e) => e.lines);
  };
  assert.deepEqual(await removal(2, 2), [2]);
  assert.deepEqual(await removal(3, 3), []);
});

void test("a reviewed file rewritten under a new name shows its removed lines on the old one", async (t) => {
  const pr = setup(t, "purr-csr-renamed-rewrite-");
  const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`);
  const base = pr.commit({ k: "k\n" }, "base");
  const a = pr.commit({ "old.ts": body.join("") });
  await pr.check(pr.at([base, a]), "old.ts");
  const moved = pr.commit({ "old.ts": null, "new.ts": body.join("") });
  // Too little is left for git to call it a rename from the review to head,
  // so the since view lists new.ts as added and then old.ts as removed.
  const rewritten = [...body.slice(0, 4), ...body.map((_, i) => `text ${i} anew\n`)];
  const b = pr.commit({ "new.ts": rewritten.join("") });
  const { entries } = await signalOf(pr.at([base, a, moved, b]));
  assert.deepEqual(
    entries.map((e) => [e.headPath, e.groups.map((g) => [g.viewPath, g.viewRows])]),
    [["new.ts", [["old.ts", [left(5, 20)]]]]],
  );
});

void test("one of two like lines brought back stands, though the other was there at review", async (t) => {
  const pr = setup(t, "purr-csr-apart-back-");
  const base = pr.commit({ f: "send();\naudit();\nsend();\n" }, "base");
  const a = pr.commit({ f: "audit();\nsend();\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "send();\ntrace();\nsend();\ndone();\n" });
  const { entries } = await signalOf(pr.at([base, a, b]));
  const rows = entries.flatMap((e) => e.groups.flatMap((g) => g.viewRows));
  assert.equal(rows.filter((r) => r.side === "RIGHT").length, 1);
});

void test("a rewrite under a new name shows removed and restored lines each on its own file", async (t) => {
  const pr = setup(t, "purr-csr-split-both-");
  const body = Array.from({ length: 20 }, (_, i) => `line ${i}\n`);
  const base = pr.commit({ "old.ts": body.join("") }, "base");
  const reviewed = [body[0]!, "added\n", ...body.slice(2)];
  const a = pr.commit({ "old.ts": reviewed.join("") });
  await pr.check(pr.at([base, a]), "old.ts");
  const moved = pr.commit({ "old.ts": null, "new.ts": reviewed.join("") });
  const rewritten = [...body.slice(0, 4), ...body.map((_, i) => `text ${i} anew\n`)];
  const b = pr.commit({ "new.ts": rewritten.join("") });
  const { entries } = await signalOf(pr.at([base, a, moved, b]));
  assert.deepEqual(
    entries.flatMap((e) => e.groups.map((g) => [g.viewPath, g.viewRows])),
    [
      ["old.ts", [left(2)]],
      ["new.ts", [right(2)]],
    ],
  );
});

void test("a write sees the file a merge continued: verdict, blocked and forgetting", async (t) => {
  const { s, a } = await mergeRenamed(t, "purr-csr-merge-write-");
  const file = (scope: string, path: string, reviewed: boolean) =>
    applyReviewWrite(s, {
      scope,
      expectedHead: scope === "head" ? s.head : scope,
      changes: [],
      files: [{ path, reviewed }],
      mode: "shown",
    });
  s.state.marks = [];
  await file("head", "new.ts", true);
  assert.deepEqual((await signalOf(s)).entries, []);
  const { response, headChanges } = await file(a, "old.ts", true);
  assert.deepEqual(response.blocked, ["new.ts"]);
  assert.deepEqual(
    response.views.filter((v) => v.scope === "head").map((v) => [v.path, v.reviewed]),
    [["new.ts", false]],
  );
  assert.deepEqual(
    headChanges.map((c) => [c.path, c.reviewed]),
    [["new.ts", false]],
  );
  await file("head", "new.ts", false);
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("another copy of a deleted line that the base added is not the deletion undone", async (t) => {
  const pr = setup(t, "purr-csr-base-copy-");
  const root = pr.root;
  const base = pr.commit(
    {
      f: "send();\naudit();\nsend();\nstop();\nlog();\nflush();\n",
    },
    "base",
  );
  git(root, "branch", "-M", "main");
  git(root, "checkout", "-q", "-b", "pr");
  const a = pr.commit({ f: "top();\nsend();\nstop();\nlog();\nflush();\n" });
  await pr.check(pr.at([base, a]), "f");
  git(root, "checkout", "-q", "main");
  const more = "send();\naudit();\nsend();\nstop();\nlog();\nflush();\nextra();\nsend();\n";
  const main = pr.commit({ f: more }, "main calls it once more");
  git(root, "checkout", "-q", "pr");
  // With audit() back, git pairs the deleted first send() with the one kept.
  const b = pr.commit({
    f: "top();\nsend();\naudit();\nstop();\nlog();\nflush();\nextra();\nsend();\n",
  });
  const m = git(root, "commit-tree", `${b}^{tree}`, "-p", a, "-p", main, "-m", "merge");
  const { entries } = await signalOf(await pr.atResolved([main, a, m]));
  assert.deepEqual(
    entries.flatMap((e) => e.groups.map((g) => g.rows)),
    [[right(3)]],
  );
});

/** What `f` lists on the right of the since view, for `f` reviewed at `versions[1]` and now `versions.at(-1)`. */
const restoredRows = async (
  t: TestContext,
  versions: readonly [base: string, reviewed: string, head: string],
  newBase?: string,
): Promise<{ s: Session; a: string; rows: { side: string; start: number; end: number }[] }> => {
  const lines = (text: string) =>
    text
      .split(" ")
      .map((line) => `${line}\n`)
      .join("");
  const pr = setup(t, "purr-csr-restored-");
  const base = pr.commit({ f: lines(versions[0]) }, "base");
  const a = pr.commit({ f: lines(versions[1]) });
  await pr.check(pr.at([base, a]), "f");
  let s: Session;
  if (newBase === undefined) s = pr.at([base, a, pr.commit({ f: lines(versions[2]) })]);
  else {
    git(pr.root, "checkout", "-q", "--detach", base);
    const main = pr.commit({ f: lines(newBase) }, "main");
    const head = versions[2] === newBase ? main : pr.commit({ f: lines(versions[2]) });
    const m = git(pr.root, "commit-tree", `${head}^{tree}`, "-p", a, "-p", main, "-m", "merge");
    s = await pr.atResolved([main, a, m]);
  }
  const { entries } = await signalOf(s);
  return { s, a, rows: entries.flatMap((e) => e.groups.flatMap((g) => g.rows)) };
};

void test("two like lines brought back both have to be reviewed", async (t) => {
  const { s, a, rows } = await restoredRows(t, [
    "send audit send log send",
    "audit log send",
    "send trace send done send finish",
  ]);
  assert.equal(rows.length, 2);
  const markBack = async (line: number): Promise<void> => {
    await applyReviewWrite(s, {
      scope: `since:${a}`,
      expectedHead: s.head,
      changes: [{ path: "f", side: "RIGHT", start: line, end: line, on: true }],
      mode: "shown",
    });
  };
  await markBack(rows[0]!.start);
  assert.equal((await signalOf(s)).entries.length, 1);
  await markBack(rows[1]!.start);
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("a line brought back stands though the base moved its other copy", async (t) => {
  const { rows } = await restoredRows(
    t,
    ["send audit send log flush", "audit send log flush", "send trace log flush send"],
    "send audit log flush send",
  );
  assert.equal(rows.length, 1);
});

void test("a deleted line the base rewrote into a copy of another one stands", async (t) => {
  const { rows } = await restoredRows(
    t,
    ["oldSend audit send", "audit send", "send trace send done"],
    "send audit send",
  );
  assert.equal(rows.length, 1);
});

void test("an empty statement brought back stands", async (t) => {
  const { rows } = await restoredRows(t, ["if ; audit ;", "if audit ;", "if ; trace ; done"]);
  assert.equal(rows.length, 1);
});

void test("undoing a check reports the file a merge continued it as", async (t) => {
  const { s, a } = await mergeRenamed(t, "purr-csr-merge-undo-");
  const check = (scope: string, path: string) =>
    applyReviewWrite(s, {
      scope,
      expectedHead: scope === "head" ? s.head : scope,
      changes: [],
      files: [{ path, reviewed: true }],
      mode: "shown",
    });
  s.state.marks = [];
  await check("head", "new.ts");
  await check(a, "old.ts");
  const undone = await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual(
    undone.views.filter((v) => v.scope === "head").map((v) => [v.path, v.reviewed]),
    [["new.ts", true]],
  );
});

void test("forgetting a file a merge continued forgets the acks of its earlier self", async (t) => {
  const { s, mid } = await mergeRenamed(t, "purr-csr-merge-ack-", (root) => {
    git(root, "update-index", "--chmod=+x", "old.ts");
    git(root, "commit", "-q", "-m", "chmod");
    git(root, "checkout", "-q", "-f", "HEAD");
  });
  await ensureScope(s, { kind: "commit", oid: mid });
  const check = (scope: string, path: string, reviewed: boolean) =>
    applyReviewWrite(s, {
      scope,
      expectedHead: scope === "head" ? s.head : scope,
      changes: [],
      files: [{ path, reviewed }],
      mode: "shown",
    });
  await check(mid, "old.ts", true);
  assert.equal(s.state.acks.length, 1);
  await check("head", "new.ts", true);
  await check("head", "new.ts", false);
  assert.deepEqual(s.state.acks, []);
});

void test("copies the base added raise nothing when the file has not changed since the review", async (t) => {
  // Head is the reviewed deletion on top of the new base, nothing more.
  const { rows } = await restoredRows(
    t,
    ["send audit send", "top send", "top send extra send"],
    "send audit send extra send",
  );
  assert.deepEqual(rows, []);
});

void test("copies are asked for where the since view shows them, not where git's map does", async (t) => {
  const block = (name: string) => Array.from({ length: 20 }, (_, i) => `  ${name}${i};`);
  const file = (lines: string[]) => lines.map((line) => `${line}\n`).join("");
  const A = block("a");
  const B = block("b");
  const C = block("c");
  const send = "  send;";
  const original = file([send, ...A, send, ...B, send, ...C]);
  const pr = setup(t, "purr-csr-displayed-");
  const base = pr.commit({ f: original }, "base");
  // Re-indented as well, which the displayed diff sees through.
  const a = pr.commit({ f: file([...A, ...B, send, ...C].map((line) => line.trim())) });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: original, g: "g\n" });
  const s = pr.at([base, a, b]);
  assert.ok((await signalOf(s)).entries.length > 0);
  await pr.check(s, "f", `since:${a}`);
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("adjacent copies brought back each have to be reviewed", async (t) => {
  const { s, a, rows } = await restoredRows(t, [
    "send audit send send",
    "audit send",
    "send trace send send done",
  ]);
  assert.deepEqual(rows, [right(3, 4)]);
  for (const [line, listed] of [
    [3, 1],
    [4, 0],
  ] as const) {
    await applyReviewWrite(s, {
      scope: `since:${a}`,
      expectedHead: s.head,
      changes: [{ path: "f", side: "RIGHT", start: line, end: line, on: true }],
      mode: "shown",
    });
    assert.equal((await signalOf(s)).entries.length, listed);
  }
});

void test("a since diff git could not read hides no restored line", async (t) => {
  const pr = setup(t, "purr-csr-since-fails-");
  const base = pr.commit({ f: "send\naudit\nsend\n" }, "base");
  const a = pr.commit({ f: "audit\nsend\n" });
  await pr.check(pr.at([base, a]), "f");
  const s = pr.at([base, a, pr.commit({ f: "send\ntrace\nsend\ndone\n" })]);
  await headShape(s);
  const gits = flakyGit(t, "diff", undefined, { glob: "diff\\ --unified=1\\ *" });
  gits.fail();
  await ensureSignalScopes(s);
  assert.equal((await changedSinceReview(s)).entries.length, 1);
  gits.heal();
  assert.equal((await changedSinceReview(s)).entries.length, 1);
});

/** Whether a file check in the since view leaves nothing listed for `f`; asserts something was. */
const clearsInView = async (
  t: TestContext,
  versions: readonly [base: string, reviewed: string, head: string],
): Promise<boolean> => {
  const { s, a, rows } = await restoredRows(t, versions);
  assert.ok(rows.length > 0);
  await applyReviewWrite(s, {
    scope: `since:${a}`,
    expectedHead: s.head,
    changes: [],
    files: [{ path: "f", reviewed: true }],
    mode: "shown",
  });
  return (await signalOf(s)).entries.length === 0;
};

// The displayed diff pairs lines for reading, so it and git's line map can
// call different lines new. What is asked for has to be markable (both found
// by comparing random files).

void test("a line git's map calls new and the since view shows unchanged is not asked for", async (t) => {
  // "" is a blank line: git keeps it and moves `three`, the view the reverse.
  const cleared = await clearsInView(t, [
    "x one two three  ",
    "one two  three ",
    "x one two three  ",
  ]);
  assert.equal(cleared, true);
});

void test("of copies git and the since view pair differently, the ones shown are asked for", async (t) => {
  const body = "s1 s2 s3 s4 s5";
  const cleared = await clearsInView(t, [
    `send;  send; a b send; ${body} t1 t2 t3 }`,
    ` b send; ${body} new t1 t2 t3 }`,
    `send;   send; a b ${body} other t1 t2 t3 }`,
  ]);
  assert.equal(cleared, true);
});

void test("putting two reviewed statements back in their old order stands until seen", async (t) => {
  const before = "pay{ transfer; authorize; }";
  const { rows } = await restoredRows(t, [before, "pay{ authorize; transfer; }", before]);
  assert.deepEqual(rows, [right(3)]);
  const cleared = await clearsInView(t, [before, "pay{ authorize; transfer; }", before]);
  assert.equal(cleared, true);
});

void test("a statement put back outside its block stands", async (t) => {
  const before = "if{ } send; end";
  const { rows } = await restoredRows(t, [before, "if{ send; } end", before]);
  assert.equal(rows.length, 1);
});

void test("only a reviewed order that was undone lists the lines around it", async (t) => {
  for (const [versions, expected] of [
    // The line put back has a copy, so which of the two moved is not known.
    [["} c }", "c } }", "} c }"], [right(2)]],
    // The bracket alone shows as moved, past a line that has a copy.
    [["c } c", "} c c", "c } c"], [right(2)]],
    // `send` moved past `a` too: new in the pull request, so its diff has it.
    [["b b b send a", "b b send b a", "b b b a send"], []],
    // All changes does not show the `c` that moved.
    [["} c } c b b", "} c b } c b", "} c c b } b"], [right(3)]],
    // `c` stands above both brackets still, as reviewed.
    [["send send } c }", "send send c } }", "send c send } }"], []],
    // The pull request's own rewrite is in its diff.
    [["pay log pay", "log pay", "pay log(user)"], []],
    // A blank line ("" between two spaces is one) can end a command.
    [["deploy  --dry-run", "deploy --dry-run ", "deploy  --dry-run"], [right(3)]],
  ] as const) {
    const { rows } = await restoredRows(t, versions);
    assert.deepEqual(rows, expected, versions.join(" | "));
  }
});

void test("a base that moved and edited a line back across a reviewed one stands until seen", async (t) => {
  const { s, a, rows } = await restoredRows(
    t,
    [
      "transfer(); authorize(); transfer();",
      "authorize(); transfer();",
      "transfer(); authorize(user);",
    ],
    "transfer(); authorize(user);",
  );
  assert.deepEqual(rows, [right(2)]);
  await applyReviewWrite(s, {
    scope: `since:${a}`,
    expectedHead: s.head,
    changes: [{ path: "f", side: "RIGHT", start: 2, end: 2, on: true }],
    mode: "shown",
  });
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("of what the since view shows, only lines no other view does are asked for", async (t) => {
  for (const [base, reviewed, head, expected] of [
    ["log log log a send", "log a log log send", "log log(q) a send log", [right(2)]],
    ["send a send a", "a send a", "send a(x) send(x) a", [right(2, 3)]],
    [
      "c(q) b(q) b(q) send() a() send()",
      "send() c(q) b(q) b(q) send() a()",
      "c(q) b(q) b(q) send(x) a(x) send()",
      [left(1), right(4, 5)],
    ],
    // Brackets and blank lines alone neither ask for the whole file nor are asked for.
    [" pay(a) send", "pay(a)  send", "pay(a,x)  send", []],
    ["pay } pay", "} pay pay", "pay pay }", []],
  ] as const) {
    const { rows } = await restoredRows(t, [base, reviewed, head], head);
    assert.deepEqual(rows, expected, head);
  }
});

void test("a removal the base may have undone is listed when no other view shows the file", async (t) => {
  // An argument renamed as well: too little is left to call it the same line.
  const renamed = "transfer(); authorize(actor);";
  const { rows } = await restoredRows(
    t,
    ["transfer(); authorize(user); transfer();", "authorize(user); transfer();", renamed],
    renamed,
  );
  assert.deepEqual(rows, [right(2)]);
});

void test("another change in between does not hide a removal the base undid", async (t) => {
  const pr = setup(t, "purr-csr-between-");
  const text = (calls: string) =>
    calls
      .split(" ")
      .map((call) => `${call}();\n`)
      .join("");
  const base = pr.commit({ f: text("transfer authorize transfer prepare cleanup") }, "base");
  const a = pr.commit({ f: text("authorize transfer prepare") });
  const s1 = pr.at([base, a]);
  await applyReviewWrite(s1, {
    scope: "head",
    expectedHead: a,
    changes: [{ path: "f", side: "LEFT", start: 1, end: 1, on: true }],
    mode: "shown",
  });
  git(pr.root, "checkout", "-q", "--detach", base);
  const main = pr.commit({ f: "transfer();\naudit();\nprepare();\nauthorize(user);\n" }, "main");
  const m = git(pr.root, "commit-tree", `${main}^{tree}`, "-p", a, "-p", main, "-m", "merge");
  const s = await pr.atResolved([main, a, m]);
  const rows = (await signalOf(s)).entries.flatMap((e) => e.groups.flatMap((g) => g.rows));
  assert.deepEqual(rows, [right(2), right(4)]);
});

void test("a file with the same contents elsewhere hides nothing", async (t) => {
  const pr = setup(t, "purr-csr-same-bytes-");
  const base = pr.commit({ f: "transfer();\nauthorize();\ntransfer();\n" }, "base");
  const a = pr.commit({ f: "authorize();\ntransfer();\n" });
  await pr.check(pr.at([base, a]), "f");
  git(pr.root, "checkout", "-q", "--detach", base);
  const after = "transfer();\nauthorize(user);\n";
  const main = pr.commit({ f: after }, "main");
  const head = pr.commit({ a_fixture: after });
  const m = git(pr.root, "commit-tree", `${head}^{tree}`, "-p", a, "-p", main, "-m", "merge");
  const s = await pr.atResolved([main, a, m]);
  assert.deepEqual(
    (await signalOf(s)).entries.map((e) => [e.path, e.groups.flatMap((g) => g.rows)]),
    [["f", [right(2)]]],
  );
});

void test("a reviewed change elsewhere in the file does not hide a removal the base undid", async (t) => {
  const { rows } = await restoredRows(
    t,
    [
      "transfer(); authorize(user); transfer(); help1 help2 help3",
      "authorize(user); transfer(); help1 help2 help3 currency",
      "transfer(); authorize(actor); help1 help2 help3 currency",
    ],
    "transfer(); authorize(actor); help1 help2 help3",
  );
  assert.deepEqual(rows, [right(2)]);
});

type Rows = ChangedSinceReviewEntry["groups"][number]["viewRows"];

/** Marks what the first group of `s` names, as its page does: the lines the shown diff has of it. */
const markFirstGroup = async (
  s: Session,
  mode: WhitespaceMode,
  only: (rows: Rows) => Rows = (rows) => rows,
): Promise<string> => {
  const group = (await signalOf(s)).entries[0]!.groups[0]!;
  await resolve(s, group.since);
  const { response } = await applyReviewWrite(s, {
    scope: group.since,
    expectedHead: s.head,
    changes: only(group.viewRows).map((row) => ({ path: group.viewPath!, ...row, on: true })),
    mode,
    linesMode: "shown",
  });
  return response.transactionId;
};

void test("reviewed lines that a push only indented can be marked with whitespace hidden", async (t) => {
  const pr = setup(t, "purr-csr-hidden-mark-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n    X\n2\n" });
  const s = pr.at([base, a, b]);
  await setWhitespaceMode("hidden");
  t.after(() => setWhitespaceMode("shown"));

  assert.deepEqual((await signalOf(s)).entries[0]?.groups[0]?.viewRows, [left(2)]);
  assert.notEqual(await markFirstGroup(s, "hidden"), "");
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("a group names for its view only lines that view has as changed", async (t) => {
  // f moves to h and is then written anew, so All changes has a removal and a new file. The lines
  // that live on in h are back for a review of the removal, and no push since then changed them.
  const pr = setup(t, "purr-csr-view-rows-");
  const lines = (name: string): string => Array.from({ length: 12 }, (_, i) => name + i).join("\n");
  const base = pr.commit({ f: `k1\n${lines("old")}\nk2\n` }, "base");
  const a = pr.commit({ f: null, h: `k1\n${lines("old")}\nk2\n` });
  const b = pr.commit({ h: `k1\n${lines("new")}\nk2\n` });
  await pr.check(pr.at([base, a, b]), "f");
  const c = pr.commit({ h: `k1\n${lines("new")}\nk2\nz\n` });
  const group = (await signalOf(pr.at([base, a, b, c]))).entries[0]?.groups[0];
  assert.deepEqual(group?.rows, [right(1), right(14)]);
  assert.deepEqual(group?.viewRows, []);
  assert.equal(group?.viewPath, null);
});

void test("a mark of the first lines of a long change leaves the others open", async (t) => {
  // The notice shows 80 lines of a change at a time, and marks those.
  const pr = setup(t, "purr-csr-long-");
  const block = (indent: string): string =>
    Array.from({ length: 100 }, (_, i) => `${indent}call${i}();\n`).join("");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: `1\n${block("")}2\n` });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: `1\n${block("    ")}2\n` });
  const s = pr.at([base, a, b]);
  await setWhitespaceMode("hidden");
  t.after(() => setWhitespaceMode("shown"));

  await markFirstGroup(s, "hidden", () => [{ side: "LEFT", start: 2, end: 78 }]);
  assert.deepEqual((await signalOf(s)).entries[0]?.groups[0]?.viewRows, [
    { side: "LEFT", start: 79, end: 101 },
  ]);
  assert.notEqual(await markFirstGroup(s, "hidden"), "");
  assert.deepEqual((await signalOf(s)).entries, []);
});
