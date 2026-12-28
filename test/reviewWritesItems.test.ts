// A review write that names items of the changed-since signal: what it clears, what it leaves,
// and what makes it refuse.

import { test } from "node:test";
import assert from "node:assert/strict";
import type { ItemWrite, MarkChange, RemovalItem } from "@purr/api-types";

import { applyCarryOver, applyReviewWrite, undoReviewWrite } from "../src/reviewWrites.ts";
import { planCarryOver } from "../src/carryOver.ts";
import { scopeCoverage } from "../src/coverage.ts";
import type { Session } from "../src/review.ts";
import { stackDepth, undoTop } from "../src/reviewUndo.ts";
import { reviewKey, type ReviewWrite, type ReviewWriteResult } from "../src/reviewWrites.ts";
import { BadRequest } from "../src/scope.ts";
import { asMarkBatchBody } from "../src/writeBodies.ts";
import { flakyBlobRead, flakyLineMap } from "./helpers/flakyGit.ts";
import { git, resolve, setup, signalOf } from "./helpers/sinceReview.ts";

interface Shown {
  fileId: string;
  items: RemovalItem[];
}

const shownOf = async (s: Session, path = "f"): Promise<Shown> => {
  const { entries } = await signalOf(s);
  const entry = entries.find((e) => (e.headPath ?? e.path) === path);
  return { fileId: entry?.fileId ?? "", items: entry?.items ?? [] };
};

/** Names the item at `index` as it is shown: whole, or some of its lines, or one of its places. */
const named = (
  { fileId, items }: Shown,
  index = 0,
  rest: { lines?: [number, number][]; at?: string } = {},
): ItemWrite => {
  const { id, version, done, placements } = items[index]!;
  const { at, lines } = rest;
  if (at === undefined) return { fileId, id, version, done, ...(lines ? { lines } : {}) };
  return { fileId, id, version, at, done: placements.find((p) => p.key === at)?.done ?? [] };
};

const write = (
  s: Session,
  items: ItemWrite[],
  rest: Partial<ReviewWrite> = {},
): Promise<ReviewWriteResult> =>
  applyReviewWrite(s, {
    scope: "head",
    expectedBase: s.base,
    expectedHead: s.head,
    changes: [],
    items,
    mode: "shown",
    ...rest,
  });

const markLines = async (
  s: Session,
  scope: string,
  side: "LEFT" | "RIGHT",
  start: number,
  end = start,
): Promise<void> => {
  await resolve(s, scope);
  await applyReviewWrite(s, {
    scope,
    expectedHead: scope === "head" || scope.startsWith("since:") ? s.head : scope,
    changes: [{ path: "f", side, start, end, on: true }],
    mode: "shown",
  });
};

const isStale = (error: unknown): boolean =>
  error instanceof BadRequest && error.code === "stale_revisions";

/** A base, a reviewed version and a head, all of file `f`. */
const pushed = async (
  t: Parameters<typeof setup>[0],
  name: string,
  { base, reviewed, head }: { base: string; reviewed: string; head: string },
) => {
  const pr = setup(t, `purr-write-items-${name}-`);
  const b = pr.commit({ f: base }, "base");
  const r = pr.commit({ f: reviewed });
  await pr.check(pr.at([b, r]), "f");
  const h = pr.commit({ f: head });
  return { pr, oids: [b, r, h], s: pr.at([b, r, h]) };
};

const text = (...lines: string[]): string => `${lines.join("\n")}\n`;
const ten = (line: (n: number) => string): string[] =>
  Array.from({ length: 10 }, (_, i) => line(i + 1));

void test("an item is cleared by its id, and Undo brings it back", async (t) => {
  const { s } = await pushed(t, "one", {
    base: text("1", "2", "3"),
    reviewed: text("1", "X", "Y", "2", "Z", "3"),
    head: text("1", "2", "3"),
  });
  const shown = await shownOf(s);
  assert.equal(shown.items.length, 2);
  const { response } = await write(s, [named(shown)]);
  assert.equal(response.removedLines, 2);
  assert.deepEqual((await shownOf(s)).items, [shown.items[1]]);
  assert.equal((await undoReviewWrite(s, undefined, "shown")).undone, true);
  assert.deepEqual((await shownOf(s)).items, shown.items);
});

void test("a hunk's lines and its removal clear in one write and undo in one step", async (t) => {
  const { s } = await pushed(t, "hunk", {
    base: text("1", "2"),
    reviewed: text("1", "X", "Y", "2"),
    head: text("1", "2", "new"),
  });
  const shown = await shownOf(s);
  const change: MarkChange = { path: "f", side: "RIGHT", start: 3, end: 3, on: true };
  const depth = stackDepth(reviewKey(s));
  const { response } = await write(s, [named(shown)], { changes: [change] });
  assert.equal(response.removedLines, 2);
  assert.equal(response.files[0]!.reviewed, true);
  assert.deepEqual((await shownOf(s)).items, []);
  assert.equal(stackDepth(reviewKey(s)), depth + 1);
  assert.equal(undoTop(reviewKey(s))?.label, "Marked 1 line and 2 removed lines reviewed");
  await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual((await shownOf(s)).items, shown.items);
});

/** The write of a hunk's tick taken back: `changes` of `f`, and the removals that belong to them. */
const untick = (s: Session, changes: Omit<MarkChange, "path" | "on">[]) =>
  write(s, [], {
    changes: changes.map((c) => ({ ...c, path: "f", on: false })),
    withRemovals: true,
  });

void test("unmarking a hunk's lines brings back the removals that belong to them, in one step", async (t) => {
  // "near" went beside the change at line 2; "far" stood ten lines from any.
  const { s } = await pushed(t, "untick", {
    base: text("1", ...ten((n) => `k${String(n)}`), "2"),
    reviewed: text("1", "near", "near too", ...ten((n) => `k${String(n)}`), "far", "2"),
    head: text("1", "new", ...ten((n) => `k${String(n)}`), "2"),
  });
  const shown = await shownOf(s);
  assert.deepEqual(
    shown.items.map(({ firstLine }) => firstLine),
    ["near", "far"],
  );
  const changes: MarkChange[] = [{ path: "f", side: "RIGHT", start: 2, end: 2, on: true }];
  await write(s, [named(shown, 0), named(shown, 1)], { changes });
  assert.deepEqual((await shownOf(s)).items, []);

  const depth = stackDepth(reviewKey(s));
  const { response } = await untick(s, [{ side: "RIGHT", start: 2, end: 2 }]);
  assert.equal(response.files[0]!.reviewed, false);
  assert.deepEqual((await shownOf(s)).items, [shown.items[0]]);
  assert.equal(stackDepth(reviewKey(s)), depth + 1);
  await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("unmarking a hunk's lines brings back the code beside them whose removal was undone", async (t) => {
  // The reviewed removal of `old` is undone next to the change at line 3, and that of `far` elsewhere.
  const { s } = await pushed(t, "untick-restored", {
    base: text("1", "old", "2", ...ten((n) => `k${String(n)}`), "far", "3"),
    reviewed: text("1", "2", ...ten((n) => `k${String(n)}`), "3"),
    head: text("1", "old", "new", "2", ...ten((n) => `k${String(n)}`), "far", "3"),
  });
  const shown = await shownOf(s);
  assert.deepEqual(
    shown.items.map((i) => [i.kind, i.placements[0]!.key, i.placements[0]!.owner?.line]),
    [
      ["back", "RIGHT:2", 3],
      ["back", "RIGHT:15", undefined],
    ],
  );
  const line: MarkChange = { path: "f", side: "RIGHT", start: 3, end: 3, on: true };
  const all = shown.items.map((i, n) => named(shown, n, { at: i.placements[0]!.key }));
  await write(s, all, { changes: [line] });
  assert.deepEqual((await shownOf(s)).items, []);
  await untick(s, [{ side: "RIGHT", start: 3, end: 3 }]);
  assert.deepEqual((await shownOf(s)).items, [shown.items[0]]);
  await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("unmarking lines alone leaves the removals beside them reviewed", async (t) => {
  const { s } = await pushed(t, "untick-lines", {
    base: text("1", "2"),
    reviewed: text("1", "gone", "2"),
    head: text("1", "new", "2"),
  });
  const shown = await shownOf(s);
  const change: MarkChange = { path: "f", side: "RIGHT", start: 2, end: 2, on: true };
  await write(s, [named(shown)], { changes: [change] });
  await write(s, [], { changes: [{ ...change, on: false }] });
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("a removal comes back whole however it was reviewed: in parts, or with its file", async (t) => {
  for (const how of ["parts", "file"] as const) {
    const { pr, s } = await pushed(t, `untick-${how}`, {
      base: text("1", "2"),
      reviewed: text("1", "a", "b", "b", "2"),
      head: text("1", "new", "2"),
    });
    const shown = await shownOf(s);
    if (how === "file") await pr.check(s, "f");
    else {
      await write(s, [named(shown, 0, { lines: [[2, 3]] })]);
      await write(s, [named(await shownOf(s))], {
        changes: [{ path: "f", side: "RIGHT", start: 2, end: 2, on: true }],
      });
    }
    assert.deepEqual((await shownOf(s)).items, []);
    await untick(s, [{ side: "RIGHT", start: 2, end: 2 }]);
    assert.deepEqual((await shownOf(s)).items, shown.items, how);
  }
});

void test("a removal comes back when an equal line beside it was reviewed as removed instead", async (t) => {
  const pr = setup(t, "purr-write-items-untick-twin-");
  const b = pr.commit({ f: text("a", "b") }, "base");
  const r = pr.commit({ f: text("a", "tick()", "tick()", "b") });
  await pr.check(pr.at([b, r]), "f");
  const m = pr.commit({ f: text("tick()", "b") });
  const h = pr.commit({ f: text("a", "tick()", "b") });
  const s = pr.at([b, r, m, h]);
  const shown = await shownOf(s);
  assert.equal(shown.items.length, 1);
  // Of the two equal lines, that view shows the first as removed; head's diff picks the other.
  await markLines(s, m, "LEFT", 2);
  await write(s, [named(await shownOf(s), 0, { at: "RIGHT:1" })], {
    changes: [{ path: "f", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.deepEqual((await shownOf(s)).items, []);
  await untick(s, [{ side: "RIGHT", start: 2, end: 2 }]);
  assert.deepEqual((await shownOf(s)).items, shown.items);
});

void test("a rewritten line is reviewed with the changed lines that took its place, and no others", async (t) => {
  const { s } = await pushed(t, "rewrite-changed", {
    base: text("1", "keep(one, two);", "2"),
    reviewed: text("1", "run(alpha, beta);", "2"),
    head: text("1", "keep(one, two);", "run(alpha, gamma);", "2"),
  });
  const kinds = async () =>
    (await shownOf(s)).items.map(({ kind, placements }) => [kind, placements[0]!.look]);
  // The base's own line came back in the same edit: All changes has nothing to tick there.
  assert.deepEqual(await kinds(), [
    ["back", [[2, 2]]],
    ["rewritten", [[3, 3]]],
  ]);
  await markLines(s, "head", "RIGHT", 3);
  assert.deepEqual(await kinds(), [["back", [[2, 2]]]]);
});

void test("a line that only an unchanged line took over is a removal with a tick of its own", async (t) => {
  const { s } = await pushed(t, "rewrite-unchanged", {
    base: text("1", "run(alpha, beta, old);", "2"),
    reviewed: text("1", "run(alpha, beta, new);", "2"),
    head: text("1", "run(alpha, beta, old);", "other();", "2"),
  });
  const standing = async () =>
    (await shownOf(s)).items.filter(({ firstLine }) => firstLine.includes("new"));
  assert.deepEqual(
    (await standing()).map(({ kind }) => kind),
    ["removed"],
  );
  await markLines(s, "head", "RIGHT", 3);
  assert.equal((await standing()).length, 1);
});

void test("unmarking a hunk writes nothing while git cannot read what was removed", async (t) => {
  for (const [fail, name] of [
    [flakyBlobRead, "a version"],
    [flakyLineMap, "how two versions differ"],
    // Git looks for a NUL in the first 8,000 bytes only: this is text to it.
    [flakyLineMap, "how two versions differ far down"],
  ] as const) {
    const far = name.endsWith("far down") ? [`${"x".repeat(9000)}\0`] : [];
    const { pr, s } = await pushed(t, `untick-${String(name.length)}`, {
      base: text("1", "2", ...far),
      reviewed: text("1", "gone", "2", ...far),
      head: text("1", "new", "2", ...far),
    });
    const shown = await shownOf(s);
    await write(s, [named(shown)], {
      changes: [{ path: "f", side: "RIGHT", start: 2, end: 2, on: true }],
    });
    const { marks } = pr.state;
    // As after a restart: nothing git said is held.
    const again = (): Session => pr.at([s.base, ...s.pr.commits.map(({ oid }) => oid)]);
    const gits = fail(t);
    gits.fail();
    const restarted = again();
    await assert.rejects(untick(restarted, [{ side: "RIGHT", start: 2, end: 2 }]), name);
    assert.deepEqual(pr.state.marks, marks);
    gits.heal();
    // The next try asks git again.
    await untick(restarted, [{ side: "RIGHT", start: 2, end: 2 }]);
    assert.deepEqual((await shownOf(restarted)).items, shown.items);
  }
});

void test("a signal read while git could not compare two versions is read again", async (t) => {
  const { s } = await pushed(t, "unread-map", {
    base: text("1", "2"),
    reviewed: text("1", "gone", "2"),
    head: text("1", "new", "2"),
  });
  const gits = flakyLineMap(t);
  gits.fail();
  assert.deepEqual((await shownOf(s)).items, []);
  gits.heal();
  assert.equal((await shownOf(s)).items.length, 1);
});

void test("a removal reviewed in two versions comes back from both", async (t) => {
  const pr = setup(t, "purr-write-items-untick-copies-");
  const b = pr.commit({ f: text("a", "b") }, "base");
  const r = pr.commit({ f: text("a", "tick()", "b") });
  await pr.check(pr.at([b, r]), "f");
  const again = pr.commit({ f: text("a", "tick()", "b", "c") });
  await pr.check(pr.at([b, r, again]), "f");
  const h = pr.commit({ f: text("a", "new", "b", "c") });
  const s = pr.at([b, r, again, h]);
  const shown = await shownOf(s);
  assert.equal(shown.items.length, 1);
  const line: MarkChange = { path: "f", side: "RIGHT", start: 2, end: 2, on: true };
  await write(s, [named(shown)], { changes: [line] });
  assert.deepEqual((await shownOf(s)).items, []);
  await untick(s, [{ side: "RIGHT", start: 2, end: 2 }]);
  assert.deepEqual((await shownOf(s)).items, shown.items);
  assert.equal(
    pr.state.marks.some((m) => m.exact),
    false,
  );
});

void test("unmarking a hunk brings back none that still belongs to a change left reviewed", async (t) => {
  const keep = ten((n) => `k${String(n)}`);
  const { s } = await pushed(t, "untick-two", {
    base: text("1", ...keep, "2"),
    reviewed: text("1", "same();", ...keep, "same();", "2"),
    head: text("1", "new", ...keep, "new too", "2"),
  });
  const shown = await shownOf(s);
  assert.equal(shown.items.length, 2);
  await write(s, [named(shown, 0), named(shown, 1)], {
    changes: [{ path: "f", side: "RIGHT", start: 1, end: 13, on: true }],
  });
  await untick(s, [{ side: "RIGHT", start: 13, end: 13 }]);
  assert.deepEqual((await shownOf(s)).items, [shown.items[1]]);
});

void test("only a write that unmarks lines in All changes takes removals with it", async (t) => {
  const { s } = await pushed(t, "untick-scope", {
    base: text("1", "2"),
    reviewed: text("1", "gone", "2"),
    head: text("1", "new", "2"),
  });
  const change: MarkChange = { path: "f", side: "RIGHT", start: 2, end: 2, on: true };
  await assert.rejects(write(s, [], { changes: [change], withRemovals: true }), BadRequest);
  await assert.rejects(
    write(s, [], { scope: s.head, changes: [{ ...change, on: false }], withRemovals: true }),
    BadRequest,
  );
});

void test("an unknown item, another file's, or one whose file moved on rejects the whole write", async (t) => {
  const { pr, oids, s } = await pushed(t, "stale", {
    base: text("1", "2"),
    reviewed: text("1", "X", "2"),
    head: text("1", "2", "new"),
  });
  const shown = await shownOf(s);
  const changes: MarkChange[] = [{ path: "f", side: "RIGHT", start: 3, end: 3, on: true }];
  const prior = pr.state.marks;
  const item = named(shown);
  for (const bad of [
    { ...item, id: "nothing" },
    { ...item, version: "other" },
    { ...item, fileId: "other" },
  ]) {
    await assert.rejects(write(s, [bad], { changes }), isStale);
  }
  // The line is put back before the tick arrives: nothing is left to review.
  const back = pr.at([...oids, pr.commit({ f: text("1", "X", "2", "new") })]);
  await assert.rejects(write(back, [item], { changes }), isStale);
  assert.equal(pr.state.marks, prior);
});

void test("a line that joined the item since it was shown rejects the write", async (t) => {
  const pr = setup(t, "purr-write-items-joined-");
  const base = pr.commit({ f: text("1", "2") }, "base");
  const a = pr.commit({ f: text("1", "X", "Y", "2") });
  await markLines(pr.at([base, a]), "head", "RIGHT", 2);
  const s = pr.at([base, a, pr.commit({ f: text("1", "2") })]);
  const shown = await shownOf(s);
  await markLines(s, a, "RIGHT", 3);
  const prior = pr.state.marks;
  await assert.rejects(write(s, [named(shown)]), isStale);
  assert.equal(pr.state.marks, prior);
});

void test("some lines of an item: three of ten leave seven, still one item", async (t) => {
  const { pr, s } = await pushed(t, "part", {
    base: text("1", "2"),
    reviewed: text("1", ...ten((n) => `row ${String(n)}`), "2"),
    head: text("1", "2"),
  });
  const shown = await shownOf(s);
  const { response } = await write(s, [named(shown, 0, { lines: [[3, 5]] })]);
  assert.equal(response.removedLines, 3);
  const after = await shownOf(s);
  assert.equal(after.items.length, 1);
  assert.deepEqual(
    [after.items[0]!.id, after.items[0]!.version, after.items[0]!.left, after.items[0]!.done],
    [shown.items[0]!.id, shown.items[0]!.version, 7, [[3, 5]]],
  );
  assert.ok(pr.state.marks.some((m) => m.exact === true));
  // The rest of the same item, named whole, is seven lines: the three are not counted again.
  assert.equal((await write(s, [named(after)])).response.removedLines, 7);
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("ten identical lines: the three picked are the three reviewed", async (t) => {
  const { s } = await pushed(t, "same", {
    base: text("1", "2"),
    reviewed: text("1", ...ten(() => "tick();"), "2"),
    head: text("1", "2"),
  });
  await write(s, [named(await shownOf(s), 0, { lines: [[3, 5]] })]);
  const { items } = await shownOf(s);
  assert.deepEqual(
    items.map((i) => [i.left, i.done]),
    [[7, [[3, 5]]]],
  );
});

void test("brackets go with the code around them; one picked among several goes alone", async (t) => {
  const { s } = await pushed(t, "brackets", {
    base: text("1", "2", "3"),
    reviewed: text("1", "if (x) {", "stop();", "}", "", "2", "}", "}", "}", "3"),
    head: text("1", "2", "3"),
  });
  const shown = await shownOf(s);
  assert.deepEqual(
    shown.items.map((i) => i.count),
    [4, 3],
  );
  await write(s, [named(shown, 0, { lines: [[1, 2]] }), named(shown, 1, { lines: [[2, 2]] })]);
  const { items } = await shownOf(s);
  assert.deepEqual(
    items.map((i) => [i.left, i.done]),
    [[2, [[2, 2]]]],
  );
});

void test("a line picked in one version leaves its equal, whatever a version in between held", async (t) => {
  const pr = setup(t, "purr-write-items-between-");
  const base = pr.commit({ f: text("1", "2") }, "base");
  const oids = [base];
  // Two equal statements, then one, then two again under a new first line, each reviewed by its
  // lines: a file check would review the removal in between, too.
  for (const [first, ...rows] of [
    ["1", "tick();", "tick();"],
    ["1", "tick();"],
    ["one", "tick();", "tick();"],
  ]) {
    oids.push(pr.commit({ f: text(first!, ...rows, "2") }));
    await markLines(pr.at(oids), "head", "RIGHT", 2, 1 + rows.length);
  }
  oids.push(pr.commit({ f: text("1", "2") }));
  const s = pr.at(oids);
  const shown = await shownOf(s);
  assert.deepEqual(
    shown.items.map((i) => [i.count, i.left]),
    [[2, 2]],
  );
  for (const line of [1, 2]) {
    await write(s, [named(shown, 0, { lines: [[line, line]] })]);
    const { items } = await shownOf(s);
    assert.deepEqual(
      items.map((i) => [i.left, i.done]),
      [[1, [[line, line]]]],
    );
    await undoReviewWrite(s, undefined, "shown");
  }
});

void test("a tick clears no identical line elsewhere that a line map pairs with it", async (t) => {
  const pr = setup(t, "purr-write-items-elsewhere-");
  const base = pr.commit({ f: text("p", "q") }, "base");
  const oids = [base];
  // git pairs the last version's statement with the middle one's in one direction only, so the
  // signal keeps them apart.
  for (const rows of [
    ["tick();", "c", "b"],
    ["tick();", "a", "c"],
    ["b", "a", "tick();", "b"],
  ]) {
    oids.push(pr.commit({ f: text("p", ...rows, "q") }));
    const at = 2 + rows.indexOf("tick();");
    await markLines(pr.at(oids), "head", "RIGHT", at);
  }
  oids.push(pr.commit({ f: text("p", "a", "b", "c", "q", "new") }));
  const s = pr.at(oids);
  const shown = await shownOf(s);
  assert.deepEqual(
    shown.items.map((i) => i.count),
    [1, 1],
  );
  for (const index of [0, 1]) {
    for (const rest of [{}, { lines: [[1, 1]] as [number, number][] }]) {
      await write(s, [named(shown, index, rest)]);
      assert.deepEqual((await shownOf(s)).items, [shown.items[1 - index]]);
      await undoReviewWrite(s, undefined, "shown");
    }
  }
});

/**
 * The base holds two equal statements, a commit takes them out, one puts them back (reviewed), and
 * the last removes them: All changes shows them deleted, and an exact mark names the first,
 * written with whatever `also` adds.
 */
const pickedOfTwo = async (
  t: Parameters<typeof setup>[0],
  name: string,
  second = "tick();",
  also: Partial<ReviewWrite> = {},
) => {
  const pr = setup(t, `purr-write-items-${name}-`);
  const held = text("1", "tick();", second, "2");
  const base = pr.commit({ f: held }, "base");
  const a = pr.commit({ f: text("1", "2") }, "out");
  const b = pr.commit({ f: held }, "back");
  await markLines(pr.at([base, a, b]), b, "RIGHT", 2, 3);
  const c = pr.commit({ f: text("1", "2", "new") }, "out again");
  const s = pr.at([base, a, b, c]);
  await write(s, [named(await shownOf(s), 0, { lines: [[1, 1]] })], also);
  /** The same commits on a base that moved. */
  const rebased = (): { s: Session; back: string } => {
    git(pr.root, "checkout", "-q", base);
    const newBase = pr.commit({ other: "o\n" }, "main moves");
    const oids = [a, b, c].map((oid) => {
      git(pr.root, "cherry-pick", oid);
      return git(pr.root, "rev-parse", "HEAD");
    });
    return { s: pr.at([newBase, ...oids]), back: oids[1]! };
  };
  const removals = (exact: true | undefined) =>
    pr.state.marks.filter((m) => m.oldRange && m.exact === exact).map((m) => m.oldRange);
  return { pr, s, rebased, removals };
};

const carry = async (s: Session): Promise<void> => {
  const plan = await planCarryOver(s, { online: true, shallow: false });
  assert.ok(plan);
  await applyCarryOver(s, plan);
};

const firstOfTwoDone = async (s: Session): Promise<void> =>
  assert.deepEqual(
    (await shownOf(s)).items.map((i) => [i.left, i.done]),
    [[1, [[1, 1]]]],
  );

void test("an exact mark survives a second write to the file and a carry-over", async (t) => {
  const { s, rebased, removals } = await pickedOfTwo(t, "carry");
  await write(s, [], { changes: [{ path: "f", side: "RIGHT", start: 3, end: 3, on: true }] });
  await firstOfTwoDone(s);
  const after = rebased();
  await carry(after.s);
  assert.deepEqual(removals(true), [[2, 2]]);
  await firstOfTwoDone(after.s);
});

void test("an exact mark no commit of the chain made still stands for its line alone", async (t) => {
  const { rebased } = await pickedOfTwo(t, "stranded");
  const after = rebased();
  await markLines(after.s, after.back, "RIGHT", 2, 3);
  await firstOfTwoDone(after.s);
});

void test("an exact mark and an ordinary one of the same file never merge, and either can be taken back", async (t) => {
  const { s, rebased, removals } = await pickedOfTwo(t, "apart");
  const left = (line: number, on: boolean): MarkChange[] => [
    { path: "f", side: "LEFT", start: line, end: line, on },
  ];
  await write(s, [], { changes: left(3, true) });
  assert.deepEqual([removals(true), removals(undefined)], [[[2, 2]], [[3, 3]]]);
  await write(s, [], { changes: left(2, false) });
  assert.deepEqual([removals(true), removals(undefined)], [[], [[3, 3]]]);
  await undoReviewWrite(s, undefined, "shown");
  await carry(rebased().s);
  assert.deepEqual([removals(true), removals(undefined)], [[[2, 2]], [[3, 3]]]);
});

void test("a carry-over keeps what one write marked exactly apart from what it marked beside it", async (t) => {
  const { rebased, removals } = await pickedOfTwo(t, "together", "tock();", {
    changes: [{ path: "f", side: "LEFT", start: 3, end: 3, on: true }],
  });
  await carry(rebased().s);
  assert.deepEqual([removals(true), removals(undefined)], [[[2, 2]], [[3, 3]]]);
});

void test("an item the write's own lines clear adds nothing", async (t) => {
  const { pr, s } = await pushed(t, "rewrite", {
    base: text("1", "2"),
    reviewed: text("1", "const limit = 10;", "2"),
    head: text("1", "const limit = 20;", "2"),
  });
  const shown = await shownOf(s);
  assert.equal(shown.items[0]!.kind, "rewritten");
  const { response } = await write(s, [named(shown)], {
    changes: [{ path: "f", side: "RIGHT", start: 2, end: 2, on: true }],
  });
  assert.equal(response.removedLines, 0);
  assert.deepEqual((await shownOf(s)).items, []);
  assert.ok(pr.state.marks.every((m) => !m.exact));
});

void test("a reviewed item with a range or place it never had rejects the write", async (t) => {
  const { pr, s } = await pushed(t, "never", {
    base: text("1", "2"),
    reviewed: text("1", "X", "Y", "2"),
    head: text("1", "2"),
  });
  const shown = await shownOf(s);
  await write(s, [named(shown)]);
  const prior = pr.state.marks;
  await assert.rejects(write(s, [named(shown, 0, { lines: [[2, 3]] })]), isStale);
  await assert.rejects(write(s, [named(shown, 0, { lines: [[1, 1e9]] })]), isStale);
  assert.equal(pr.state.marks, prior);
});

void test("naming only reviewed items adds no record and no Undo entry", async (t) => {
  const { pr, s } = await pushed(t, "again", {
    base: text("1", "2"),
    reviewed: text("1", "X", "Y", "2"),
    head: text("1", "2"),
  });
  const shown = await shownOf(s);
  await write(s, [named(shown)]);
  const prior = pr.state.marks;
  const depth = stackDepth(reviewKey(s));
  for (const rest of [{}, { lines: [[1, 2]] as [number, number][] }]) {
    const { response } = await write(s, [named(shown, 0, rest)]);
    assert.deepEqual([response.removedLines, response.transactionId], [0, ""]);
  }
  assert.equal(pr.state.marks, prior);
  assert.equal(stackDepth(reviewKey(s)), depth);
});

void test("an items-only write reports its file, its verdict and the Viewed change, and Undo names its place", async (t) => {
  const { s } = await pushed(t, "report", {
    base: text("1", "2"),
    reviewed: text("1", "keep", "X", "Y", "Z", "W", "2"),
    head: text("1", "keep", "2"),
  });
  const shown = await shownOf(s);
  const { response, headChanges } = await write(s, [named(shown)]);
  assert.deepEqual(
    response.files.map((f) => [f.path, f.reviewed, f.headChanged]),
    [["f", true, true]],
  );
  assert.deepEqual(
    headChanges.map((c) => c.path),
    ["f"],
  );
  assert.ok(response.views.some((v) => v.scope === "head" && v.path === "f"));
  assert.equal(undoTop(reviewKey(s))?.label, "Marked 4 removed lines reviewed");
  const undone = await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual(undone.location, { scope: "head", path: "f", side: "RIGHT", line: 3 });
  assert.deepEqual(
    undone.headChanges.map((c) => c.path),
    ["f"],
  );
});

void test("a removal in a file All changes no longer lists is cleared by its id", async (t) => {
  const { s } = await pushed(t, "unlisted", {
    base: text("1", "2"),
    reviewed: text("1", "X", "2"),
    head: text("1", "2"),
  });
  const shown = await shownOf(s);
  const { response } = await write(s, [named(shown)]);
  assert.deepEqual([response.removedLines, response.files], [1, []]);
  assert.deepEqual((await shownOf(s)).items, []);
  const undone = await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual([undone.undone, (await shownOf(s)).items.length], [true, 1]);
});

void test("a removal in a file that is gone is cleared by its id", async (t) => {
  const pr = setup(t, "purr-write-items-gone-");
  const base = pr.commit({ o: "o\n" }, "base");
  const a = pr.commit({ f: text("one", "two") });
  await pr.check(pr.at([base, a]), "f");
  const s = pr.at([base, a, pr.commit({ f: null })]);
  const { response } = await write(s, [named(await shownOf(s))]);
  assert.equal(response.removedLines, 2);
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("1,500 items clear in one write", async (t) => {
  const rows = Array.from({ length: 1500 }, (_, i) => String(i));
  const { s } = await pushed(t, "many", {
    base: text(...rows),
    reviewed: text(...rows.flatMap((row) => [row, `gone ${row}`])),
    head: text(...rows),
  });
  const shown = await shownOf(s);
  assert.equal(shown.items.length, 1500);
  const { response } = await write(
    s,
    shown.items.map((_, i) => named(shown, i)),
  );
  assert.equal(response.removedLines, 1500);
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("one place of a check leaves its other places, and the item, standing", async (t) => {
  const words = (line: string): string => text(...line.split(" "));
  const { pr, s } = await pushed(t, "places", {
    base: words("send; c b a log; a end"),
    reviewed: words("send; a log; end"),
    head: words("send; b log; a end"),
  });
  const shown = await shownOf(s);
  const index = shown.items.findIndex((i) => i.kind === "check");
  const { id, placements } = shown.items[index]!;
  assert.equal(placements.length, 2);
  await assert.rejects(
    write(s, [named(shown, index, { lines: [[1, 1]] })]),
    (error) => error instanceof BadRequest && !isStale(error),
  );
  await assert.rejects(write(s, [named(shown, index, { at: "RIGHT:77" })]), isStale);
  await write(s, [named(shown, index, { at: placements[0]!.key })]);
  const half = (await shownOf(s)).items.find((i) => i.id === id);
  assert.deepEqual(
    half?.placements.map((p) => p.left),
    [0, 1],
  );
  const prior = pr.state.marks;
  await write(s, [named(shown, index, { at: placements[0]!.key })]);
  assert.equal(pr.state.marks, prior);
  await write(s, [named(shown, index, { at: placements[1]!.key })]);
  assert.equal(
    (await shownOf(s)).items.find((i) => i.id === id),
    undefined,
  );
});

void test("requests that contradict themselves are refused as such", async (t) => {
  const { pr, oids, s } = await pushed(t, "refused", {
    base: text("1", "2"),
    reviewed: text("1", "keep", "X", "2"),
    head: text("1", "keep", "2"),
  });
  const shown = await shownOf(s);
  const item = named(shown);
  const prior = pr.state.marks;
  const isRefused = (error: unknown): boolean => error instanceof BadRequest && !isStale(error);
  await assert.rejects(write(s, [item], { scope: oids[2]!, expectedBase: oids[1]! }), isRefused);
  await assert.rejects(
    write(s, [named(shown, 0, { at: shown.items[0]!.placements[0]!.key })]),
    isRefused,
  );
  await assert.rejects(write(s, [item, { ...item, lines: [[1, 1]] }]), isRefused);
  await assert.rejects(write(s, [item], { files: [{ path: "f", reviewed: false }] }), isRefused);
  assert.equal(pr.state.marks, prior);
});

void test("a file check and its own items in one write clear each line once", async (t) => {
  const { pr, s } = await pushed(t, "both", {
    base: text("1", "2"),
    reviewed: text("1", "keep", "X", "Y", "2"),
    head: text("1", "keep", "2"),
  });
  const shown = await shownOf(s);
  const { response } = await write(s, [named(shown, 0, { lines: [[1, 1]] })], {
    files: [{ path: "f", reviewed: true }],
  });
  assert.equal(response.removedLines, 2);
  assert.deepEqual((await shownOf(s)).items, []);
  assert.equal(pr.state.marks.filter((m) => m.markedAt === s.head && m.oldRange).length, 1);
});

void test("checking the deleted half of a rewritten and renamed file does not swallow an item named with it", async (t) => {
  const pr = setup(t, "purr-write-items-split-");
  const base = pr.commit({ "a.ts": text("p", "q", "r", "s", "t", "u", "K") }, "base");
  const a = pr.commit({ "a.ts": text("A", "B", "C", "D", "E", "F") });
  await pr.check(pr.at([base, a]), "a.ts", a);
  const b = pr.commit({ "a.ts": null, "b.ts": text("A", "B", "C", "D", "E", "K") });
  const s = pr.at([base, a, b]);
  const shown = await shownOf(s, "b.ts");
  const index = shown.items.findIndex((i) => i.firstLine === "F");
  assert.ok(index >= 0);
  const { response } = await write(s, [named(shown, index)], {
    files: [{ path: "a.ts", reviewed: true }],
  });
  assert.equal(response.removedLines, 1);
  assert.ok(!(await shownOf(s, "b.ts")).items.some((i) => i.id === shown.items[index]!.id));
});

void test("an item reviewed by the write queued ahead does not reject the lines ticked with it", async (t) => {
  const { pr, s } = await pushed(t, "queued", {
    base: text("1", "2"),
    reviewed: text("1", "X", "2"),
    head: text("1", "2", "new"),
  });
  const item = named(await shownOf(s));
  const [first, second] = await Promise.all([
    write(s, [item]),
    write(s, [item], {
      changes: [{ path: "f", side: "RIGHT", start: 3, end: 3, on: true }],
    }),
  ]);
  assert.deepEqual([first.response.removedLines, second.response.removedLines], [1, 0]);
  assert.equal(second.response.files[0]!.reviewed, true);
  assert.equal(pr.state.marks.filter((m) => m.markedAt === s.head && m.oldRange).length, 1);
});

void test("a batch request says whether unmarked lines take their removals with them", () => {
  const body = {
    expectedBase: "b",
    expectedHead: "h",
    mode: "shown",
    changes: [{ path: "f", side: "RIGHT", start: 1, end: 1, on: false }],
  };
  assert.equal(asMarkBatchBody(body).withRemovals, undefined);
  assert.equal(asMarkBatchBody({ ...body, withRemovals: true }).withRemovals, true);
  assert.equal(asMarkBatchBody({ ...body, withRemovals: false }).withRemovals, undefined);
  assert.throws(() => asMarkBatchBody({ ...body, withRemovals: "yes" }), BadRequest);
});

void test("a batch request may name items alone, and says what is wrong with one", () => {
  const body = { expectedBase: "b", expectedHead: "h", mode: "shown" };
  const base = { fileId: "f", id: "i", version: "v" };
  const item = { ...base, done: [] };
  const place = { ...item, id: "k", at: "RIGHT:3" };
  const items = [item, { ...item, id: "j", done: [[3, 3]], lines: [[1, 2]] }, place];
  assert.deepEqual(asMarkBatchBody({ ...body, items }).items, items);
  for (const bad of [
    "x",
    ["x"],
    [{ id: "i", version: "v", done: [] }],
    [{ ...item, version: "" }],
    [base],
    [{ ...item, done: [[2, 1]] }],
    [{ ...place, at: 3 }],
    [{ ...base, at: "RIGHT:3" }],
    [{ ...place, lines: [[1, 1]] }],
    [{ ...item, lines: [] }],
    [{ ...item, lines: [[2, 1]] }],
    [{ ...item, lines: [[0, 1]] }],
    [{ ...item, lines: [[1]] }],
    Array.from({ length: 20_001 }, () => item),
  ]) {
    assert.throws(() => asMarkBatchBody({ ...body, items: bad }), BadRequest);
  }
});

const headCoverage = async (s: Session) => {
  const covered = (await scopeCoverage(s, undefined, "shown")).get("f");
  return [covered?.covered, covered?.total, covered?.outstanding, covered?.reviewed];
};

void test("a tick covers no deletion of the PR's own that says the same", async (t) => {
  const pr = setup(t, "purr-write-items-own-deletion-");
  const base = pr.commit({ f: text("check();", "send();") }, "base");
  const a = pr.commit({ f: text("send();", "check();") });
  await markLines(pr.at([base, a]), "head", "RIGHT", 2);
  const s = pr.at([base, a, pr.commit({ f: text("send();") })]);
  assert.deepEqual(await headCoverage(s), [0, 1, 1, false]);
  await write(s, [named(await shownOf(s))]);
  assert.deepEqual(await headCoverage(s), [0, 1, 0, false]);
  // Nor does taking that deletion back bring the removal back.
  await markLines(s, "head", "LEFT", 1);
  await write(s, [], { changes: [{ path: "f", side: "LEFT", start: 1, end: 1, on: false }] });
  assert.deepEqual(await headCoverage(s), [0, 1, 0, false]);
});

void test("a carry-over makes no deletion of the PR's own reviewed from a tick", async (t) => {
  const pr = setup(t, "purr-write-items-own-carried-");
  const base = pr.commit({ f: text("check();", "send();") }, "base");
  const a = pr.commit({ f: text("send();", "check();") }, "a");
  await markLines(pr.at([base, a]), "head", "RIGHT", 2);
  const b = pr.commit({ f: text("send();") }, "b");
  const s = pr.at([base, a, b]);
  await write(s, [named(await shownOf(s))]);
  git(pr.root, "checkout", "-q", base);
  const moved = [pr.commit({ other: "o\n" }, "main moves")];
  for (const oid of [a, b]) {
    git(pr.root, "cherry-pick", oid);
    moved.push(git(pr.root, "rev-parse", "HEAD"));
  }
  const after = pr.at(moved);
  await carry(after);
  assert.equal((await headCoverage(after))[0], 0);
});

void test("of equal lines, reviewing the PR's own deletions clears no more than were deleted", async (t) => {
  // [in the base, reviewed on top of them, left at head]
  for (const [held, added, left] of [
    [1, 1, 0],
    [2, 1, 0],
    [1, 3, 0],
    [2, 2, 1],
    [3, 2, 1],
  ] as const) {
    const ticks = (n: number): string => text("top", ...Array<string>(n).fill("tick();"), "end");
    const { s } = await pushed(t, `equal-${String(held)}-${String(added)}-${String(left)}`, {
      base: ticks(held),
      reviewed: ticks(held + added),
      head: ticks(left),
    });
    const { response } = await write(s, [], {
      changes: [{ path: "f", side: "LEFT", start: 1, end: 100, on: true }],
    });
    assert.equal(response.removedLines, 0);
    const standing = (await shownOf(s)).items.reduce((sum, item) => sum + item.left, 0);
    assert.equal(standing, added, `${String(held)}+${String(added)} to ${String(left)}`);
  }
});

void test("a removal in a renamed or newly executable file leaves that to be reviewed", async (t) => {
  for (const how of ["mode", "name"] as const) {
    const pr = setup(t, `purr-write-items-${how}-`);
    const base = pr.commit({ o: "o\n" }, "base");
    const a = pr.commit({ f: text("a", "b", "c", "d", "e", "f", "B") });
    await pr.check(pr.at([base, a]), "f");
    pr.commit({ f: text("a", "b", "c", "d", "e", "f") });
    if (how === "mode") git(pr.root, "update-index", "--chmod=+x", "f");
    else git(pr.root, "mv", "f", "g");
    git(pr.root, "commit", "-q", "--amend", "-m", how);
    const s = pr.at([base, a, git(pr.root, "rev-parse", "HEAD")]);
    const path = how === "mode" ? "f" : "g";
    const outstanding = async () =>
      (await scopeCoverage(s, undefined, "shown")).get(path)?.outstanding;
    assert.equal(await outstanding(), 2, how);
    await write(s, [named(await shownOf(s, path))]);
    assert.equal(await outstanding(), 1, how);
  }
});

void test("a line brought back by an Undo is not covered by a tick made before it", async (t) => {
  const { s } = await pushed(t, "undone", {
    base: text("1", "2"),
    reviewed: text("1", "foo", "bar", "2"),
    head: text("1", "2"),
  });
  await write(s, [named(await shownOf(s), 0, { lines: [[1, 1]] })]);
  const half = await shownOf(s);
  await undoReviewWrite(s, undefined, "shown");
  for (const rest of [{}, { lines: [[1, 2]] as [number, number][] }]) {
    assert.equal((await write(s, [named(half, 0, rest)])).response.removedLines, 1);
    assert.deepEqual(
      (await shownOf(s)).items.map((i) => [i.left, i.done]),
      [[1, [[2, 2]]]],
    );
    await undoReviewWrite(s, undefined, "shown");
  }
});

void test("some lines of a rewrite are reviewed, and the rest stay", async (t) => {
  const { s } = await pushed(t, "rewritten", {
    base: text("1", "2"),
    reviewed: text("1", "let x = 1", "let y = 1", "2"),
    head: text("1", "let x = 2", "let y = 2", "2"),
  });
  const shown = await shownOf(s);
  assert.deepEqual([shown.items[0]!.kind, shown.items[0]!.count], ["rewritten", 2]);
  await write(s, [named(shown, 0, { lines: [[1, 1]] })]);
  assert.deepEqual(
    (await shownOf(s)).items.map((i) => [i.kind, i.left, i.done]),
    [["rewritten", 1, [[1, 1]]]],
  );
});

void test("Undo of a removal at the end of the file names the file's last line", async (t) => {
  const { s } = await pushed(t, "end", {
    base: text("1"),
    reviewed: text("1", "keep", "X"),
    head: text("1", "keep"),
  });
  await write(s, [named(await shownOf(s))]);
  const undone = await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual(undone.location, { scope: "head", path: "f", side: "RIGHT", line: 2 });
});

void test("equal lines of a file that is gone do not answer for one another", async (t) => {
  const pr = setup(t, "purr-write-items-equal-gone-");
  const base = pr.commit({ o: "o\n", f: text("top", "tick();", "end") }, "base");
  const a = pr.commit({ f: text("top", "tick();", "tick();", "end") });
  await pr.check(pr.at([base, a]), "f");
  const s = pr.at([base, a, pr.commit({ f: null })]);
  await write(s, [], {
    changes: [{ path: "f", side: "LEFT", start: 1, end: 100, on: true }],
  });
  assert.deepEqual(
    (await shownOf(s)).items.map((i) => i.left),
    [1],
  );
});

/** Two equal statements were reviewed as added; the push took the first, and one of the PR's own is deleted. */
const aroundSend = {
  base: text("top", "tick();", "send();", "end"),
  reviewed: text("top", "send();", "tick();", "tick();", "end"),
  head: text("top", "send();", "audit();", "tick();", "end"),
};

void test("neither a deletion of the PR's own nor a review of the version itself clears a removal", async (t) => {
  const pr = setup(t, "purr-write-items-around-");
  const oids = [pr.commit({ f: aroundSend.base }, "base")];
  oids.push(pr.commit({ f: aroundSend.reviewed }));
  await markLines(pr.at(oids), "head", "RIGHT", 3, 4);
  oids.push(pr.commit({ f: aroundSend.head }));
  const s = pr.at(oids);
  const { items } = await shownOf(s);
  assert.deepEqual(
    items.map((i) => [i.kind, i.left]),
    [["removed", 1]],
  );
  await write(s, [], { changes: [{ path: "f", side: "LEFT", start: 2, end: 2, on: true }] });
  assert.deepEqual((await shownOf(s)).items, items);
  // The removal itself, in the view of what changed since that review.
  await markLines(s, `since:${oids[1]!}`, "LEFT", 1, 100);
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("a removal stands after the version before it was reviewed whole, at once or commit by commit", async (t) => {
  const { s } = await pushed(t, "around-whole", aroundSend);
  assert.deepEqual(
    (await shownOf(s)).items.map((i) => [i.firstLine, i.left]),
    [["tick();", 1]],
  );
  const pr = setup(t, "purr-write-items-around-commits-");
  const oids = [pr.commit({ f: aroundSend.base }, "base")];
  for (const f of [text("top", "send();", "end"), aroundSend.reviewed]) {
    oids.push(pr.commit({ f }));
    await resolve(pr.at(oids), oids.at(-1)!);
    await pr.check(pr.at(oids), "f", oids.at(-1));
  }
  oids.push(pr.commit({ f: aroundSend.head }));
  const after = pr.at(oids);
  assert.deepEqual(
    (await shownOf(after)).items.map((i) => [i.firstLine, i.left]),
    [["tick();", 1]],
  );
  await write(after, [], { changes: [{ path: "f", side: "LEFT", start: 2, end: 2, on: true }] });
  assert.equal((await shownOf(after)).items.length, 1);
});

void test("a line that moved in the reviewed version stands out once a push removes it", async (t) => {
  // git's line map pairs the line reviewed as added with the base's, which that version deleted.
  const { s } = await pushed(t, "moved", {
    base: text("s();", "u();", "s();"),
    reviewed: text("s();", "s();", "u();"),
    head: text("t();"),
  });
  const { items } = await shownOf(s);
  assert.deepEqual(
    items.map((i) => [i.firstLine, i.left]),
    [["u();", 1]],
  );
  await write(s, [], { changes: [{ path: "f", side: "LEFT", start: 1, end: 100, on: true }] });
  assert.deepEqual((await shownOf(s)).items, items);
});

void test("a removal reviewed in its own commit is done, whatever came between", async (t) => {
  const pr = setup(t, "purr-write-items-own-commit-");
  const oids = [pr.commit({ f: text("1", "2", "3") }, "base")];
  oids.push(pr.commit({ f: text("1", "X", "2", "3") }));
  await resolve(pr.at(oids), oids[1]!);
  await pr.check(pr.at(oids), "f", oids[1]);
  oids.push(pr.commit({ f: text("0", "1", "X", "2", "3") }));
  oids.push(pr.commit({ f: text("0", "1", "2", "3") }));
  const s = pr.at(oids);
  assert.equal((await shownOf(s)).items.length, 1);
  await resolve(s, oids[3]!);
  await pr.check(s, "f", oids[3]);
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("a place covers the lines it was shown to have left, not others left since", async (t) => {
  const pr = setup(t, "purr-write-items-place-");
  const held = text("1", "allow();", "charge();", "2");
  const base = pr.commit({ f: held }, "base");
  const a = pr.commit({ f: text("1", "2") });
  await pr.check(pr.at([base, a]), "f");
  const s = pr.at([base, a, pr.commit({ f: held })]);
  const since = `since:${a}`;
  await markLines(s, since, "RIGHT", 2);
  const shown = await shownOf(s);
  const [place] = shown.items[0]!.placements;
  assert.deepEqual([shown.items[0]!.kind, place!.left, place!.done], ["back", 1, [[2, 2]]]);
  await undoReviewWrite(s, undefined, "shown");
  await markLines(s, since, "RIGHT", 3);
  const now = await shownOf(s);
  const { response } = await write(s, [named(shown, 0, { at: place!.key })]);
  assert.equal(response.transactionId, "");
  assert.deepEqual((await shownOf(s)).items, now.items);
  // As it is now, it is the one line.
  const done = await write(s, [named(now, 0, { at: place!.key })]);
  assert.deepEqual([done.response.restoredLines, done.response.removedLines], [1, 0]);
  assert.equal(undoTop(reviewKey(s))?.label, "Marked 1 line reviewed");
  assert.deepEqual((await shownOf(s)).items, []);
});

void test("code that came back is named place by place, several at once", async (t) => {
  const words = (line: string): string => text(...line.split(" "));
  const { s } = await pushed(t, "several-places", {
    base: words("send; c b a log; a end"),
    reviewed: words("send; a log; end"),
    head: words("send; b log; a end"),
  });
  const shown = await shownOf(s);
  const index = shown.items.findIndex((i) => i.kind === "check");
  const { id, placements } = shown.items[index]!;
  await assert.rejects(
    write(s, [named(shown, index)]),
    (error) => error instanceof BadRequest && !isStale(error),
  );
  const both = placements.map((p) => named(shown, index, { at: p.key }));
  await assert.rejects(write(s, [both[0]!, both[0]!]), BadRequest);
  await write(s, both);
  assert.ok(!(await shownOf(s)).items.some((i) => i.id === id));
});

void test("one head line that two removals ask to look at again is one restored line", async (t) => {
  // `tick()` once at head: surely one removed line that is back, perhaps the other.
  const pr = setup(t, "purr-write-items-shared-");
  const oids = [pr.commit({ f: text("a", "b") }, "base")];
  oids.push(pr.commit({ f: text("a", "tick()", "tick()", "b") }));
  await pr.check(pr.at(oids), "f");
  oids.push(pr.commit({ f: text("tick()", "b") }));
  await markLines(pr.at(oids), `since:${oids[1]!}`, "LEFT", 1, 2);
  oids.push(pr.commit({ f: text("a", "tick()", "b") }));
  const s = pr.at(oids);
  const shown = await shownOf(s);
  const back = shown.items.flatMap(({ kind, placements }, index) =>
    kind === "back" || kind === "check"
      ? placements.map(({ key, look }) => ({ index, key, look }))
      : [],
  );
  assert.ok(back.length > 1, JSON.stringify(shown.items));
  const lines = new Set(back.flatMap(({ look }) => look.flat()));
  const { response } = await write(
    s,
    back.map(({ index, key }) => named(shown, index, { at: key })),
  );
  assert.equal(response.restoredLines, lines.size, JSON.stringify(back));
});

void test("Undo of what was reviewed of a gone file names that file, not the one with its path now", async (t) => {
  const pr = setup(t, "purr-write-items-replaced-");
  const b = pr.commit({ other: "o\n" }, "base");
  const oids = [b, pr.commit({ f: text("A") })];
  await pr.check(pr.at(oids), "f");
  oids.push(pr.commit({ f: null }), pr.commit({ f: text("unrelated", "file") }));
  const s = pr.at(oids);
  const { entries } = await signalOf(s);
  const gone = entries.find(({ headPath }) => headPath === null)!;
  await write(s, [named(gone)]);
  const { location } = await undoReviewWrite(s, undefined, "shown");
  assert.deepEqual(location, { scope: "head", path: "f", fileId: gone.fileId });
});
