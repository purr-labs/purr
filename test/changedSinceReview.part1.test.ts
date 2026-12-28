// The changed-since-review signal (spec §5): a reviewed line a later push
// took away stands out until the change that did it is reviewed, in any
// view and in any order. It never fires for code nobody reviewed, code the
// base absorbed, a push that put the reviewed code back, or a review a
// force-push stranded.

import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type { Commit } from "./helpers/reviewScenario.ts";
import type { Mark } from "@purr/api-types";
import { flakyCatFile } from "./helpers/flakyGit.ts";
import { blobAt } from "./helpers/prServer.ts";
import type { Session } from "../src/review.ts";
import { git, resolve, setup, signalOf, withoutItems, type Pr } from "./helpers/sinceReview.ts";
import { changedSinceReview } from "../src/changedSinceReview.ts";

import { applyReviewWrite } from "../src/reviewWrites.ts";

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
  assert.deepEqual(withoutItems(result.entries), [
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

void test("reviewing lines on either side of a removed line leaves that one standing", async (t) => {
  const pr = setup(t, "purr-csr-around-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nopen()\nguard()\nclose()\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\n" });
  const s = pr.at([base, a, b]);
  await resolve(s, b);
  const mark = (...lines: number[]): Promise<unknown> =>
    applyReviewWrite(s, {
      scope: b,
      expectedHead: b,
      changes: lines.map((line) => ({ path: "f", ...left(line), on: true })),
      mode: "shown",
    });
  await mark(2, 4);
  const [entry] = (await changedSinceReview(s)).entries;
  assert.equal(entry?.lines, 1);
  assert.deepEqual(
    entry.items.map((item) => [item.count, item.left, item.done]),
    [
      [
        3,
        1,
        [
          [1, 1],
          [3, 3],
        ],
      ],
    ],
  );
  await mark(3);
  assert.deepEqual((await changedSinceReview(s)).entries, []);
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

/** A commit of the checked-out branch's files as `files`, with these parents. */
const mergeOf = (pr: Pr, files: Commit, parents: readonly string[]): string => {
  const tree = git(pr.root, "rev-parse", `${pr.commit(files)}^{tree}`);
  const merge = git(
    pr.root,
    "commit-tree",
    tree,
    ...parents.flatMap((parent) => ["-p", parent]),
    "-m",
    "merge",
  );
  git(pr.root, "checkout", "-q", "--detach", merge);
  return merge;
};

/** What stands out, by path: a file back at its base too, which `outstanding` leaves out. */
const standingIn = async (s: Session): Promise<[string, number][]> =>
  (await signalOf(s)).entries.map((e) => [e.headPath ?? e.path, e.lines]);

void test("a removal reviewed on a parallel branch does not clear an equal line's, in whatever order the commits are listed", async (t) => {
  const publish = "function publish() {\n  write();\n}\n";
  const published = "function publish() {\n  authorize();\n  write();\n}\n";
  for (const order of ["a first", "b first"] as const) {
    const pr = setup(t, "purr-csr-parallel-");
    const base = pr.commit({ f: publish }, "base");
    const a = pr.commit({ f: published });
    await pr.check(pr.at([base, a]), "f");
    git(pr.root, "checkout", "-q", "--detach", base);
    const b1 = pr.commit({ f: "function preview() {\n  authorize();\n  render();\n}\n" });
    const b2 = pr.commit({ f: "function preview() {\n  render();\n}\n" });
    const merge = mergeOf(pr, { f: publish }, [a, b2]);
    const s = await pr.atResolved([base, ...(order === "a first" ? [a, b1] : [b1, a]), b2, merge]);
    assert.deepEqual(await standingIn(s), [["f", 1]], order);
    await resolve(s, b2);
    await pr.check(s, "f", b2);
    assert.deepEqual(await standingIn(s), [["f", 1]], order);
  }
});

void test("reviewing another line of the same version on a parallel branch does not make its removals count", async (t) => {
  const publish = "function publish() {\n  write();\n}\n";
  const published = "function publish() {\n  authorize();\n  write();\n}\nconst tag = 1;\n";
  const preview = (body: string): string => `function preview() {\n${body}  render();\n}\n`;
  const pr = setup(t, "purr-csr-other-line-");
  const base = pr.commit({ f: publish }, "base");
  const mark = (s: Session, scope: string, line: number): Promise<unknown> =>
    applyReviewWrite(s, {
      scope,
      expectedHead: scope,
      changes: [{ path: "f", side: "RIGHT", start: line, end: line, on: true }],
      mode: "shown",
    });
  const a = pr.commit({ f: published, a: "x\n" });
  await mark(pr.at([base, a]), a, 2);
  git(pr.root, "checkout", "-q", "--detach", base);
  const b1 = pr.commit({ f: published, b: "x\n" });
  const b2 = pr.commit({ f: preview("  authorize();\n"), b: "x\n" });
  const b3 = pr.commit({ f: preview(""), b: "x\n" });
  const merge = mergeOf(pr, { f: `${publish}const tag = 1;\n`, a: "x\n", b: "x\n" }, [a, b3]);
  const s = await pr.atResolved([base, a, b1, b2, b3, merge]);
  await resolve(s, b3);
  await pr.check(s, "f", b3);
  assert.deepEqual(await standingIn(s), [["f", 1]]);
  // Nor when what is reviewed of that other line is from before a force-push.
  const blob = git(pr.root, "rev-parse", `${b1}:f`);
  pr.state.saved = [
    {
      id: "tag",
      reviewedAt: b1,
      reviewedPath: "f",
      path: "f",
      identityAt: merge,
      markedAt: merge,
      after: { blob, lines: [[5, 5]] },
      before: { blob: git(pr.root, "rev-parse", `${base}:f`), lines: [] },
      base: null,
    },
  ];
  const withSaved = await pr.atResolved([base, a, b1, b2, b3, merge]);
  assert.deepEqual(await standingIn(withSaved), [["f", 1]]);
  // Nor when the line itself is, too: the review on this branch is still one that nothing answers.
  pr.state.saved = pr.state.saved.map((saved) => ({
    ...saved,
    after: {
      blob,
      lines: [
        [2, 2],
        [5, 5],
      ],
    },
  }));
  const withBoth = await pr.atResolved([base, a, b1, b2, b3, merge]);
  assert.deepEqual(await standingIn(withBoth), [["f", 1]]);
  pr.state.saved = [];
  await resolve(s, b1);
  await mark(s, b1, 5);
  assert.deepEqual(await standingIn(s), [["f", 1]]);
  // The line itself, seen on that branch too: now the removals built on it say what became of it.
  await mark(s, b1, 2);
  assert.deepEqual(await standingIn(s), []);
});

void test("a removal reviewed since a commit that is gone does not clear an equal line reviewed before the rewrite", async (t) => {
  const pr = setup(t, "purr-csr-since-gone-");
  const base = pr.commit({ f: "function publish() {\n  write();\n}\n" }, "base");
  const reviewed = pr.commit({ f: "function publish() {\n  authorize();\n  write();\n}\n" });
  const gone = pr.commit({ f: "function preview() {\n  authorize();\n  render();\n}\n" });
  git(pr.root, "checkout", "-q", "--detach", base);
  const c1 = pr.commit({ g: "x\n" });
  const c2 = pr.commit({ f: "function preview() {\n  render();\n}\n" });
  const blobIn = (rev: string): string => git(pr.root, "rev-parse", `${rev}:f`);
  pr.state.saved = [
    {
      id: "saved",
      reviewedAt: reviewed,
      reviewedPath: "f",
      path: "f",
      identityAt: c2,
      markedAt: c2,
      after: { blob: blobIn(reviewed), lines: [[2, 2]] },
      before: { blob: blobIn(base), lines: [] },
      base: blobIn(base),
    },
  ];
  const s = pr.at([base, c1, c2]);
  assert.deepEqual(await standingIn(s), [["f", 1]]);
  s.reviewCommits = [gone];
  await resolve(s, `since:${gone}`);
  await pr.check(s, "f", `since:${gone}`);
  assert.equal(
    pr.state.marks.some((m) => m.oldBlob === blobIn(gone)),
    true,
  );
  assert.deepEqual(await standingIn(s), [["f", 1]]);
});

void test("a removal reviewed after a merge clears a line reviewed on either branch it joined", async (t) => {
  for (const reviewed of ["first", "second"] as const) {
    const pr = setup(t, "purr-csr-joined-");
    const base = pr.commit({ f: "1\n2\n" }, "base");
    const a = pr.commit({ f: "1\nX\n2\n" });
    await pr.check(pr.at([base, a]), "f");
    git(pr.root, "checkout", "-q", "--detach", base);
    const b = pr.commit({ f: "1\n2\n", g: "g\n" });
    // The merge's own version of f differs, so only the line map can reach what was reviewed.
    const files = { f: "0\n1\nX\n2\n", g: "g\n" };
    const merge = mergeOf(pr, files, reviewed === "first" ? [a, b] : [b, a]);
    const gone = pr.commit({ f: "0\n1\n2\n", g: "g\n" });
    const s = await pr.atResolved([base, a, b, merge, gone]);
    assert.deepEqual(await standingIn(s), [["f", 1]], reviewed);
    await resolve(s, gone);
    await pr.check(s, "f", gone);
    assert.deepEqual(await standingIn(s), [], reviewed);
  }
});

void test("a removal reviewed in a commit a force-push replaced counts only if it was built on the reviewed one", async (t) => {
  const plain = "1\n2\n3\n";
  const reviewed = "1\nX\n2\n3\n";
  for (const [where, expected] of [
    ["on top", []],
    ["beside", [["f", 1]]],
  ] as const) {
    const pr = setup(t, "purr-csr-replaced-");
    const base = pr.commit({ f: plain }, "base");
    const a = pr.commit({ f: reviewed, a: "x\n" });
    await pr.check(pr.at([base, a]), "f");
    if (where === "beside") git(pr.root, "checkout", "-q", "--detach", base);
    // Another version than the reviewed one, so only the line map can reach it.
    const start = pr.commit({ f: `0\n${reviewed}` });
    const gone = pr.commit({ f: `0\n${plain}` });
    /** The PR's commits up to `tip`, with `a`'s branch merged in when it is another one. */
    const upTo = (tip: string): string[] => [
      base,
      a,
      start,
      tip,
      ...(where === "beside" ? [mergeOf(pr, { a: "x\n" }, [a, tip])] : []),
    ];
    const s = await pr.atResolved(upTo(gone));
    await resolve(s, gone);
    await pr.check(s, "f", gone);
    git(pr.root, "checkout", "-q", "--detach", start);
    const again = pr.commit({ f: `0\n${plain}`, g: "g\n" });
    const pushed = await pr.atResolved(upTo(again));
    assert.deepEqual(await standingIn(pushed), expected, where);
  }
});

void test("a version reviewed on two branches is cleared by a removal reviewed on either", async (t) => {
  for (const branch of ["first", "second"] as const) {
    const pr = setup(t, "purr-csr-both-");
    const base = pr.commit({ f: "1\n2\n" }, "base");
    const reviewed = "1\nX\n2\n";
    const line = async (name: string): Promise<string[]> => {
      git(pr.root, "checkout", "-q", "--detach", base);
      const same = pr.commit({ f: reviewed, [name]: "x\n" });
      const s = pr.at([base, same]);
      await pr.check(s, "f", same);
      const edited = pr.commit({ f: `0\n${reviewed}`, [name]: "x\n" });
      return [same, edited, pr.commit({ f: "0\n1\n2\n", [name]: "x\n" })];
    };
    const a = await line("a");
    const b = await line("b");
    const merge = mergeOf(pr, { f: "0\n1\n2\n", a: "x\n", b: "x\n" }, [a[2]!, b[2]!]);
    const s = await pr.atResolved([base, ...a, ...b, merge]);
    assert.deepEqual(await standingIn(s), [["f", 1]], branch);
    const gone = (branch === "first" ? a : b)[2]!;
    await resolve(s, gone);
    await pr.check(s, "f", gone);
    assert.deepEqual(await standingIn(s), [], branch);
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
    withoutItems((await signalOf(s)).entries).map((e) => e.groups),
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
  assert.deepEqual(withoutItems(result.entries), [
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
  assert.deepEqual(withoutItems((await signalOf(added.at([base, a, b]))).entries), [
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
  assert.deepEqual(withoutItems(result.entries), [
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
  assert.deepEqual(withoutItems((await signalOf(s)).entries), [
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
  assert.deepEqual(withoutItems((await signalOf(s)).entries), [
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
  assert.deepEqual(withoutItems((await signalOf(s)).entries), [
    {
      // All changes has no row for it, so it goes by the name it has now.
      path: "g",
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

void test("a gone line whose identical neighbour's removal was reviewed clears, if it still stood then", async (t) => {
  // The first push takes the line above with the first of the equal lines, reviewed as such; the
  // second puts it back, and its diff takes the last ones instead.
  for (const [equal, afterFirst, afterSecond, standing] of [
    [2, 1, 1, 0],
    // Both were gone at the first push, and one was reviewed.
    [2, 0, 1, 1],
    // The other went at the second.
    [2, 1, 0, 1],
    // One reviewed line answers for one.
    [3, 2, 1, 1],
  ] as const) {
    const pr = setup(t, "purr-csr-gone-run-");
    const ticks = (n: number): string => "tick();\n".repeat(n);
    const base = pr.commit({ f: "a\nb\n" }, "base");
    const a = pr.commit({ f: `a\n${ticks(equal)}b\n` });
    await pr.check(pr.at([base, a]), "f");
    const b = pr.commit({ f: `${ticks(afterFirst)}b\n` });
    const at = pr.at([base, a, b]);
    const scope = `since:${a}`;
    await resolve(at, scope);
    const changes = [{ path: "f", ...left(1, 2), on: true }];
    await applyReviewWrite(at, { scope, expectedHead: b, changes, mode: "shown" });
    const c = pr.commit({ f: `a\n${ticks(afterSecond)}b\n` });
    const { entries } = await signalOf(pr.at([base, a, b, c]));
    const removed = entries.flatMap(({ items }) => items.filter((i) => i.kind === "removed"));
    assert.equal(
      removed.reduce((sum, item) => sum + item.left, 0),
      standing,
      `${String(equal)}, ${String(afterFirst)}, ${String(afterSecond)}`,
    );
  }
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
  assert.deepEqual(withoutItems((await signalOf(pr.at([base, a1, a2, b]))).entries), [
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
  assert.deepEqual(withoutItems(result.entries), [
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
  assert.deepEqual(withoutItems(result.entries), [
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
    withoutItems((await signalOf(pr.at([base, a, b]))).entries).map((e) => e.groups),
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
