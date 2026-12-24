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
import type { Mark } from "@purr/api-types";
import { commitTree, type Commit } from "./helpers/reviewScenario.ts";
import { flakyCatFile } from "./helpers/flakyGit.ts";
import { blobAt, initRepo, sessionFor } from "./helpers/prServer.ts";
import { tmpDir } from "./helpers/tmp.ts";
import { changedSinceReview, ensureSignalScopes } from "../src/changedSinceReview.ts";

import { warmMergeCommits, type Session } from "../src/review.ts";
import { ensureScope } from "../src/scopeResolver.ts";
import { parseScope } from "@purr/scope";
import { applyReviewWrite } from "../src/reviewWrites.ts";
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

void test("a moved line stands reviewed when a later push edits something else", async (t) => {
  const pr = setup(t, "purr-csr-moved-");
  const calls = Array.from({ length: 20 }, (_, i) => `call${i}();`);
  const wrapped = ["if (ready) {", ...calls.map((c) => `  ${c}`), "}", "x();"];
  const text = (lines: string[]) => `${lines.join("\n")}\n`;
  const base = pr.commit({ "f.ts": text(["x();", ...calls]) }, "base");
  const a = pr.commit({ "f.ts": text(wrapped) });
  await pr.check(pr.at([base, a]), "f.ts");
  // Only the deletion of the first line is reviewed; git alone keeps that line.
  const deletion = pr.state.marks.find((m) => m.oldRange?.[0] === 1);
  assert.ok(deletion);
  pr.state.marks = [{ ...deletion, oldRange: [1, 1], newRange: null }];
  const b = pr.commit({ "f.ts": text([...wrapped, "tail();"]) });
  assert.deepEqual((await signalOf(pr.at([base, a, b]))).entries, []);
});

void test("a restored block stands out whichever of its two places a diff puts it in", async (t) => {
  const pr = setup(t, "purr-csr-slide-");
  const block = "if (a) {\n  run();\n}\n";
  const base = pr.commit({ f: `top\n${block}${block}end\n` }, "base");
  const a = pr.commit({ f: `top\n${block}end\n` });
  const mark = (oldRange: [number, number]): Mark => ({
    id: "hand",
    oldBlob: blobAt(pr.root, base, "f"),
    newBlob: blobAt(pr.root, a, "f"),
    oldRange,
    newRange: null,
    markedAt: a,
    path: "f",
    identityAt: a,
  });
  const b = pr.commit({ f: `top\n${block}${block}end\nmore\n` });
  for (const oldRange of [
    [2, 4],
    [3, 5],
    [5, 7],
  ] as [number, number][]) {
    pr.state.marks = [mark(oldRange)];
    const { entries } = await signalOf(pr.at([base, a, b]));
    assert.deepEqual(entries[0]?.groups[0]?.rows, [right(...oldRange)]);
  }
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
