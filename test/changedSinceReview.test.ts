// The changed-since-review signal (spec §5): a reviewed line a later push
// took away stands out until the change that did it is reviewed, in any
// view and in any order. It never fires for code nobody reviewed, code the
// base absorbed, a push that put the reviewed code back, or a review a
// force-push stranded.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import type { Mark, ReviewSummary } from "@purr/api-types";
import { commitTree, type Commit } from "./helpers/reviewScenario.ts";
import { flakyBlobRead, flakyCatFile, flakyGit } from "./helpers/flakyGit.ts";
import { blobAt, initRepo, sessionFor } from "./helpers/prServer.ts";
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

void test("a reviewed line a later push took away stands out under its review's since diff", async (t) => {
  const pr = setup(t, "purr-csr-gone-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\nY\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\nY\n" });
  const s = pr.at([base, a, b]);
  const result = await signalOf(s);
  assert.deepEqual(result.entries, [
    {
      path: "f",
      headPath: "f",
      status: "changed",
      lines: 1,
      groups: [
        {
          since: `since:${a}`,
          path: "f",
          viewPath: "f",
          rows: [left(2)],
          viewRows: [left(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
  assert.deepEqual([...result.outstanding], [["f", 1]]);
  assert.equal(await signalOf(s), result);
});

void test("reviewing the push that took the line away clears it, in its commit view or since the review", async (t) => {
  for (const view of ["commit", "since"] as const) {
    const pr = setup(t, `purr-csr-clear-${view}-`);
    const base = pr.commit({ f: "1\n2\n" }, "base");
    const a = pr.commit({ f: "1\nX\n2\nY\n" });
    await pr.check(pr.at([base, a]), "f");
    const b = pr.commit({ f: "1\n2\nY\n" });
    const s = pr.at([base, a, b]);
    assert.equal((await changedSinceReview(s)).entries.length, 1);
    await resolve(s, view === "commit" ? b : `since:${a}`);
    await pr.check(s, "f", view === "commit" ? b : `since:${a}`);
    assert.deepEqual((await changedSinceReview(s)).entries, [], view);
  }
});

void test("commit-view reviews clear the item whichever commit is reviewed first", async (t) => {
  for (const first of ["a", "b"] as const) {
    const pr = setup(t, `purr-csr-order-${first}-`);
    const base = pr.commit({ f: "1\n2\n" }, "base");
    const a = pr.commit({ f: "1\nX\n2\nY\n" });
    const b = pr.commit({ f: "1\n2\nY\n" });
    const s = pr.at([base, a, b]);
    if (first === "a") {
      await pr.check(s, "f", a);
      assert.equal((await changedSinceReview(s)).entries.length, 1);
      await pr.check(s, "f", b);
    } else {
      await pr.check(s, "f", b);
      assert.deepEqual((await changedSinceReview(s)).entries, []);
      await pr.check(s, "f", a);
    }
    assert.deepEqual((await changedSinceReview(s)).entries, [], first);
  }
});

void test("a reviewed line a push rewrote stands out until the rewrite is reviewed", async (t) => {
  const pr = setup(t, "purr-csr-rewrite-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\nY\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\nZ\n2\nY\n" });
  const s = pr.at([base, a, b]);
  assert.deepEqual(
    (await signalOf(s)).entries.map((e) => e.groups),
    [[{ since: `since:${a}`, path: "f", viewPath: "f", rows: [left(2)], viewRows: [left(2)] }]],
  );
  await resolve(s, `since:${a}`);
  await pr.check(s, "f", `since:${a}`);
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("a push that reverts the file to the base leaves its reviewed lines standing out", async (t) => {
  const pr = setup(t, "purr-csr-revert-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\nY\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\n" });
  const result = await signalOf(pr.at([base, a, b]));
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
          rows: [left(2), left(4)],
          viewRows: [left(2), left(4)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
  assert.deepEqual([...result.outstanding], []);
});

void test("a reviewed file a later push removed stands out as removed", async (t) => {
  const added = setup(t, "purr-csr-removed-added-");
  const base = added.commit({ f: "1\n" }, "base");
  const a = added.commit({ "new.ts": "a\nb\n" });
  await added.check(added.at([base, a]), "new.ts");
  const b = added.commit({ "new.ts": null });
  assert.deepEqual((await signalOf(added.at([base, a, b]))).entries, [
    {
      path: "new.ts",
      headPath: null,
      status: "removed",
      lines: 2,
      groups: [
        {
          since: `since:${a}`,
          path: "new.ts",
          viewPath: "new.ts",
          rows: [left(1, 2)],
          viewRows: [left(1, 2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);

  const modified = setup(t, "purr-csr-removed-modified-");
  const base2 = modified.commit({ f: "1\n2\n" }, "base");
  const a2 = modified.commit({ f: "1\nX\n2\n" });
  await modified.check(modified.at([base2, a2]), "f");
  const b2 = modified.commit({ f: null });
  const result = await signalOf(modified.at([base2, a2, b2]));
  assert.deepEqual(result.entries, [
    {
      path: "f",
      headPath: "f",
      status: "removed",
      lines: 1,
      groups: [
        {
          since: `since:${a2}`,
          path: "f",
          viewPath: "f",
          rows: [left(2)],
          viewRows: [left(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
  assert.deepEqual([...result.outstanding], [["f", 1]]);
});

void test("a reviewed deletion a push restored stands out until the restore is reviewed", async (t) => {
  const pr = setup(t, "purr-csr-restored-");
  const base = pr.commit({ f: "1\nL\n3\n" }, "base");
  const a = pr.commit({ f: "1\n3\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\nL\n3\n" });
  const s = pr.at([base, a, b]);
  assert.deepEqual((await signalOf(s)).entries, [
    {
      path: "f",
      headPath: null,
      status: "changed",
      lines: 1,
      groups: [
        {
          since: `since:${a}`,
          path: "f",
          viewPath: "f",
          rows: [right(2)],
          viewRows: [right(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
  await resolve(s, `since:${a}`);
  await pr.check(s, "f", `since:${a}`);
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("a deletion the base rewrote, which head took back whole, stands out until reviewed", async (t) => {
  const pr = setup(t, "purr-csr-base-rewrite-");
  const oldBase = pr.commit({ f: "1\nL\n3\n", "other.txt": "o\n" }, "base");
  const a = pr.commit({ f: "1\n3\n" });
  await pr.check(pr.at([oldBase, a]), "f");
  git(pr.root, "checkout", "-q", "--detach", oldBase);
  const newBase = pr.commit({ f: "1\nL2\n3\n" }, "base moves");
  // The merge took the base's side of the conflict: head's f is the base's.
  const m = git(pr.root, "commit-tree", `${newBase}^{tree}`, "-p", a, "-p", newBase, "-m", "merge");
  const s = await pr.atResolved([newBase, a, m]);
  assert.deepEqual((await signalOf(s)).entries, [
    {
      path: "f",
      headPath: null,
      status: "changed",
      lines: 1,
      groups: [
        {
          since: `since:${a}`,
          path: "f",
          viewPath: "f",
          rows: [right(2)],
          viewRows: [right(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
  await resolve(s, `since:${a}`);
  await pr.check(s, "f", `since:${a}`);
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("a deletion the base rewrote after a rename, which head took back whole, stands out until reviewed", async (t) => {
  const pr = setup(t, "purr-csr-base-rewrite-rename-");
  const oldBase = pr.commit({ f: "1\nL\n3\n", "other.txt": "o\n" }, "base");
  const a = pr.commit({ f: "1\n3\n" });
  await pr.check(pr.at([oldBase, a]), "f");
  git(pr.root, "checkout", "-q", "--detach", oldBase);
  const newBase = pr.commit({ f: null, g: "1\nL2\n3\n" }, "base renames and moves");
  // The merge took the base's side of the conflict: head's g is the base's.
  const m = git(pr.root, "commit-tree", `${newBase}^{tree}`, "-p", a, "-p", newBase, "-m", "merge");
  const s = await pr.atResolved([newBase, a, m]);
  assert.deepEqual((await signalOf(s)).entries, [
    {
      path: "f",
      headPath: null,
      status: "changed",
      lines: 1,
      groups: [
        {
          since: `since:${a}`,
          path: "f",
          viewPath: "g",
          rows: [right(2)],
          viewRows: [right(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
  await resolve(s, `since:${a}`);
  await pr.check(s, "g", `since:${a}`);
  assert.deepEqual((await signalOf(s)).entries, []);
});

void test("a base that moved under a reviewed deletion raises nothing unless head took its rewrite back whole", async (t) => {
  // Each case: base f "1\nL\n3\n", the PR deletes L (reviewed), the base moves.
  const cases: {
    name: string;
    base: Commit;
    head: (pr: Pr, a: string, newBase: string) => string;
  }[] = [
    {
      name: "the base deleted L too",
      base: { f: "1\n3\n" },
      head: (pr, a, nb) =>
        git(pr.root, "commit-tree", `${nb}^{tree}`, "-p", a, "-p", nb, "-m", "m"),
    },
    {
      name: "the base rewrote L into two lines and head kept one",
      base: { f: "1\nL2a\nL2b\n3\n" },
      head: (pr, a, nb) => {
        const resolved = pr.commit({ f: "1\nL2a\n3\n" }, "resolution");
        return git(pr.root, "commit-tree", `${resolved}^{tree}`, "-p", a, "-p", nb, "-m", "m");
      },
    },
    {
      name: "the base changed only another file",
      base: { "other.txt": "p\n" },
      head: (pr, a, nb) => {
        git(pr.root, "checkout", "-q", "--detach", a);
        git(pr.root, "merge", "-q", "--no-edit", nb);
        return git(pr.root, "rev-parse", "HEAD");
      },
    },
  ];
  for (const c of cases) {
    const pr = setup(t, "purr-csr-base-moved-");
    const oldBase = pr.commit({ f: "1\nL\n3\n", "other.txt": "o\n" }, "base");
    const a = pr.commit({ f: "1\n3\n" });
    await pr.check(pr.at([oldBase, a]), "f");
    git(pr.root, "checkout", "-q", "--detach", oldBase);
    const newBase = pr.commit(c.base, "base moves");
    const head = c.head(pr, a, newBase);
    assert.deepEqual(
      (await changedSinceReview(await pr.atResolved([newBase, a, head]))).entries,
      [],
      c.name,
    );
  }
});

void test("a rewrite the base made the same way the PR did raises nothing", async (t) => {
  const pr = setup(t, "purr-csr-same-rewrite-");
  const oldBase = pr.commit({ f: "1\nL\n3\n" }, "base");
  const a = pr.commit({ f: "1\nL2\n3\n" });
  await pr.check(pr.at([oldBase, a]), "f");
  git(pr.root, "checkout", "-q", "--detach", oldBase);
  const newBase = pr.commit({ f: "1\nL2\n3\n" }, "base moves");
  const m = git(pr.root, "commit-tree", `${newBase}^{tree}`, "-p", a, "-p", newBase, "-m", "merge");
  assert.deepEqual((await changedSinceReview(await pr.atResolved([newBase, a, m]))).entries, []);
});

void test("a PR-internal rewrite of a reviewed deletion, with the base unmoved, raises nothing", async (t) => {
  const pr = setup(t, "purr-csr-internal-rewrite-");
  const base = pr.commit({ f: "1\nL\n3\n" }, "base");
  const a = pr.commit({ f: "1\n3\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\nL2\n3\n" });
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b]))).entries, []);
});

void test("code the base absorbed raises nothing", async (t) => {
  const pr = setup(t, "purr-csr-absorbed-");
  const oldBase = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\n" });
  await pr.check(pr.at([oldBase, a]), "f");
  git(pr.root, "checkout", "-q", "--detach", oldBase);
  const newBase = pr.commit({ f: "1\nX\n2\n" }, "base takes X");
  const m = git(pr.root, "commit-tree", `${a}^{tree}`, "-p", a, "-p", newBase, "-m", "merge");
  assert.deepEqual((await changedSinceReview(await pr.atResolved([newBase, a, m]))).entries, []);
});

void test("a review a force-push stranded raises nothing", async (t) => {
  const pr = setup(t, "purr-csr-stranded-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  git(pr.root, "checkout", "-q", "--detach", base);
  const replaced = pr.commit({ f: "1\n2\nY\n" });
  assert.deepEqual((await changedSinceReview(pr.at([base, replaced]))).entries, []);
});

void test("a line nobody reviewed raises nothing when a push takes it away", async (t) => {
  const pr = setup(t, "purr-csr-unreviewed-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\nY\n" });
  await applyReviewWrite(pr.at([base, a]), {
    scope: "head",
    expectedHead: a,
    changes: [{ path: "f", side: "RIGHT", start: 4, end: 4, on: true }],
    mode: "shown",
  });
  const b = pr.commit({ f: "1\n2\nY\n" });
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b]))).entries, []);
});

void test("a push that puts the reviewed code back raises nothing", async (t) => {
  const pr = setup(t, "purr-csr-aba-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\nY\n2\n" });
  assert.equal((await changedSinceReview(pr.at([base, a, b]))).entries.length, 1);
  const c = pr.commit({ f: "1\nX\n2\n" });
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b, c]))).entries, []);
});

void test("a restore reviewed in its commit view, then deleted again, is cleared by the older deletion review", async (t) => {
  const pr = setup(t, "purr-csr-aba-commit-");
  const base = pr.commit({ f: "1\nL\n3\n" }, "base");
  const a = pr.commit({ f: "1\n3\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\nL\n3\n" });
  await pr.check(pr.at([base, a, b]), "f", b);
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b]))).entries, []);
  const c = pr.commit({ f: "1\n3\n" });
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b, c]))).entries, []);
});

void test("a restored line reviewed as its identical neighbour clears", async (t) => {
  const pr = setup(t, "purr-csr-undone-run-");
  const base = pr.commit({ f: "a\n}\n}\nb\n" }, "base");
  const a = pr.commit({ f: "a\n}\nb\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "a\n}\n}\nb\n" });
  const rows = (await changedSinceReview(pr.at([base, a, b]))).entries[0]?.groups[0]?.rows;
  assert.equal(rows?.length, 1);
  const n = rows[0]!.start;
  assert.equal(rows[0]!.side, "RIGHT");
  assert.ok(n === 2 || n === 3);
  const reviewedAt = (line: number): Mark => ({
    id: `hand-${line}`,
    oldBlob: blobAt(pr.root, a, "f"),
    newBlob: blobAt(pr.root, b, "f"),
    oldRange: null,
    newRange: [line, line],
    markedAt: b,
    path: "f",
    identityAt: b,
  });
  const reviewed = pr.state.marks;
  pr.state.marks = [...reviewed, reviewedAt(1)];
  assert.equal((await changedSinceReview(pr.at([base, a, b]))).entries.length, 1);
  pr.state.marks = [...reviewed, reviewedAt(5 - n)];
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b]))).entries, []);
});

void test("a gone line whose identical neighbour's removal was reviewed clears", async (t) => {
  const pr = setup(t, "purr-csr-gone-run-");
  const base = pr.commit({ f: "a\nb\n" }, "base");
  const a = pr.commit({ f: "a\n}\n}\nb\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "a\n}\nb\n" });
  const rows = (await changedSinceReview(pr.at([base, a, b]))).entries[0]?.groups[0]?.rows;
  assert.equal(rows?.length, 1);
  const line = rows[0]!.start;
  assert.equal(rows[0]!.side, "LEFT");
  assert.ok(line === 2 || line === 3);
  const removalReviewed = (at: number): Mark => ({
    id: `hand-${at}`,
    oldBlob: blobAt(pr.root, a, "f"),
    newBlob: blobAt(pr.root, b, "f"),
    oldRange: [at, at],
    newRange: null,
    markedAt: b,
    path: "f",
    identityAt: b,
  });
  const reviewed = pr.state.marks;
  pr.state.marks = [...reviewed, removalReviewed(1)];
  assert.equal((await changedSinceReview(pr.at([base, a, b]))).entries.length, 1);
  pr.state.marks = [...reviewed, removalReviewed(5 - line)];
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b]))).entries, []);
});

void test("head unchanged since the review keeps every reviewed deletion standing", async (t) => {
  const pr = setup(t, "purr-csr-shortcut-");
  const base = pr.commit({ f: "a\n}\n}\nb\n", "other.txt": "o\n" }, "base");
  const a = pr.commit({ f: "a\n}\nb\n" });
  await pr.check(pr.at([base, a]), "f");
  const deleted = pr.state.marks.find((m) => m.oldRange !== null)?.oldRange?.[0];
  assert.ok(deleted === 2 || deleted === 3);
  // The same deletion, recorded on the other "}" of the run.
  pr.state.marks = [
    {
      id: "hand",
      oldBlob: blobAt(pr.root, base, "f"),
      newBlob: blobAt(pr.root, a, "f"),
      oldRange: [5 - deleted, 5 - deleted],
      newRange: null,
      markedAt: a,
      path: "f",
      identityAt: a,
    },
  ];
  const b = pr.commit({ "other.txt": "p\n" });
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b]))).entries, []);
});

void test("a line two reviews covered stands out once, under the newer review", async (t) => {
  const pr = setup(t, "purr-csr-dedup-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a1 = pr.commit({ f: "1\nX\n2\n" });
  await pr.check(pr.at([base, a1]), "f");
  const a2 = pr.commit({ f: "1\nX\n2\nY\n" });
  await pr.check(pr.at([base, a1, a2]), "f");
  assert.ok(
    pr.state.marks.some(
      (m) => m.markedAt === a2 && m.newRange !== null && m.newRange[0] <= 2 && m.newRange[1] >= 2,
    ),
  );
  const b = pr.commit({ f: "1\n2\nY\n" });
  assert.deepEqual((await signalOf(pr.at([base, a1, a2, b]))).entries, [
    {
      path: "f",
      headPath: "f",
      status: "changed",
      lines: 1,
      groups: [
        {
          since: `since:${a2}`,
          path: "f",
          viewPath: "f",
          rows: [left(2)],
          viewRows: [left(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
});

void test("items group by the review revision, newest first, and files sort by path", async (t) => {
  const pr = setup(t, "purr-csr-groups-");
  const base = pr.commit({ "a.ts": "1\n2\n3\n", "b.ts": "1\n2\n3\n" }, "base");
  const a1 = pr.commit({ "a.ts": "1\nX1\n2\n3\n", "b.ts": "1\nX1\n2\n3\n" });
  await pr.check(pr.at([base, a1]), "a.ts");
  await pr.check(pr.at([base, a1]), "b.ts");
  const a2 = pr.commit({ "a.ts": "1\nX1\n2\nX2\n3\n" });
  await pr.check(pr.at([base, a1, a2]), "a.ts", a2);
  const b = pr.commit({ "a.ts": "1\n2\n3\n", "b.ts": "1\n2\n3\nZ\n" });
  const result = await signalOf(pr.at([base, a1, a2, b]));
  assert.deepEqual(result.entries, [
    {
      path: "a.ts",
      headPath: null,
      status: "changed",
      lines: 2,
      groups: [
        {
          since: `since:${a2}`,
          path: "a.ts",
          viewPath: "a.ts",
          rows: [left(4)],
          viewRows: [left(4)],
        },
        {
          since: `since:${a1}`,
          path: "a.ts",
          viewPath: "a.ts",
          rows: [left(2)],
          viewRows: [left(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
    {
      path: "b.ts",
      headPath: "b.ts",
      status: "changed",
      lines: 1,
      groups: [
        {
          since: `since:${a1}`,
          path: "b.ts",
          viewPath: "b.ts",
          rows: [left(2)],
          viewRows: [left(2)],
        },
      ],
      renamedFrom: null,
      modeFrom: null,
      headMode: null,
    },
  ]);
  assert.deepEqual([...result.outstanding], [["b.ts", 1]]);
});

void test("a reviewed file renamed by a later push and then edited stands out under its head path", async (t) => {
  const pr = setup(t, "purr-csr-rename-");
  const body = "l1\nl2\nl3\nl4\nl5\nl6\nl7\nl8\n";
  const base = pr.commit({ "f.ts": body }, "base");
  const a = pr.commit({ "f.ts": body.replace("l1\n", "l1\nX\n") });
  await pr.check(pr.at([base, a]), "f.ts");
  const b = pr.commit({ "f.ts": null, "g.ts": `${body}Z\n` });
  const result = await signalOf(pr.at([base, a, b]));
  assert.deepEqual(result.entries, [
    {
      path: "f.ts",
      headPath: "g.ts",
      status: "changed",
      lines: 1,
      groups: [
        {
          since: `since:${a}`,
          path: "f.ts",
          viewPath: "g.ts",
          rows: [left(2)],
          viewRows: [left(2)],
        },
      ],
      renamedFrom: "f.ts",
      modeFrom: null,
      headMode: "100644",
    },
  ]);
  // Outstanding adds 1 for the rename item (spec 2026-10-01 §3, §5)
  assert.deepEqual([...result.outstanding], [["g.ts", 2]]);
});

void test("a whitespace-only push over a reviewed line stands out", async (t) => {
  const pr = setup(t, "purr-csr-whitespace-");
  const base = pr.commit({ f: "a\n" }, "base");
  const a = pr.commit({ f: "a\n  x\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "a\nx\n" });
  assert.deepEqual(
    (await signalOf(pr.at([base, a, b]))).entries.map((e) => e.groups),
    [[{ since: `since:${a}`, path: "f", viewPath: "f", rows: [left(2)], viewRows: [left(2)] }]],
  );
});

void test("a record with a blob git cannot read raises nothing", async (t) => {
  const pr = setup(t, "purr-csr-bogus-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\n" });
  const b = pr.commit({ f: "1\n2\n" });
  pr.state.marks = [
    {
      id: "bogus",
      oldBlob: blobAt(pr.root, base, "f"),
      newBlob: "f".repeat(40),
      oldRange: null,
      newRange: [2, 2],
      markedAt: a,
      path: "f",
      identityAt: a,
    },
  ];
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b]))).entries, []);
});

void test("when git cannot answer, no signal shows and the next call asks again", async (t) => {
  const pr = setup(t, "purr-csr-missing-dir-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\nY\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\nY\n" });
  const s = { ...pr.at([base, a, b]), dir: join(pr.root, "missing") };
  assert.deepEqual((await changedSinceReview(s)).entries, []);
  s.dir = pr.root;
  assert.equal((await changedSinceReview(s)).entries.length, 1);
});

void test("a PR with no review from an earlier push runs no git for the signal", async (t) => {
  const pr = setup(t, "purr-csr-no-git-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\n2\n" });
  const b = pr.commit({ f: "1\nX\n2\nY\n" });
  const gits = flakyCatFile(t);
  let before = gits.calls();
  assert.deepEqual((await changedSinceReview(pr.at([base, a, b]))).entries, []);
  assert.equal(gits.calls(), before, "no review");
  const s = pr.at([base, a, b]);
  await pr.check(s, "f");
  before = gits.calls();
  assert.deepEqual((await changedSinceReview(s)).entries, []);
  assert.equal(gits.calls(), before, "reviewed at head only");
});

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
