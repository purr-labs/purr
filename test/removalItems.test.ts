// How the changed-since signal groups its lines into items: what stood together is one item,
// known by an identity that lasts while it stands, with a version that says what it holds.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { RemovalItem } from "@purr/api-types";

import { applyReviewWrite } from "../src/reviewWrites.ts";
import { summary, type Session } from "../src/review.ts";
import { git, resolve, setup, signalOf } from "./helpers/sinceReview.ts";

const itemsOf = async (s: Session, path = "f"): Promise<RemovalItem[]> => {
  const { entries } = await signalOf(s);
  return entries.find((e) => (e.headPath ?? e.path) === path)?.items ?? [];
};

/** Marks lines of `path` reviewed in `scope`, whose right side is `head`. */
const mark = async (
  s: Session,
  scope: string,
  side: "LEFT" | "RIGHT",
  start: number,
  end = start,
  path = "f",
): Promise<void> => {
  await resolve(s, scope);
  await applyReviewWrite(s, {
    scope,
    expectedHead: scope === "head" || scope.startsWith("since:") ? s.head : scope,
    changes: [{ path, side, start, end, on: true }],
    mode: "shown",
  });
};

const ranges = (item: RemovalItem | undefined): [number, number][] =>
  item?.placements.flatMap((p) => p.look) ?? [];

void test("a removed run is one item, with its count and first line", async (t) => {
  const pr = setup(t, "purr-items-run-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\nY\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\n" });
  const items = await itemsOf(pr.at([base, a, b]));
  assert.deepEqual(
    items.map((i) => [i.kind, i.count, i.left, i.done, i.firstLine]),
    [["removed", 2, 2, [], "X"]],
  );
});

void test("reviewing part of a run keeps the item, its identity and its version", async (t) => {
  const pr = setup(t, "purr-items-part-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\nY\nZ\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\n" });
  const s = pr.at([base, a, b]);
  const [before] = await itemsOf(s);
  await mark(s, b, "LEFT", 3);
  const after = await itemsOf(s);
  assert.equal(after.length, 1);
  assert.deepEqual([after[0]!.id, after[0]!.version], [before!.id, before!.version]);
  assert.deepEqual([after[0]!.count, after[0]!.left, after[0]!.done], [3, 2, [[2, 2]]]);
});

void test("a deletion git joined with an edit is an item of its own beside the rewrite", async (t) => {
  const pr = setup(t, "purr-items-mixed-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nconst limit = 10;\naudit(user);\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\nconst limit = 20;\n2\n" });
  const items = await itemsOf(pr.at([base, a, b]));
  assert.deepEqual(
    items.map((i) => [i.kind, i.firstLine]),
    [
      ["rewritten", "const limit = 10;"],
      ["removed", "audit(user);"],
    ],
  );
});

void test("a rewrite belongs to the first new line of the edit that took its place", async (t) => {
  const pr = setup(t, "purr-items-rewrite-place-");
  // `keep` is a line of the base that the edit brings back beside the new one.
  const base = pr.commit({ f: "1\nkeep = true\n2\n" }, "base");
  const a = pr.commit({ f: "1\nconst limit = 10;\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "0\n1\nkeep = true\nconst limit = 20;\n2\n" });
  const item = (await itemsOf(pr.at([base, a, b]))).find((i) => i.kind === "rewritten");
  assert.deepEqual(
    item?.placements.map((p) => [p.key, p.above, p.owner, p.headLine]),
    [["RIGHT:4", { side: "RIGHT", line: 4 }, { side: "RIGHT", line: 4 }, 4]],
  );
});

void test("a place says whether its lines are changes in the view, hiding whitespace or not", async (t) => {
  const pr = setup(t, "purr-items-on-changed-");
  const base = pr.commit({ f: "1\n  run(alpha, beta);\n2\nsaw(this);\n3\n" }, "base");
  const a = pr.commit({ f: "1\nrun(alpha, gamma);\n2\n3\n" });
  await pr.check(pr.at([base, a]), "f");
  // One line now differs from the base in its indentation only; a deleted one is back.
  const b = pr.commit({ f: "1\nrun(alpha, beta);\n2\nsaw(this);\n3\n" });
  const s = pr.at([base, a, b]);
  const seen = async (mode: "shown" | "hidden"): Promise<unknown> => {
    const { changedSinceReview: entries, size } = await summary(s, mode);
    return [
      entries[0]!.lines,
      size.total,
      entries[0]!.items.map(({ kind, placements }) => [kind, placements.map((p) => p.onChanged)]),
    ];
  };
  // Shown: a deleted and an added line, and the restored one. The rewritten line is read as the added.
  assert.deepEqual(await seen("shown"), [
    2,
    3,
    [
      ["rewritten", [true]],
      ["back", [false]],
    ],
  ]);
  // Hidden: no change to read, so it is a line of its own.
  assert.deepEqual(await seen("hidden"), [
    2,
    2,
    [
      ["rewritten", [false]],
      ["back", [false]],
    ],
  ]);
  // The one answer is not changed by the other.
  assert.deepEqual(await seen("shown"), [
    2,
    3,
    [
      ["rewritten", [true]],
      ["back", [false]],
    ],
  ]);
});

void test("the same text removed from two places is two items, and clearing one leaves the other", async (t) => {
  const pr = setup(t, "purr-items-twice-");
  const base = pr.commit({ f: "1\n2\n3\n4\n" }, "base");
  const a = pr.commit({ f: "1\nreturn false;\n2\n3\nreturn false;\n4\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\n3\n4\n" });
  const s = pr.at([base, a, b]);
  const items = await itemsOf(s);
  assert.equal(new Set(items.map((i) => i.id)).size, 2);
  await mark(s, b, "LEFT", 2);
  assert.deepEqual(
    (await itemsOf(s)).map((i) => i.id),
    [items[1]!.id],
  );
});

void test("brackets and blanks join the removal beside them", async (t) => {
  const pr = setup(t, "purr-items-brackets-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\n\nif (x) {\n  stop();\n}\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\n2\n" });
  assert.deepEqual(
    (await itemsOf(pr.at([base, a, b]))).map((i) => [i.count, i.firstLine]),
    [[4, "if (x) {"]],
  );
});

void test("lines two reviews covered are one item, and a second review keeps its identity", async (t) => {
  const pr = setup(t, "purr-items-again-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\nY\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "0\n1\nX\nY\n2\n" });
  const c = pr.commit({ f: "0\n1\n2\n" });
  const s = pr.at([base, a, b, c]);
  const [before] = await itemsOf(s);
  await mark(pr.at([base, a, b]), "head", "RIGHT", 3, 4);
  const after = await itemsOf(s);
  assert.deepEqual(
    after.map((i) => [i.id, i.version, i.count]),
    [[before!.id, before!.version, 2]],
  );
});

void test("a line that joins the item keeps its id and changes its version", async (t) => {
  const pr = setup(t, "purr-items-join-");
  const base = pr.commit({ f: "1\n2\n" }, "base");
  const a = pr.commit({ f: "1\nX\nY\n2\n" });
  await mark(pr.at([base, a]), "head", "RIGHT", 2);
  const b = pr.commit({ f: "1\n2\n" });
  const s = pr.at([base, a, b]);
  const [before] = await itemsOf(s);
  assert.equal(before!.count, 1);
  await mark(s, a, "RIGHT", 3);
  const [after] = await itemsOf(s);
  assert.equal(after!.count, 2);
  assert.equal(after!.id, before!.id);
  assert.notEqual(after!.version, before!.version);
});

void test("a later push elsewhere, a rename and a merge keep the identity", async (t) => {
  const pr = setup(t, "purr-items-later-");
  const body = Array.from({ length: 20 }, (_, i) => `line ${String(i)}`).join("\n");
  const base = pr.commit({ f: `${body}\n` }, "base");
  const a = pr.commit({ f: `${body}\nX\nend\n` });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: `${body}\nend\n` });
  const [first] = await itemsOf(pr.at([base, a, b]));
  const c = pr.commit({ f: `top\n${body}\nend\n` });
  const [pushed] = await itemsOf(pr.at([base, a, b, c]));
  assert.deepEqual([pushed!.id, pushed!.version], [first!.id, first!.version]);
  git(pr.root, "mv", "f", "g");
  git(pr.root, "commit", "-qm", "rename");
  const d = git(pr.root, "rev-parse", "HEAD");
  const [renamed] = await itemsOf(pr.at([base, a, b, c, d]), "g");
  assert.deepEqual([renamed!.id, renamed!.version], [first!.id, first!.version]);
  git(pr.root, "checkout", "-q", base);
  const newBase = pr.commit({ other: "o\n" }, "main moves");
  git(pr.root, "checkout", "-q", d);
  git(pr.root, "merge", "-q", "--no-edit", newBase);
  const m = git(pr.root, "rev-parse", "HEAD");
  const [merged] = await itemsOf(await pr.atResolved([newBase, a, b, c, d, m]), "g");
  assert.deepEqual([merged!.id, merged!.version], [first!.id, first!.version]);
});

void test("a deleted line known to be back is one item that says where it is", async (t) => {
  const pr = setup(t, "purr-items-back-");
  const base = pr.commit({ f: "1\nD\n2\n" }, "base");
  const a = pr.commit({ f: "1\n2\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "1\nD\n2\n" });
  const [item] = await itemsOf(pr.at([base, a, b]));
  assert.deepEqual([item!.kind, item!.count, item!.left, item!.firstLine], ["back", 1, 1, "D"]);
  assert.deepEqual(ranges(item), [[2, 2]]);
});

/** One word per line: base, reviewed deletion, head. */
const words = (text: string): string => `${text.split(" ").join("\n")}\n`;

void test("a deleted line that may be back is left until every place is reviewed", async (t) => {
  const pr = setup(t, "purr-items-check-");
  const base = pr.commit({ f: words("send; c b a log; a end") }, "base");
  const a = pr.commit({ f: words("send; a log; end") });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: words("send; b log; a end") });
  const s = pr.at([base, a, b]);
  const checkOf = async () => (await itemsOf(s)).find((i) => i.kind === "check");
  const item = await checkOf();
  assert.deepEqual(ranges(item), [
    [2, 2],
    [4, 4],
  ]);
  await mark(s, `since:${a}`, "RIGHT", 2);
  const half = await checkOf();
  assert.deepEqual([half!.id, half!.version, half!.left], [item!.id, item!.version, 1]);
  assert.deepEqual(
    half!.placements.map((p) => p.left),
    [0, 1],
  );
  await mark(s, `since:${a}`, "RIGHT", 4);
  assert.equal(await checkOf(), undefined);
});

void test("each deleted line keeps its own places: one can be done and its neighbour not", async (t) => {
  const pr = setup(t, "purr-items-places-");
  const base = pr.commit({ f: words("send; a a send; b b a end") }, "base");
  const a = pr.commit({ f: words("a send; log; b b end") });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: words("send; a b a a end") });
  const s = pr.at([base, a, b]);
  const checkOf = async () => (await itemsOf(s)).find((i) => i.kind === "check");
  // Line 1 asks for 2 and 4, line 2 for 2, 4 and 5.
  const item = await checkOf();
  assert.deepEqual(
    [item!.count, item!.left, ranges(item)],
    [
      2,
      2,
      [
        [2, 2],
        [4, 5],
      ],
    ],
  );
  await mark(s, `since:${a}`, "RIGHT", 2);
  await mark(s, `since:${a}`, "RIGHT", 4);
  const half = await checkOf();
  assert.deepEqual([half!.left, half!.done], [1, [[1, 1]]]);
  assert.deepEqual(
    half!.placements.map((p) => p.left),
    [0, 1],
  );
});

void test("a file deleted and made again under its path is another file", async (t) => {
  const pr = setup(t, "purr-items-refile-");
  const base = pr.commit({ o: "o\n" }, "base");
  const a = pr.commit({ f: "one\ntwo\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: null });
  const gone = await signalOf(pr.at([base, a, b]));
  const c = pr.commit({ f: "quite\ndifferent\ntext\n" });
  await pr.check(pr.at([base, a, b, c]), "f", c);
  const d = pr.commit({ f: "quite\ntext\n" });
  const again = await signalOf(pr.at([base, a, b, c, d]));
  assert.equal(gone.entries.length, 1);
  assert.equal(new Set(again.entries.map((e) => e.fileId)).size, again.entries.length);
  assert.ok(again.entries.some((e) => e.fileId === gone.entries[0]!.fileId));
  assert.ok(again.entries.some((e) => e.fileId !== gone.entries[0]!.fileId));
});

void test("every standing line is in exactly one item", async (t) => {
  const pr = setup(t, "purr-items-sum-");
  const base = pr.commit({ f: "1\n2\n3\n" }, "base");
  const a = pr.commit({ f: "A\n1\nB\nC\n2\n{\n}\n3\nlet d = 1;\n" });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: "A\n1\nB\nC\nE\n2\n{\n}\n3\nlet d = 1;\n" });
  await pr.check(pr.at([base, a, b]), "f");
  const c = pr.commit({ f: "1\nC\n2\n3\nlet d = 2;\n" });
  const { entries } = await signalOf(pr.at([base, a, b, c]));
  const [entry] = entries;
  assert.equal(
    entry!.items.reduce((sum, i) => sum + i.left, 0),
    entry!.lines,
  );
});
