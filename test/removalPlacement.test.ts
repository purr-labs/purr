// Where an item goes in All changes, and the changed line it belongs to, whose tick covers it.

import { test } from "node:test";
import type { TestContext } from "node:test";
import assert from "node:assert/strict";
import type { RemovalItem } from "@purr/api-types";

import { applyReviewWrite } from "../src/reviewWrites.ts";
import { setup, signalOf } from "./helpers/sinceReview.ts";

/** One word per line. */
const words = (text: string): string => (text === "" ? "" : `${text.split(" ").join("\n")}\n`);

/** Reviews all of `reviewed` against `base`, pushes `head`, and returns the file's items. */
const itemsAfter = async (
  t: TestContext,
  base: string,
  reviewed: string,
  head: string | null,
): Promise<RemovalItem[]> => {
  const pr = setup(t, "purr-place-");
  const o = pr.commit(base === "" ? { other: "o\n" } : { f: words(base) }, "base");
  const a = pr.commit({ f: words(reviewed) });
  await pr.check(pr.at([o, a]), "f");
  const b = pr.commit({ f: head === null ? null : words(head) });
  return (await signalOf(pr.at([o, a, b]))).entries.flatMap((e) => e.items);
};

const placesOf = (items: readonly RemovalItem[]) =>
  items.flatMap((i) =>
    i.placements.map((p) => [
      i.firstLine,
      i.kind,
      p.key,
      p.owner && `${p.owner.side}:${String(p.owner.line)}`,
    ]),
  );

void test("above the first line, between two changes and after the last line", async (t) => {
  const items = await itemsAfter(
    t,
    "1 2 3 4 5 6 7 8 9",
    "top 1 2 3 4 mid 5 6 7 8 9 end",
    "1 2 3 4 5 6 7 8 9",
  );
  // The file is back to what the base has: no row, and nothing to belong to.
  assert.deepEqual(placesOf(items), [
    ["top", "removed", "RIGHT:1", null],
    ["mid", "removed", "RIGHT:5", null],
    ["end", "removed", "RIGHT:10", null],
  ]);
  assert.deepEqual(
    items.flatMap((i) => i.placements.map((p) => p.headLine)),
    [1, 5, 10],
  );
});

void test("several removals between two hunks stay separate", async (t) => {
  const items = await itemsAfter(
    t,
    "1 2 3 4 5 6 7 8 9 10 11 12",
    "new 1 2 3 4 5 x 6 7 y 8 9 10 11 12",
    "new 1 2 3 4 5 6 7 8 9 10 11 12",
  );
  assert.deepEqual(placesOf(items), [
    ["x", "removed", "RIGHT:7", null],
    ["y", "removed", "RIGHT:9", null],
  ]);
});

void test("before a deleted base line it stood above, in the old order", async (t) => {
  const items = await itemsAfter(t, "1 B 2", "1 x B 2", "1 2");
  assert.deepEqual(placesOf(items), [["x", "removed", "LEFT:2", "LEFT:2"]]);
  assert.equal(items[0]!.placements[0]!.headLine, 2);
});

void test("after a deleted base line it stood below", async (t) => {
  const items = await itemsAfter(t, "1 B 2", "1 B x 2", "1 2");
  assert.deepEqual(placesOf(items), [["x", "removed", "RIGHT:2", "LEFT:2"]]);
});

void test("joined with an edit, above the block's first new line, on either side of it", async (t) => {
  for (const reviewed of ["1 audit(user) log(old,value) 2", "1 log(old,value) audit(user) 2"]) {
    const items = await itemsAfter(t, "1 2", reviewed, "1 log(fresh,old,value) 2");
    assert.deepEqual(
      placesOf(items).filter(([, kind]) => kind === "removed"),
      [["audit(user)", "removed", "RIGHT:2", "RIGHT:2"]],
      reviewed,
    );
  }
  const both = await itemsAfter(
    t,
    "1 2",
    "1 audit(user) log(old,value) notify(team) 2",
    "1 log(fresh,old,value) 2",
  );
  assert.deepEqual(placesOf(both), [
    ["audit(user)", "removed", "RIGHT:2", "RIGHT:2"],
    ["log(old,value)", "rewritten", "RIGHT:2", "RIGHT:2"],
    ["notify(team)", "removed", "RIGHT:2", "RIGHT:2"],
  ]);
});

void test("three unchanged lines away belongs to the line, four does not", async (t) => {
  const near = await itemsAfter(t, "1 2 3 4 5 6 7 8", "n 1 2 3 x 4 5 6 7 8", "n 1 2 3 4 5 6 7 8");
  assert.deepEqual(placesOf(near), [["x", "removed", "RIGHT:5", "RIGHT:1"]]);
  const far = await itemsAfter(t, "1 2 3 4 5 6 7 8", "n 1 2 3 4 x 5 6 7 8", "n 1 2 3 4 5 6 7 8");
  assert.deepEqual(placesOf(far), [["x", "removed", "RIGHT:6", null]]);
});

void test("the nearest changed line owns it, the one above on a tie", async (t) => {
  const tie = await itemsAfter(t, "1 2 3 4", "n 1 2 x 3 4 m", "n 1 2 3 4 m");
  assert.deepEqual(placesOf(tie), [["x", "removed", "RIGHT:4", "RIGHT:1"]]);
  const below = await itemsAfter(t, "1 2 3 4", "n 1 2 3 x 4 m", "n 1 2 3 4 m");
  assert.deepEqual(placesOf(below), [["x", "removed", "RIGHT:5", "RIGHT:6"]]);
});

void test("a deleted base line counts as a changed line, and not as an unchanged one", async (t) => {
  const items = await itemsAfter(t, "1 B 2 3 4 5 6", "1 2 3 4 x 5 6", "1 2 3 4 5 6");
  assert.deepEqual(placesOf(items), [["x", "removed", "RIGHT:5", "LEFT:2"]]);
});

void test("a rewrite All changes shows no new line for is a removal", async (t) => {
  // Head has the base's own line again.
  const items = await itemsAfter(t, "1 call(a,b) 2 z", "1 call(a,c) 2 n", "1 call(a,b) 2 n");
  assert.deepEqual(
    placesOf(items).filter(([text]) => text === "call(a,c)"),
    [["call(a,c)", "removed", "RIGHT:2", "LEFT:4"]],
  );
});

void test("lines to check in two places are two places, each with its own owner", async (t) => {
  const items = await itemsAfter(
    t,
    "send; c b a log; a end",
    "send; a log; end",
    "send; b log; a end",
  );
  const check = items.find((i) => i.kind === "check")!;
  assert.deepEqual(
    check.placements.map((p) => [p.key, p.look]),
    [
      ["RIGHT:2", [[2, 2]]],
      ["RIGHT:4", [[4, 4]]],
    ],
  );
  for (const p of check.placements) assert.notEqual(p.owner, undefined);
});

void test("a line that is back belongs to the changed line near it", async (t) => {
  const pr = setup(t, "purr-place-back-");
  const base = pr.commit({ f: words("1 D 2 3") }, "base");
  const a = pr.commit({ f: words("1 2 3") });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: words("0 1 D 2 3") });
  const [entry] = (await signalOf(pr.at([base, a, b]))).entries;
  assert.deepEqual(placesOf(entry!.items), [["D", "back", "RIGHT:3", "RIGHT:1"]]);
});

void test("a file that is gone has a place of its own", async (t) => {
  assert.deepEqual(placesOf(await itemsAfter(t, "", "x y", null)), [
    ["x", "removed", "RIGHT:1", null],
  ]);
  assert.deepEqual(placesOf(await itemsAfter(t, "1 2", "1 x 2", null)), [
    ["x", "removed", "RIGHT:1", null],
  ]);
});

void test("part of a removal reviewed moves neither its place nor its owner", async (t) => {
  const pr = setup(t, "purr-place-part-");
  const base = pr.commit({ f: words("1 2") }, "base");
  const a = pr.commit({ f: words("n 1 x y z 2") });
  await pr.check(pr.at([base, a]), "f");
  const b = pr.commit({ f: words("n 1 2") });
  const s = pr.at([base, a, b]);
  const [before] = (await signalOf(s)).entries;
  await applyReviewWrite(s, {
    scope: b,
    expectedHead: b,
    changes: [{ path: "f", side: "LEFT", start: 5, end: 5, on: true }],
    mode: "shown",
  });
  const [after] = (await signalOf(s)).entries;
  assert.equal(after!.items[0]!.left, 2);
  assert.deepEqual(
    after!.items[0]!.placements.map(({ key, owner }) => ({ key, owner })),
    before!.items[0]!.placements.map(({ key, owner }) => ({ key, owner })),
  );
});
