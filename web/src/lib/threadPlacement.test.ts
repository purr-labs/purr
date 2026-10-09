// The thread placement rule (lib/threadPlacement.ts), one table per
// hypothesis from the "comments on unrelated lines" investigation. Every diff
// here is hand-built so a commit scope's numbering differs from head's.

import { describe, expect, it } from "vitest";

import type { DiffFile, DiffLine, LineMapPayload, ReviewThreadPayload } from "@purr/api-types";

import {
  emptyChurn,
  makeFile,
  makeFileThread,
  makeRangeView,
  makeSession,
  makeThread,
  scopeDiffRevs,
} from "../test/fixtures.tsx";
import { excerptAround } from "./inbox.ts";
import {
  anchorSource,
  diffSides,
  lastTouchingCommit,
  lineMapRequests,
  placedRangeStart,
  placeThreads,
  presentRows,
  settleHidden,
  threadsAt,
  type BlobRef,
  type DiffSides,
  type LineMapLookup,
} from "./threadPlacement.ts";

const HEAD = "head000000000000000000000000000000000000";
const BASE = "base000000000000000000000000000000000000";
const C1 = "c100000000000000000000000000000000000000";
const C2 = "c200000000000000000000000000000000000000";

const session = makeSession({
  base: BASE,
  head: HEAD,
  headFiles: [
    {
      status: "renamed",
      oldPath: "src/old.ts",
      path: "src/widget.ts",
      blob: "b",
      reviewed: false,
      additions: 1,
      deletions: 1,
      generated: false,
    },
  ],
  commits: [
    {
      oid: C1,
      short: "c1",
      author: "",
      date: "",
      subject: "",
      body: "",
      files: [],
      reviewedCount: 0,
      fileCount: 0,
      mode: "shown" as const,
      checks: null,
      left: `${C1}^`,
      baseline: "exact" as const,
      resolution: "fixture-exact",
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    },
    {
      oid: C2,
      short: "c2",
      author: "",
      date: "",
      subject: "",
      body: "",
      files: [],
      reviewedCount: 0,
      fileCount: 0,
      mode: "shown" as const,
      checks: null,
      left: `${C2}^`,
      baseline: "exact" as const,
      resolution: "fixture-exact",
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    },
  ],
});

const ctx = (oldNumber: number, newNumber: number, text: string): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});
const add = (newNumber: number, text: string): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber,
  text,
});
const del = (oldNumber: number, text: string): DiffLine => ({
  type: "del",
  oldNumber,
  newNumber: null,
  text,
});

const file = (lines: DiffLine[], paths: Partial<DiffFile> = {}): DiffFile => ({
  oldPath: "src/widget.ts",
  path: "src/widget.ts",
  oldBlob: null,
  newBlob: null,
  status: "modified",
  binary: false,
  hunks: [{ header: "", oldStart: 1, newStart: 1, lines }],
  displayPath: "src/widget.ts",
  additions: 0,
  deletions: 0,
  ...paths,
});

/** Head diff (base..head): head added lines 5-6, so head line 10 is base line 8. */
const headFile = file([
  ctx(3, 3, "three"),
  ctx(4, 4, "four"),
  add(5, "five (added)"),
  add(6, "six (added)"),
  ctx(5, 7, "seven"),
  ctx(6, 8, "eight"),
  ctx(7, 9, "nine"),
  ctx(8, 10, "ten — the commented line"),
  ctx(9, 11, "eleven"),
]);

/**
 * Commit C1's diff (C1^..C1). C1 is where "ten" was ADDED; it predates the
 * two head-only lines, so the same content is line 8 here, and its LEFT
 * side is C1's parent, whose numbering also differs from base's.
 */
const c1File = file([
  ctx(5, 5, "seven"),
  ctx(6, 6, "eight"),
  ctx(7, 7, "nine"),
  add(8, "ten — the commented line"),
  ctx(8, 9, "eleven"),
]);

/** head → C1 blob map: C1 lacks head's lines 5-6. */
const HEAD_TO_C1: LineMapPayload = {
  status: "mapped",
  hunks: [{ fromStart: 5, fromCount: 2, toStart: 4, toCount: 0 }],
};

const lookupWith =
  (table: Record<string, LineMapPayload | "failed">): LineMapLookup =>
  (from: BlobRef, to: BlobRef) =>
    table[`${from.rev}:${from.path}->${to.rev}:${to.path}`];

const NONE: LineMapLookup = () => undefined;

const rowText = (diff: DiffFile, side: "LEFT" | "RIGHT", line: number): string | undefined =>
  diff.hunks
    .flatMap((hunk) => hunk.lines)
    .find((row) => (side === "RIGHT" ? row.newNumber : row.oldNumber) === line)?.text;

const place = (
  threads: ReviewThreadPayload[],
  scope: string,
  diff: DiffFile,
  lookup: LineMapLookup,
) =>
  placeThreads(
    threads,
    session,
    diffSides(scopeDiffRevs(session, scope), diff)!,
    lookup,
    presentRows(diff.hunks),
  );

describe("H1 — head-relative line numbers are never applied to a commit scope's numbering", () => {
  const thread = makeThread({ id: "T", line: 10, side: "RIGHT" });

  it("head scope: GitHub's line/side map directly, no line map needed", () => {
    const result = place([thread], "head", headFile, NONE);
    expect(threadsAt(result.groups, "RIGHT", 10).map((t) => t.id)).toEqual(["T"]);
    expect(rowText(headFile, "RIGHT", 10)).toBe("ten — the commented line");
    expect(result.pending).toEqual([]);
    expect(
      lineMapRequests([thread], session, diffSides(scopeDiffRevs(session, "head"), headFile)!),
    ).toEqual([]);
  });

  it("commit scope: the thread waits for the head→commit blob map, then lands on the SAME CONTENT (line 8), not line 10", () => {
    const sides = diffSides(scopeDiffRevs(session, C1), c1File)!;
    expect(sides).toEqual({
      left: { rev: `${C1}^`, path: "src/widget.ts" },
      right: { rev: C1, path: "src/widget.ts" },
    });
    expect(lineMapRequests([thread], session, sides)).toEqual([
      { from: { rev: HEAD, path: "src/widget.ts" }, to: { rev: C1, path: "src/widget.ts" } },
    ]);
    const waiting = place([thread], C1, c1File, NONE);
    expect(waiting.pending).toEqual(["T"]);
    expect(waiting.groups.size).toBe(0);
    expect(waiting.unplaced).toEqual([]);

    const result = place(
      [thread],
      C1,
      c1File,
      lookupWith({ [`${HEAD}:src/widget.ts->${C1}:src/widget.ts`]: HEAD_TO_C1 }),
    );
    expect(threadsAt(result.groups, "RIGHT", 8).map((t) => t.id)).toEqual(["T"]);
    expect(threadsAt(result.groups, "RIGHT", 10)).toEqual([]);
    expect(rowText(c1File, "RIGHT", 8)).toBe("ten — the commented line");
  });

  it("a thread on a line the commit scope's blob does not have goes to `unplaced`, never a same-numbered row", () => {
    const onAdded = makeThread({ id: "A", line: 5, side: "RIGHT" }); // head's added line 5
    const result = place(
      [onAdded],
      C1,
      c1File,
      lookupWith({ [`${HEAD}:src/widget.ts->${C1}:src/widget.ts`]: HEAD_TO_C1 }),
    );
    expect(result.groups.size).toBe(0);
    expect(result.unplaced.map((t) => t.id)).toEqual(["A"]);
    // The row that WOULD have hosted it under the old numeric rule is unrelated:
    expect(rowText(c1File, "RIGHT", 5)).toBe("seven");
  });

  it("identical blobs (`same`) place at the same number without a map", () => {
    const result = place(
      [thread],
      C2,
      headFile,
      lookupWith({ [`${HEAD}:src/widget.ts->${C2}:src/widget.ts`]: { status: "same", hunks: [] } }),
    );
    expect(threadsAt(result.groups, "RIGHT", 10).map((t) => t.id)).toEqual(["T"]);
  });
});

describe("H2 — a LEFT thread is numbered at the PR BASE; a commit scope's left side is the PARENT", () => {
  const left = makeThread({ id: "L", line: 8, side: "LEFT", path: "src/widget.ts" });

  it("anchors to the base blob under the file's OLD path (renamed file)", () => {
    expect(anchorSource(left, session)).toEqual({
      rev: BASE,
      path: "src/old.ts",
      side: "LEFT",
      line: 8,
      startLine: null,
      exactOnly: false,
    });
  });

  it("head scope: base..head's left IS the base blob — direct", () => {
    const renamed = file(headFile.hunks[0]!.lines, { oldPath: "src/old.ts" });
    const result = place([left], "head", renamed, NONE);
    expect(threadsAt(result.groups, "LEFT", 8).map((t) => t.id)).toEqual(["L"]);
    expect(rowText(renamed, "LEFT", 8)).toBe("ten — the commented line");
  });

  it("commit scope: asks for base→parent and maps onto the parent's numbering", () => {
    const sides = diffSides(scopeDiffRevs(session, C1), c1File)!;
    expect(lineMapRequests([left], session, sides)).toEqual([
      { from: { rev: BASE, path: "src/old.ts" }, to: { rev: `${C1}^`, path: "src/widget.ts" } },
    ]);
    // The parent lacks base's lines 1-2 → base 8 is parent 6.
    const result = place(
      [left],
      C1,
      c1File,
      lookupWith({
        [`${BASE}:src/old.ts->${C1}^:src/widget.ts`]: {
          status: "mapped",
          hunks: [{ fromStart: 1, fromCount: 2, toStart: 0, toCount: 0 }],
        },
      }),
    );
    expect(threadsAt(result.groups, "LEFT", 6).map((t) => t.id)).toEqual(["L"]);
    expect(threadsAt(result.groups, "LEFT", 8)).toEqual([]);
    expect(rowText(c1File, "LEFT", 6)).toBe("eight");
  });
});

describe("H3 — outdated threads: originalCommit:originalLine, exact-only; `line` is never used", () => {
  const outdated = makeThread({
    id: "O",
    isOutdated: true,
    line: 10, // GitHub does report these on some outdated threads (observed live)
    originalLine: 8,
    originalCommit: C1,
    side: "RIGHT",
  });

  it("anchors to the original commit's blob, marked exact-only", () => {
    expect(anchorSource(outdated, session)).toEqual({
      rev: C1,
      path: "src/widget.ts",
      side: "RIGHT",
      line: 8,
      startLine: null,
      exactOnly: true,
    });
  });

  it("head scope: NOT placed at head line 10, nor at head line 8 — unplaced", () => {
    const result = place(
      [outdated],
      "head",
      headFile,
      lookupWith({
        [`${C1}:src/widget.ts->${HEAD}:src/widget.ts`]: { status: "mapped", hunks: [] },
      }),
    );
    expect(result.groups.size).toBe(0);
    expect(result.unplaced.map((t) => t.id)).toEqual(["O"]);
  });

  it("its own original commit's scope: placed exactly at originalLine", () => {
    const result = place([outdated], C1, c1File, NONE);
    expect(threadsAt(result.groups, "RIGHT", 8).map((t) => t.id)).toEqual(["O"]);
    expect(rowText(c1File, "RIGHT", 8)).toBe("ten — the commented line");
  });

  it("a scope whose blob is byte-identical to the original counts as exact", () => {
    const result = place(
      [outdated],
      C2,
      c1File,
      lookupWith({ [`${C1}:src/widget.ts->${C2}:src/widget.ts`]: { status: "same", hunks: [] } }),
    );
    expect(threadsAt(result.groups, "RIGHT", 8).map((t) => t.id)).toEqual(["O"]);
  });

  it("since:<originalCommit> scope: placed on the LEFT side at originalLine", () => {
    const sinceFile = file([
      ctx(5, 7, "seven"),
      ctx(6, 8, "eight"),
      ctx(7, 9, "nine"),
      ctx(8, 10, "ten — the commented line"),
      ctx(9, 11, "eleven"),
    ]);
    // The since view is loaded and its baseline is exact (T = R = C1).
    const withView = {
      ...session,
      ranges: {
        [`since:${C1}`]: makeRangeView({
          from: "fake-from",
          to: HEAD,
          left: C1,
          baseline: "exact" as const,
          resolution: "fixture-exact",
          files: [],
          churn: emptyChurn,
        }),
      },
    };
    const sides = diffSides(scopeDiffRevs(withView, `since:${C1}`), sinceFile)!;
    const result = placeThreads([outdated], withView, sides, NONE, presentRows(sinceFile.hunks));
    expect(threadsAt(result.groups, "LEFT", 8).map((t) => t.id)).toEqual(["O"]);
    expect(result.byId.get("O")?.side).toBe("LEFT");
    expect(result.byId.get("O")?.line).toBe(8);
    expect(rowText(sinceFile, "LEFT", 8)).toBe("ten — the commented line");
  });

  it("since scope before its view loads: no sides, so nothing is placed against a guessed left side", () => {
    // Without the view the baseline T is unknown; the reviewed oid in the
    // scope string is not the left side once the replay ran.
    expect(diffSides(scopeDiffRevs(session, `since:${C1}`), headFile)).toBeNull();
  });

  it("an outdated thread whose line map fails is recorded in failed and reasons as map-failed", () => {
    const result = place(
      [outdated],
      "head",
      headFile,
      lookupWith({
        [`${C1}:src/widget.ts->${HEAD}:src/widget.ts`]: "failed",
      }),
    );
    expect(result.failed).toEqual(["O"]);
    expect(result.unplaced.map((t) => t.id)).toEqual(["O"]);
    expect(result.reasons.get("O")).toBe("map-failed");
  });

  it("an outdated thread with no original commit (synthetic) or on the LEFT has no anchor", () => {
    expect(
      anchorSource(makeThread({ isOutdated: true, originalCommit: null }), session),
    ).toBeNull();
    expect(
      anchorSource(makeThread({ isOutdated: true, side: "LEFT", originalCommit: C1 }), session),
    ).toBeNull();
    const result = place(
      [makeThread({ id: "X", isOutdated: true, side: "LEFT" })],
      "head",
      headFile,
      NONE,
    );
    expect(result.unplaced.map((t) => t.id)).toEqual(["X"]);
  });

  it("an original commit a force-push removed from the PR makes the thread unplaceable outright — no map requested", () => {
    const gone = makeThread({
      id: "G",
      isOutdated: true,
      line: null,
      originalLine: 8,
      originalCommit: "dead000000000000000000000000000000000000",
    });
    expect(anchorSource(gone, session)).toBeNull();
    expect(
      lineMapRequests([gone], session, diffSides(scopeDiffRevs(session, "head"), headFile)!),
    ).toEqual([]);
    const result = place([gone], "head", headFile, NONE);
    expect(result.pending).toEqual([]);
    expect(result.groups.size).toBe(0);
    expect(result.unplaced.map((t) => t.id)).toEqual(["G"]);
  });

  it("while the original commit's map is loading the thread is pending, not misplaced", () => {
    const result = place([outdated], "head", headFile, NONE);
    expect(result.pending).toEqual(["O"]);
    expect(result.groups.size).toBe(0);
  });
});

describe("H4 — multi-line ranges", () => {
  it("marks every row of startLine..line on the anchor's side; the card hangs under the END line", () => {
    const range = makeThread({ id: "R", line: 10, startLine: 7, startSide: "RIGHT" });
    const result = place([range], "head", headFile, NONE);
    expect(threadsAt(result.groups, "RIGHT", 10).map((t) => t.id)).toEqual(["R"]);
    expect(threadsAt(result.groups, "RIGHT", 7)).toEqual([]);
    expect([...result.ranges].toSorted()).toEqual(["RIGHT:10", "RIGHT:7", "RIGHT:8", "RIGHT:9"]);
    expect(result.byId.get("R")).toEqual({
      item: range,
      side: "RIGHT",
      line: 10,
      startLine: 7,
      rangeLines: [7, 8, 9, 10],
    });
  });

  it("maps the range into a commit scope's numbering (7..10 at head → 5..8 in C1)", () => {
    const range = makeThread({ id: "R", line: 10, startLine: 7, startSide: "RIGHT" });
    const result = place(
      [range],
      C1,
      c1File,
      lookupWith({ [`${HEAD}:src/widget.ts->${C1}:src/widget.ts`]: HEAD_TO_C1 }),
    );
    expect(result.byId.get("R")).toMatchObject({ side: "RIGHT", line: 8, startLine: 5 });
    expect([...result.ranges].toSorted()).toEqual(["RIGHT:5", "RIGHT:6", "RIGHT:7", "RIGHT:8"]);
  });

  it("a range whose START did not survive loses its start (no whole range to replace) but still shades the rows that ARE commented", () => {
    const range = makeThread({ id: "R", line: 10, startLine: 5, startSide: "RIGHT" }); // 5-6 are head-only
    const result = place(
      [range],
      C1,
      c1File,
      lookupWith({ [`${HEAD}:src/widget.ts->${C1}:src/widget.ts`]: HEAD_TO_C1 }),
    );
    // Head 7..10 survive as C1's 5..8; head 5-6 have no row here.
    expect(result.byId.get("R")).toMatchObject({
      side: "RIGHT",
      line: 8,
      startLine: null,
      rangeLines: [5, 6, 7, 8],
    });
    expect([...result.ranges].toSorted()).toEqual(["RIGHT:5", "RIGHT:6", "RIGHT:7", "RIGHT:8"]);
  });

  it("a range that starts on the OTHER side (startSide ≠ side) is its end line only", () => {
    const mixed = makeThread({ id: "M", line: 10, startLine: 4, startSide: "LEFT", side: "RIGHT" });
    expect(anchorSource(mixed, session)?.startLine).toBeNull();
    const result = place([mixed], "head", headFile, NONE);
    expect([...result.ranges]).toEqual([]);
    expect(threadsAt(result.groups, "RIGHT", 10)).toHaveLength(1);
  });

  it("GitHub's `startLine === line` and `startLine: null` both mean single-line", () => {
    expect(anchorSource(makeThread({ line: 10, startLine: 10 }), session)?.startLine).toBeNull();
    expect(anchorSource(makeThread({ line: 10, startLine: null }), session)?.startLine).toBeNull();
  });
});

describe("H6 — rows hidden by context or whitespace: HIDDEN (to be expanded around), never dropped or guessed", () => {
  it("a correct line that is not among the rendered rows is `hidden` — placed, awaiting its context rows", () => {
    const narrow = file([ctx(3, 3, "three"), ctx(4, 4, "four"), add(5, "five (added)")]);
    const thread = makeThread({ id: "T", line: 10, side: "RIGHT" });
    const result = place([thread], "head", narrow, NONE);
    expect(result.groups.size).toBe(0);
    expect(result.unplaced).toEqual([]);
    expect(result.hidden.map((p) => [p.item.id, p.side, p.line])).toEqual([["T", "RIGHT", 10]]);
    // Once the pane has expanded and the line STILL has no row, it is
    // unplaced with the `no-row` reason — never silently gone.
    const settled = settleHidden(result);
    expect(settled.hidden).toEqual([]);
    expect(settled.unplaced.map((t) => t.id)).toEqual(["T"]);
    expect(settled.reasons.get("T")).toBe("no-row");
  });

  it("unplaceable threads carry the reason the block states", () => {
    const narrow = file([ctx(3, 3, "three"), add(5, "five (added)")]);
    const gone = makeThread({
      id: "G",
      isOutdated: true,
      line: null,
      originalLine: 3,
      originalCommit: "dead000000000000000000000000000000000000",
    });
    const leftOutdated = makeThread({ id: "L", isOutdated: true, side: "LEFT", line: null });
    const result = place([gone, leftOutdated], "head", narrow, NONE);
    expect(result.reasons.get("G")).toBe("original-gone");
    expect(result.reasons.get("L")).toBe("left-outdated");
    const mappedAway = makeThread({ id: "A", line: 5, side: "RIGHT" }); // head's added line 5
    const inC1 = place(
      [mappedAway],
      C1,
      c1File,
      lookupWith({ [`${HEAD}:src/widget.ts->${C1}:src/widget.ts`]: HEAD_TO_C1 }),
    );
    expect(inC1.reasons.get("A")).toBe("not-in-blob");
  });

  it("a CURRENT LEFT thread with no line is `left-no-line`, never called outdated", () => {
    const narrow = file([ctx(3, 3, "three"), add(5, "five (added)")]);
    // Observed live: `isOutdated: false` and `line: null` on the old side —
    // GitHub simply has no line for it. Calling that "outdated" (the old
    // catch-all) told the reader something the payload denies.
    const current = makeThread({ id: "N", side: "LEFT", line: null, isOutdated: false });
    const outdated = makeThread({ id: "O", side: "LEFT", line: null, isOutdated: true });
    const result = place([current, outdated], "head", narrow, NONE);
    expect(result.reasons.get("N")).toBe("left-no-line");
    expect(result.reasons.get("O")).toBe("left-outdated");
  });

  it("settleHidden asks the CALLER why each hidden thread has no row (only the pane knows its region's fate)", () => {
    const narrow = file([ctx(3, 3, "three"), ctx(4, 4, "four")]);
    const failed = makeThread({ id: "F", line: 10, side: "RIGHT" });
    const waiting = makeThread({ id: "W", line: 30, side: "RIGHT" });
    const result = place([failed, waiting], "head", narrow, NONE);
    expect(result.hidden.map((p) => p.item.id)).toEqual(["F", "W"]);
    const settled = settleHidden(result, (placement) =>
      placement.item.id === "F" ? "lines-failed" : "pending",
    );
    // A failed fetch is unplaced WITH its reason; one still in flight stays
    // "still locating" instead of being called unplaceable.
    expect(settled.unplaced.map((t) => t.id)).toEqual(["F"]);
    expect(settled.reasons.get("F")).toBe("lines-failed");
    expect(settled.pending).toEqual(["W"]);
    expect(settled.hidden).toEqual([]);
  });

  it("presentRows never offers an added row as a LEFT anchor", () => {
    const keys = presentRows([
      { header: "", oldStart: 1, newStart: 1, lines: [add(5, "x"), del(5, "y"), ctx(6, 6, "z")] },
    ]);
    expect([...keys].toSorted()).toEqual(["LEFT:5", "LEFT:6", "RIGHT:5", "RIGHT:6"]);
  });
});

describe("H7 — renames: sides are looked up by the blob's OWN path on each side", () => {
  it("a deleted file (path null) has no RIGHT side; an added file (oldPath null) has no LEFT side", () => {
    const deleted = file([del(1, "gone")], { path: null, displayPath: "src/widget.ts" });
    const sides: DiffSides = diffSides(scopeDiffRevs(session, "head"), deleted)!;
    expect(sides.right).toBeNull();
    expect(sides.left).toEqual({ rev: BASE, path: "src/widget.ts" });
    const onRight = makeThread({ id: "T", line: 1, side: "RIGHT" });
    expect(place([onRight], "head", deleted, NONE).unplaced.map((t) => t.id)).toEqual(["T"]);
    const added = file([add(1, "new")], { oldPath: null });
    expect(diffSides(scopeDiffRevs(session, "head"), added)!.left).toBeNull();
  });
});

describe("H8 — the inbox excerpt and the file view agree by construction", () => {
  it("excerptAround at the placement highlights the very row threadsAt hosts the thread under", () => {
    const thread = makeThread({ id: "T", line: 10, startLine: 8, startSide: "RIGHT" });
    const result = place([thread], "head", headFile, NONE);
    const placed = result.byId.get("T")!;
    const excerpt = excerptAround(headFile, placed.side, placed.line, placed.startLine)!;
    const highlighted = excerpt.lines[excerpt.anchorEnd]!;
    expect(highlighted.newNumber).toBe(10);
    expect(rowText(headFile, "RIGHT", 10)).toBe(highlighted.text);
    expect(threadsAt(result.groups, "RIGHT", highlighted.newNumber!).map((t) => t.id)).toEqual([
      "T",
    ]);
    expect(
      excerpt.lines.slice(excerpt.anchorStart, excerpt.anchorEnd + 1).map((l) => l.newNumber),
    ).toEqual([8, 9, 10]);
  });
});

describe("H9 — files and blobs the scope does not contain", () => {
  it("an `absent` map (the scope has no such blob on that side) leaves the thread unplaced", () => {
    const thread = makeThread({ id: "T", line: 10, side: "RIGHT" });
    const result = place(
      [thread],
      C1,
      c1File,
      lookupWith({
        [`${HEAD}:src/widget.ts->${C1}:src/widget.ts`]: { status: "absent", hunks: [] },
      }),
    );
    expect(result.unplaced.map((t) => t.id)).toEqual(["T"]);
  });

  it("FILE threads are never placed (they have their own block) and request no maps", () => {
    const fileThread = makeFileThread({ line: 1 });
    const result = place([fileThread], C1, c1File, NONE);
    expect(result.groups.size).toBe(0);
    expect(result.unplaced).toEqual([]);
    expect(
      lineMapRequests([fileThread], session, diffSides(scopeDiffRevs(session, C1), c1File)!),
    ).toEqual([]);
  });

  it("lineMapRequests dedupes identical blob pairs across threads", () => {
    const a = makeThread({ id: "A", line: 10 });
    const b = makeThread({ id: "B", line: 11 });
    expect(
      lineMapRequests([a, b], session, diffSides(scopeDiffRevs(session, C1), c1File)!),
    ).toHaveLength(1);
  });
});

describe("lastTouchingCommit", () => {
  const testSession = makeSession({
    commits: [
      {
        oid: "c1",
        short: "c1short",
        files: [makeFile("src/widget.ts")],
        author: "",
        date: "",
        subject: "",
        body: "",
        reviewedCount: 0,
        fileCount: 1,
        mode: "shown" as const,
        checks: null,
        left: "parent",
        baseline: "exact" as const,
        resolution: "fixture-exact",
        churn: {
          handwritten: { additions: 0, deletions: 0 },
          generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
          suffixes: [],
        },
      },
      {
        oid: "c2merge",
        short: "c2short",
        files: [makeFile("other.ts")],
        author: "",
        date: "",
        subject: "",
        body: "",
        reviewedCount: 0,
        fileCount: 1,
        mode: "shown" as const,
        checks: null,
        left: "parent",
        baseline: "exact" as const,
        resolution: "fixture-exact",
        churn: {
          handwritten: { additions: 0, deletions: 0 },
          generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
          suffixes: [],
        },
      },
      {
        oid: "c3",
        short: "c3short",
        files: [makeFile("unrelated.ts")],
        author: "",
        date: "",
        subject: "",
        body: "",
        reviewedCount: 0,
        fileCount: 1,
        mode: "shown" as const,
        checks: null,
        left: "parent",
        baseline: "exact" as const,
        resolution: "fixture-exact",
        churn: {
          handwritten: { additions: 0, deletions: 0 },
          generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
          suffixes: [],
        },
      },
    ],
  });

  it("returns the commit itself if it touched the file", () => {
    const found = lastTouchingCommit(testSession, "c1", "src/widget.ts");
    expect(found?.oid).toBe("c1");
  });

  it("walks backward to find the last commit touching the file when the head commit did not touch it", () => {
    const found = lastTouchingCommit(testSession, "c2merge", "src/widget.ts");
    expect(found?.oid).toBe("c1");
    expect(found?.short).toBe("c1short");
  });

  it("returns undefined when no commit up to headCommit touched the file", () => {
    const found = lastTouchingCommit(testSession, "c1", "other.ts");
    expect(found).toBeUndefined();
  });
});

/** A RIGHT placement ending at `line`. */
const placed = (line: number, startLine: number | null, rangeLines: number[]) => ({
  item: makeThread(),
  side: "RIGHT" as const,
  line,
  startLine,
  rangeLines,
});

describe("placedRangeStart", () => {
  it("is the range start when the whole range survived", () => {
    expect(placedRangeStart(placed(9, 4, [4, 5, 6, 7, 8, 9]))).toBe(4);
  });

  it("is the first mapped row when the range lost rows or gained some here", () => {
    expect(placedRangeStart(placed(9, null, [3, 4, 9]))).toBe(3);
  });

  it("is null for a single row, including a range mapped down to its end row", () => {
    expect(placedRangeStart(placed(6, null, [6]))).toBeNull();
  });
});
