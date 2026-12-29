// Lines asked about, found again in another version of the change.
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import type { AiAskedPlace, AiLines } from "@purr/api-types";

import { followPlaces, nameBefore, type Follow } from "../src/ai/follow.ts";
import { file, historyOf, numbered, type Files } from "./helpers/aiChange.ts";
import { builderGit } from "./helpers/fixtureGit.ts";

const LINES = numbered(40);

const lines = (from: number, to = from): AiLines => ({ from, to });

/** A change of two versions, each with what it is based on: [base, head] and [base, head]. */
const pushed = (
  t: TestContext,
  versions: readonly [base: Files, head: Files, newBase: Files, newHead: Files],
) => {
  const { dir, oids } = historyOf(t, versions);
  const [left = "", right = "", newLeft = "", newRight = ""] = oids;
  const to = { left: newLeft, right: newRight };
  const known = new Set(oids);
  const follow = async (
    how: Follow,
    asked: Omit<AiAskedPlace, "revs">,
    revs = { left, right },
  ): Promise<unknown> => {
    const isKnown = async (rev: string) => (known.has(rev) ? rev : null);
    const [found] = await followPlaces(dir, [{ ...asked, revs }], to, how, isKnown);
    if (found === undefined || "lost" in found) return found?.lost;
    assert.deepEqual(found.place.revs, to);
    const { revs: _, ...place } = found.place;
    return place;
  };
  return { dir, to, follow, revs: { left, right } };
};

/** `a.ts` with `LINES`, and what a push makes of it. */
const edited = (t: TestContext, after: readonly string[]) =>
  pushed(t, [{ "a.ts": file(["old"]) }, { "a.ts": file(LINES) }, {}, { "a.ts": file(after) }]);

const right = (from: number, to = from) => ({ path: "a.ts", right: lines(from, to) });

void test("lines that only moved are found", async (t) => {
  const { follow } = edited(t, [...numbered(20, "new"), ...LINES]);
  assert.deepEqual(await follow("exact", right(5, 9)), right(25, 29));
  assert.deepEqual(await follow("nearest", right(5, 9)), right(25, 29));
});

void test("lines with others put between them are not the same lines any more", async (t) => {
  const { follow } = edited(t, LINES.toSpliced(6, 0, "between"));
  assert.equal(await follow("exact", right(5, 9)), "changed");
  assert.deepEqual(await follow("nearest", right(5, 9)), right(5, 10));
  // Right above and right below them changes nothing.
  assert.deepEqual(await follow("exact", right(5, 6)), right(5, 6));
  assert.deepEqual(await follow("exact", right(7, 9)), right(8, 10));
});

void test("an edited line", async (t) => {
  // Line 10 became three.
  const { follow } = edited(t, LINES.toSpliced(9, 1, "x", "y", "z"));
  for (const [range, now] of [
    [right(10, 12), right(10, 14)],
    [right(9, 11), right(9, 13)],
    [right(8, 10), right(8, 12)],
    [right(10), right(10, 12)],
  ] as const) {
    assert.equal(await follow("exact", range), "changed");
    assert.deepEqual(await follow("nearest", range), now);
  }
  assert.deepEqual(await follow("exact", right(9)), right(9));
  assert.deepEqual(await follow("exact", right(11)), right(13));
});

void test("one line became five, and five became one", async (t) => {
  const grown = edited(t, LINES.toSpliced(4, 1, ...numbered(5, "x")));
  assert.deepEqual(await grown.follow("nearest", right(5)), right(5, 9));
  const shrunk = edited(t, LINES.toSpliced(4, 5, "x"));
  assert.deepEqual(await shrunk.follow("nearest", right(5, 9)), right(5));
  assert.deepEqual(await shrunk.follow("nearest", right(6, 7)), right(5));
});

void test("all of it was deleted", async (t) => {
  for (const [from, to] of [
    [1, 3],
    [20, 22],
    [38, 40],
  ] as const) {
    const { follow } = edited(t, LINES.toSpliced(from - 1, to - from + 1));
    assert.equal(await follow("nearest", right(from, to)), "changed");
    assert.equal(await follow("nearest", right(from)), "changed");
  }
  // The rest of what was partly deleted is left.
  const { follow } = edited(t, LINES.toSpliced(19, 3));
  assert.deepEqual(await follow("nearest", right(18, 21)), right(18, 19));
  assert.deepEqual(await follow("nearest", right(21, 24)), right(20, 21));
  const gone = pushed(t, [{ "a.ts": file(LINES) }, {}, {}, { "a.ts": null, "b.ts": "b\n" }]);
  assert.equal(await gone.follow("nearest", right(5)), "changed");
  assert.equal(await gone.follow("exact", right(5)), "changed");
});

void test("one side is left", async (t) => {
  const { follow } = pushed(t, [
    { "a.ts": file(LINES) },
    { "a.ts": file(LINES.with(9, "ten")) },
    { "a.ts": file(LINES.toSpliced(9, 1)) },
    { "a.ts": file(["new", ...LINES.with(9, "ten")]) },
  ]);
  const both = { path: "a.ts", left: lines(10), right: lines(10) };
  assert.deepEqual(await follow("nearest", both), { path: "a.ts", right: lines(11) });
  assert.equal(await follow("exact", both), "changed");
});

void test("the change renames a.ts to b.ts, and a push makes it c.ts", async (t) => {
  const { follow } = pushed(t, [
    { "a.ts": file(LINES) },
    { "a.ts": null, "b.ts": file(LINES.with(9, "ten")) },
    { "b.ts": null, "a.ts": file(["new", ...LINES]) },
    { "a.ts": null, "c.ts": file(["new", ...LINES.with(9, "ten")]) },
  ]);
  const both = { path: "b.ts", left: lines(10), right: lines(10, 11) };
  const now = { path: "c.ts", left: lines(11), right: lines(11, 12) };
  assert.deepEqual(await follow("exact", both), now);
  assert.deepEqual(await follow("nearest", both), now);
  // With one side only, the file is still named as the change lists it.
  assert.deepEqual(await follow("exact", { path: "b.ts", left: lines(10) }), {
    path: "c.ts",
    left: lines(11),
  });
  assert.deepEqual(await follow("exact", { path: "b.ts", right: lines(10) }), {
    path: "c.ts",
    right: lines(11),
  });
});

void test("the base renames it too", async (t) => {
  const { follow } = pushed(t, [
    { "a.ts": file(LINES) },
    { "a.ts": file(LINES.with(9, "ten")) },
    { "a.ts": null, "z.ts": file(LINES) },
    { "z.ts": file(LINES.with(9, "ten")) },
  ]);
  const both = { path: "a.ts", left: lines(10), right: lines(10) };
  assert.deepEqual(await follow("exact", both), { ...both, path: "z.ts" });
});

void test("a push pairs the file with another one: a removed line stays its own file's", async (t) => {
  // `c.ts` was `a.ts`, and is `b.ts` after the push. Both have a line 10.
  const b = numbered(40, "other");
  const base = { "a.ts": file(LINES), "b.ts": file(b) };
  const { follow } = pushed(t, [
    base,
    { "a.ts": null, "c.ts": file(LINES.with(9, "ten")) },
    base,
    { "a.ts": null, "b.ts": null, "c.ts": file(b.with(9, "ten")) },
  ]);
  const removed = { path: "c.ts", left: lines(10) };
  assert.deepEqual(await follow("exact", removed), { path: "a.ts", left: lines(10) });
  assert.deepEqual(await follow("nearest", removed), { path: "a.ts", left: lines(10) });
});

void test("another file that has the old name by now is never followed into", async (t) => {
  const long = numbered(100);
  const { follow } = pushed(t, [
    { "a.ts": file(["old"]) },
    { "a.ts": file(long) },
    {},
    // One of its lines is as it was, in the file that is there now.
    { "c.ts": file(long), "a.ts": file([...numbered(100, "other"), "line 10"]) },
  ]);
  assert.deepEqual(await follow("exact", right(10)), { path: "c.ts", right: lines(10) });
  assert.deepEqual(await follow("nearest", right(10)), { path: "c.ts", right: lines(10) });
});

void test("lines are not followed exactly where two files could have them", async (t) => {
  // Long enough for git to see a rewrite, and with too much in common for it to be one.
  const shared = numbered(120, "import");
  const own = numbered(60, "moved");
  const { follow } = pushed(t, [
    { "a.ts": file(["old"]) },
    { "a.ts": file([...shared, ...own]) },
    {},
    { "c.ts": file([...shared, ...own]), "a.ts": file([...shared, ...numbered(60, "other")]) },
  ]);
  for (const range of [right(5), right(130)]) {
    assert.equal(await follow("exact", range), "changed");
  }
  assert.deepEqual(await follow("nearest", right(5)), right(5));
});

void test("a copy of an unchanged file, or of another one, does not make lines doubtful", async (t) => {
  const { follow } = pushed(t, [
    { "a.ts": file(["old"]) },
    { "a.ts": file(LINES), "b.ts": file(numbered(40, "b")), "d.ts": file(numbered(40, "d")) },
    {},
    // Of the two that were edited, the other one was copied too.
    {
      "copy.ts": file(LINES),
      "b.ts": file(numbered(41, "b")),
      "d.ts": file(numbered(41, "d")),
      "e.ts": file(numbered(40, "d")),
    },
  ]);
  assert.deepEqual(await follow("exact", right(5)), right(5));
  assert.deepEqual(await follow("exact", { path: "b.ts", right: lines(5) }), {
    path: "b.ts",
    right: lines(5),
  });
});

void test("the sides went to two files", async (t) => {
  // What the change has of a.ts is in b.ts now, while the base still has a.ts as it was.
  const { follow } = pushed(t, [
    { "a.ts": file(LINES) },
    { "a.ts": file(numbered(40, "rewritten")) },
    { "a.ts": file(LINES) },
    { "a.ts": null, "b.ts": file(numbered(40, "rewritten")) },
  ]);
  const both = { path: "a.ts", left: lines(3), right: lines(4) };
  assert.equal(await follow("exact", both), "changed");
  assert.deepEqual(await follow("nearest", both), { path: "b.ts", right: lines(4) });
});

void test("line endings and a file without a last newline do not count as an edit of other lines", async (t) => {
  const crlf = edited(t, LINES.with(4, "line 5\r"));
  assert.deepEqual(await crlf.follow("exact", right(6, 9)), right(6, 9));
  assert.equal(await crlf.follow("exact", right(5)), "changed");
  const open = pushed(t, [
    { "a.ts": "" },
    { "a.ts": LINES.join("\n") },
    {},
    { "a.ts": file([...LINES, "more"]) },
  ]);
  assert.deepEqual(await open.follow("exact", right(38, 39)), right(38, 39));
  assert.deepEqual(await open.follow("nearest", right(40)), right(40, 41));
});

void test("a binary file has no lines to follow", async (t) => {
  const { follow } = pushed(t, [
    { "a.bin": "\0a\n" },
    { "a.bin": "\0b\n" },
    { "a.bin": "\0c\n" },
    { "a.bin": "\0d\n" },
  ]);
  assert.equal(await follow("nearest", { path: "a.bin", right: lines(1) }), "changed");
});

void test("a file with a NUL that its repository calls text has lines", async (t) => {
  const { dir, follow } = pushed(t, [
    { "a.dat": "\0a\n" },
    { "a.dat": "\0a\nb\n" },
    {},
    { "a.dat": "new\n\0a\nb\n" },
  ]);
  const place = (line: number) => ({ path: "a.dat", right: lines(line) });
  assert.equal(await follow("exact", place(2)), "changed");
  writeFileSync(join(dir, ".gitattributes"), "*.dat diff\n");
  assert.deepEqual(await follow("exact", place(2)), place(3));
});

void test("a version that purr does not know here is not asked of git", async (t) => {
  const { dir, to, revs } = edited(t, LINES);
  const asked: string[] = [];
  const isKnown = async (rev: string): Promise<string | null> => {
    asked.push(rev);
    return rev === revs.left ? rev : null;
  };
  const names = ["head", "base", "main", "--all", "", revs.right.slice(0, 12), `${revs.right}^^`];
  const places = names.map((name) => ({ ...right(5), revs: { ...revs, right: name } }));
  assert.deepEqual(
    await followPlaces(dir, places, to, "exact", isKnown),
    names.map(() => ({ lost: "unknown" })),
  );
  assert.deepEqual(asked, []);
  const other = [{ ...right(5), revs }];
  assert.deepEqual(await followPlaces("/nowhere", other, to, "nearest", isKnown), [
    { lost: "unknown" },
  ]);
  assert.deepEqual(asked, [revs.right]);
});

void test("the version of the side no line is on may be one purr does not know", async (t) => {
  const { follow, revs } = edited(t, ["new", ...LINES]);
  const unknown = "1".repeat(40);
  assert.deepEqual(await follow("exact", right(5), { ...revs, left: unknown }), right(6));
  const left = { path: "a.ts", left: lines(1) };
  assert.equal(await follow("exact", left, { ...revs, left: unknown }), "unknown");
});

void test("lines without versions are those of the view, and lines of the view stay", async (t) => {
  const { dir, to } = edited(t, LINES);
  const none = async () => null;
  const found = await followPlaces(dir, [right(5), { ...right(6), revs: to }], to, "exact", none);
  assert.deepEqual(found, [
    { place: { ...right(5), revs: to } },
    { place: { ...right(6), revs: to } },
  ]);
});

void test("a version git lost is told from a file that is gone, and from a failure", async (t) => {
  const { dir, to, revs } = edited(t, ["new", ...LINES]);
  const all = async (rev: string) => rev;
  const lost = { ...right(5), revs: { left: revs.left, right: "2".repeat(40) } };
  const missing = { path: "none.ts", right: lines(1), revs };
  const [first, second, third] = await followPlaces(
    dir,
    [lost, missing, { ...right(5), revs }],
    to,
    "exact",
    all,
  );
  assert.deepEqual([first, second], [{ lost: "unknown" }, { lost: "changed" }]);
  assert.ok(third && "place" in third);
  // The view itself is never one that is only lost.
  const nowhere = { left: "3".repeat(40), right: "3".repeat(40) };
  await assert.rejects(followPlaces(dir, [{ ...right(5), revs }], nowhere, "exact", all));
});

void test("a diff that failed is an error", async (t) => {
  const { dir, to, revs } = edited(t, ["new", ...LINES]);
  const blob = builderGit("-C", dir, "rev-parse", `${revs.right}:a.ts`);
  const at = join(dir, ".git", "objects", blob.slice(0, 2), blob.slice(2));
  // It is there, and cannot be read.
  chmodSync(at, 0o600);
  writeFileSync(at, "broken");
  const places = [
    { path: "other.ts", right: lines(1), revs: to },
    { ...right(5), revs },
  ];
  await assert.rejects(followPlaces(dir, places, to, "nearest", async (rev) => rev));
});

void test("the name a file had in an earlier version", async (t) => {
  const twin = file(numbered(30, "twin"));
  const { dir, oids } = historyOf(t, [
    {
      "old.ts": file(LINES),
      "a.ts": file(numbered(30, "a")),
      "kept.ts": "kept\n",
      "edited.ts": "old\n",
    },
    {
      "old.ts": null,
      "new.ts": file(LINES),
      "b.ts": file(numbered(30, "a")),
      "a.ts": twin,
      "edited.ts": "new\n",
      "added.ts": "added\n",
    },
  ]);
  const [from = "", until = ""] = oids;
  const before = (path: string, since = from) =>
    nameBefore(since, until, path, { dir, signal: AbortSignal.timeout(10_000) });
  assert.equal(await before("new.ts"), "old.ts");
  assert.equal(await before("kept.ts"), "kept.ts");
  assert.equal(await before("edited.ts"), "edited.ts");
  assert.equal(await before("added.ts"), null);
  // It could be a file that is still there under its own name.
  assert.equal(await before("b.ts"), null);
  assert.equal(await before("added.ts", until), "added.ts");
});
