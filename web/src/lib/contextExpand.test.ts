// Context expansion around placed-but-hidden threads (lib/threadPlacement.ts
// `contextRegions` / `spliceContext`): GitHub shows a comment on an unchanged
// line by expanding the hunk around it; purr splices ±CONTEXT_RADIUS rows of
// the scope's blob in as a synthetic hunk, numbered exactly, merged into a
// touching hunk, never duplicating a row.

import { describe, expect, it } from "vitest";

import type { DiffFile, DiffLine, LineMapPayload, ReviewThreadPayload } from "@purr/api-types";

import { makeSession, makeThread } from "../test/fixtures.tsx";
import { excerptAround } from "./inbox.ts";
import {
  contextRegions,
  diffSides,
  placeThreads,
  presentRows,
  spliceContext,
  threadsAt,
  type BlobRef,
  type LineMapLookup,
} from "./threadPlacement.ts";

const HEAD = "head000000000000000000000000000000000000";
const BASE = "base000000000000000000000000000000000000";
const C1 = "c100000000000000000000000000000000000000";

const session = makeSession({
  base: BASE,
  head: HEAD,
  headFiles: [
    {
      status: "modified",
      oldPath: "src/widget.ts",
      path: "src/widget.ts",
      blob: "bh",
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
      checks: null,
      churn: {
        handwritten: { additions: 0, deletions: 0 },
        generated: { additions: 0, deletions: 0, totalFiles: 0, files: [] },
        suffixes: [],
      },
    },
  ],
});

const ctx = (o: number, n: number, text: string): DiffLine => ({
  type: "context",
  oldNumber: o,
  newNumber: n,
  text,
});
const add = (n: number, text: string): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber: n,
  text,
});
const del = (o: number, text: string): DiffLine => ({
  type: "del",
  oldNumber: o,
  newNumber: null,
  text,
});
const hunk = (lines: DiffLine[], header = ""): DiffFile["hunks"][number] => {
  const firstOld = lines.find((l) => l.oldNumber !== null)?.oldNumber ?? 0;
  const firstNew = lines.find((l) => l.newNumber !== null)?.newNumber ?? 0;
  return { header, oldStart: firstOld, newStart: firstNew, lines };
};
const file = (hunks: DiffFile["hunks"]): DiffFile => ({
  oldPath: "src/widget.ts",
  path: "src/widget.ts",
  status: "modified",
  binary: false,
  hunks,
  displayPath: "src/widget.ts",
  additions: 0,
  deletions: 0,
});

/** The head blob: 40 lines, "L<n>" each — a stand-in for GET .../lines. */
const BLOB = Array.from({ length: 40 }, (_, i) => `L${i + 1}`);
const linesOf = (from: number, to: number): string[] => BLOB.slice(from - 1, Math.min(to, 40));
const fill = (regions: { from: number; to: number }[]) =>
  regions.map((r) => ({ from: r.from, lines: linesOf(r.from, r.to) }));

// Head diff at context 3: one hunk, old 4..8 / new 4..9 (line 6 inserted).
// The blob text of an unchanged line is "L<new number>".
const headFile = file([
  hunk(
    [
      ctx(4, 4, "L4"),
      ctx(5, 5, "L5"),
      add(6, "L6"),
      ctx(6, 7, "L7"),
      ctx(7, 8, "L8"),
      ctx(8, 9, "L9"),
    ],
    "fn a()",
  ),
]);

const NONE: LineMapLookup = () => undefined;
const lookupWith =
  (table: Record<string, LineMapPayload>): LineMapLookup =>
  (from: BlobRef, to: BlobRef) =>
    table[`${from.rev}:${from.path}->${to.rev}:${to.path}`];

const place = (
  threads: ReviewThreadPayload[],
  scope: string,
  diff: DiffFile,
  lookup: LineMapLookup,
) =>
  placeThreads(threads, session, diffSides(session, scope, diff), lookup, presentRows(diff.hunks));

const rowsOf = (diff: DiffFile) =>
  diff.hunks.map((h) => ({
    synthetic: h.synthetic ?? false,
    rows: h.lines.map((l) => `${l.oldNumber ?? "-"}/${l.newNumber ?? "-"}:${l.text}`),
  }));

describe("a thread 10 lines past the last hunk", () => {
  const thread = makeThread({ id: "T", line: 20, side: "RIGHT" }); // unchanged line 20

  it("head scope: hidden at first; its region is ±3 around 20; the spliced hunk is numbered old = new − 1", () => {
    const first = place([thread], "head", headFile, NONE);
    expect(first.hidden.map((p) => p.line)).toEqual([20]);
    const regions = contextRegions(headFile.hunks, first.hidden);
    expect(regions).toEqual([{ from: 17, to: 23 }]);
    const shown = spliceContext(headFile, fill(regions));
    expect(rowsOf(shown)).toEqual([
      { synthetic: false, rows: ["4/4:L4", "5/5:L5", "-/6:L6", "6/7:L7", "7/8:L8", "8/9:L9"] },
      {
        synthetic: true,
        rows: [
          "16/17:L17",
          "17/18:L18",
          "18/19:L19",
          "19/20:L20",
          "20/21:L21",
          "21/22:L22",
          "22/23:L23",
        ],
      },
    ]);
    expect(shown.hunks[1]).toMatchObject({ oldStart: 16, newStart: 17, header: "" });
    const second = place([thread], "head", shown, NONE);
    expect(threadsAt(second.groups, "RIGHT", 20).map((t) => t.id)).toEqual(["T"]);
    expect(second.hidden).toEqual([]);
    expect(second.unplaced).toEqual([]);
  });

  it("commit scope: the mapped line drives the region (head 20 → C1 18), rows from C1's blob", () => {
    // C1 lacks head's lines 6-7 (inserted later): head 20 → C1 18.
    const c1File = file([hunk([ctx(2, 2, "L2"), add(3, "c1 change"), ctx(3, 4, "L4")])]);
    const map: LineMapPayload = {
      status: "mapped",
      hunks: [{ fromStart: 6, fromCount: 2, toStart: 5, toCount: 0 }],
    };
    const lookup = lookupWith({ [`${HEAD}:src/widget.ts->${C1}:src/widget.ts`]: map });
    const first = place([thread], C1, c1File, lookup);
    expect(first.hidden.map((p) => p.line)).toEqual([18]);
    const regions = contextRegions(c1File.hunks, first.hidden);
    expect(regions).toEqual([{ from: 15, to: 21 }]);
    // The C1 diff's only hunk added one line before, so old = new − 1 there.
    const shown = spliceContext(c1File, [{ from: 15, lines: ["a", "b", "c", "d", "e", "f", "g"] }]);
    expect(shown.hunks[1]!.lines.map((l) => `${l.oldNumber}/${l.newNumber}`)).toEqual([
      "14/15",
      "15/16",
      "16/17",
      "17/18",
      "18/19",
      "19/20",
      "20/21",
    ]);
    const second = place([thread], C1, shown, lookup);
    expect(threadsAt(second.groups, "RIGHT", 18).map((t) => t.id)).toEqual(["T"]);
  });

  it("the folder view is the same function on the same file — one section's diff, nothing pane-specific", () => {
    // (FolderDiff renders each section through FileDiffBody → the same hook;
    // this pins the pure step both take.)
    const first = place([thread], "head", headFile, NONE);
    expect(contextRegions(headFile.hunks, first.hidden)).toEqual([{ from: 17, to: 23 }]);
  });
});

describe("regions that touch existing rows or each other", () => {
  it("a thread just past a hunk's context margin merges INTO that hunk — no duplicate rows, no second head", () => {
    const thread = makeThread({ id: "T", line: 11, side: "RIGHT" }); // hunk ends at new 9
    const first = place([thread], "head", headFile, NONE);
    const regions = contextRegions(headFile.hunks, first.hidden);
    expect(regions).toEqual([{ from: 8, to: 14 }]); // overlaps rows 8-9 the hunk already has
    const shown = spliceContext(headFile, fill(regions));
    expect(shown.hunks).toHaveLength(1);
    expect(shown.hunks[0]!.synthetic).toBeUndefined();
    expect(shown.hunks[0]!.header).toBe("fn a()");
    const news = shown.hunks[0]!.lines.map((l) => l.newNumber);
    expect(news).toEqual([4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
    expect(new Set(news).size).toBe(news.length);
    expect(shown.hunks[0]!.lines.at(-1)).toEqual(ctx(13, 14, "L14"));
  });

  it("a region ending right before a hunk is prepended to it", () => {
    const thread = makeThread({ id: "T", line: 1, side: "RIGHT" });
    const first = place([thread], "head", headFile, NONE);
    const regions = contextRegions(headFile.hunks, first.hidden);
    expect(regions).toEqual([{ from: 1, to: 4 }]);
    const shown = spliceContext(headFile, fill(regions));
    expect(shown.hunks).toHaveLength(1);
    expect(shown.hunks[0]).toMatchObject({ oldStart: 1, newStart: 1, header: "fn a()" });
    expect(shown.hunks[0]!.lines.slice(0, 4).map((l) => l.text)).toEqual(["L1", "L2", "L3", "L4"]);
  });

  it("two threads whose expansions overlap share one merged synthetic hunk", () => {
    const a = makeThread({ id: "A", line: 20, side: "RIGHT" });
    const b = makeThread({ id: "B", line: 24, side: "RIGHT" });
    const first = place([a, b], "head", headFile, NONE);
    const regions = contextRegions(headFile.hunks, first.hidden);
    expect(regions).toEqual([{ from: 17, to: 27 }]);
    const shown = spliceContext(headFile, fill(regions));
    expect(shown.hunks).toHaveLength(2);
    expect(shown.hunks[1]!.lines.map((l) => l.newNumber)).toEqual([
      17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
    ]);
    const second = place([a, b], "head", shown, NONE);
    expect(threadsAt(second.groups, "RIGHT", 20).map((t) => t.id)).toEqual(["A"]);
    expect(threadsAt(second.groups, "RIGHT", 24).map((t) => t.id)).toEqual(["B"]);
  });

  it("two far-apart threads get two synthetic hunks, in file order", () => {
    const a = makeThread({ id: "A", line: 30, side: "RIGHT" });
    const b = makeThread({ id: "B", line: 20, side: "RIGHT" });
    const first = place([a, b], "head", headFile, NONE);
    const regions = contextRegions(headFile.hunks, first.hidden);
    expect(regions).toEqual([
      { from: 17, to: 23 },
      { from: 27, to: 33 },
    ]);
    const shown = spliceContext(headFile, fill(regions));
    expect(shown.hunks.map((h) => h.newStart)).toEqual([4, 17, 27]);
  });

  it("a multi-line hidden thread's whole range is covered", () => {
    const range = makeThread({ id: "R", line: 25, startLine: 21, startSide: "RIGHT" });
    const first = place([range], "head", headFile, NONE);
    expect(contextRegions(headFile.hunks, first.hidden)).toEqual([{ from: 18, to: 28 }]);
  });

  it("a region past the blob's end takes what the blob has", () => {
    const thread = makeThread({ id: "T", line: 39, side: "RIGHT" });
    const first = place([thread], "head", headFile, NONE);
    const regions = contextRegions(headFile.hunks, first.hidden);
    expect(regions).toEqual([{ from: 36, to: 42 }]);
    const shown = spliceContext(headFile, fill(regions)); // blob has 40 lines
    expect(shown.hunks[1]!.lines.map((l) => l.newNumber)).toEqual([36, 37, 38, 39, 40]);
  });

  it("nothing to splice returns the same file object (no relayout)", () => {
    expect(spliceContext(headFile, [])).toBe(headFile);
    expect(spliceContext(headFile, [{ from: 4, lines: ["L4", "L5"] }])).toBe(headFile);
  });
});

describe("LEFT-side and -w hidden rows", () => {
  it("a LEFT thread on an unchanged line converts through the hunk offsets to its new number", () => {
    // Old line 19 is new line 20 (one line inserted before it).
    const left = makeThread({ id: "L", line: 19, side: "LEFT" });
    const first = place([left], "head", headFile, NONE);
    expect(first.hidden.map((p) => [p.side, p.line])).toEqual([["LEFT", 19]]);
    const regions = contextRegions(headFile.hunks, first.hidden);
    expect(regions).toEqual([{ from: 17, to: 23 }]);
    const shown = spliceContext(headFile, fill(regions));
    const second = place([left], "head", shown, NONE);
    expect(threadsAt(second.groups, "LEFT", 19).map((t) => t.id)).toEqual(["L"]);
    // …and the row it hangs under is the (19, 20) context row.
    const row = shown.hunks[1]!.lines.find((l) => l.oldNumber === 19)!;
    expect(row.newNumber).toBe(20);
  });

  it("a deletion-only hunk before the region keeps numbering exact (old runs ahead of new)", () => {
    // `@@ -5,2 +4,0 @@`: old 5-6 deleted; afterwards old = new + 2.
    const deleting = file([
      { header: "", oldStart: 5, newStart: 4, lines: [del(5, "gone a"), del(6, "gone b")] },
    ]);
    const thread = makeThread({ id: "T", line: 10, side: "RIGHT" });
    const first = place([thread], "head", deleting, NONE);
    const shown = spliceContext(deleting, fill(contextRegions(deleting.hunks, first.hidden)));
    expect(shown.hunks[1]!.lines.map((l) => `${l.oldNumber}/${l.newNumber}`)).toEqual([
      "9/7",
      "10/8",
      "11/9",
      "12/10",
      "13/11",
      "14/12",
      "15/13",
    ]);
  });

  it("-w: a whitespace-only-changed line git left out of the hunks is expanded around like any other unchanged line", () => {
    // With `-w`, line 20 (indentation-only change) is neither add nor del nor
    // within context; numbering is unaffected (both sides advance). The row
    // shows the blob's current text.
    const thread = makeThread({ id: "T", line: 20, side: "RIGHT" });
    const first = place([thread], "head", headFile, NONE);
    const shown = spliceContext(headFile, fill(contextRegions(headFile.hunks, first.hidden)));
    expect(place([thread], "head", shown, NONE).byId.get("T")).toMatchObject({ line: 20 });
  });
});

describe("the inbox excerpt agrees with the expanded row", () => {
  it("the full-context excerpt's anchored row is the same text and numbers as the spliced row", () => {
    const thread = makeThread({ id: "T", line: 20, side: "RIGHT" });
    // The inbox's file: the head diff at full context — every line a row.
    const fullContext = file([
      hunk(
        BLOB.flatMap((text, i) => {
          const n = i + 1;
          if (n === 6) return [add(6, "L6")];
          return [ctx(n < 6 ? n : n - 1, n, text)];
        }),
      ),
    ]);
    const inbox = place([thread], "head", fullContext, NONE).byId.get("T")!;
    const excerpt = excerptAround(fullContext, inbox.side, inbox.line, inbox.startLine)!;
    const excerptRow = excerpt.lines[excerpt.anchorEnd]!;

    const first = place([thread], "head", headFile, NONE);
    const shown = spliceContext(headFile, fill(contextRegions(headFile.hunks, first.hidden)));
    const paneRow = shown.hunks[1]!.lines.find((l) => l.newNumber === 20)!;
    expect(paneRow).toEqual(excerptRow);
    expect(paneRow.text).toBe("L20");
  });
});
