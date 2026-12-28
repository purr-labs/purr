import { describe, expect, it, vi } from "vitest";
import { makeFile, makeMarks, makeRangeView, makeSession, testRef } from "../test/fixtures.tsx";
import { scopeRevs, type SessionWithRanges } from "./scope.ts";
import type {
  ChangedSinceReviewEntry,
  ItemWrite,
  MarkChange,
  MarksPayload,
  PrRefPayload,
  RemovalItem,
  RemovalPlacement,
} from "@purr/api-types";
import { EMPTY_TREE_SHA } from "@purr/scope";
import {
  addPending,
  applyPendingReview,
  composeMarks,
  NO_PENDING,
  pendingFor,
  type PendingReview,
} from "./pendingReview.ts";

const session = (): SessionWithRanges =>
  makeSession({
    headFiles: [
      makeFile("a.ts", { reviewed: false, coverage: { covered: 0, total: 4 } }),
      makeFile("b.ts", { reviewed: true, coverage: { covered: 2, total: 2 } }),
      makeFile("c.ts", { reviewed: false, coverage: { covered: 4, total: 4, outstanding: 1 } }),
    ],
  });
const at = (s: SessionWithRanges, scope = "head") => scopeRevs(s, scope);
const check = (
  s: SessionWithRanges,
  verdicts: [string, boolean][],
  scope = "head",
): PendingReview => ({
  scope,
  revs: at(s, scope),
  headRevs: at(s),
  change: { kind: "check", verdicts: new Map(verdicts) },
});
const file = (s: SessionWithRanges, path: string) => s.headFiles.find((f) => f.path === path)!;

describe("applyPendingReview", () => {
  it("returns the session itself when nothing is pending", () => {
    const s = session();
    expect(applyPendingReview(s, [])).toBe(s);
  });
  it("a check covers the file", () => {
    const s = session();
    const out = applyPendingReview(s, [
      check(s, [
        ["a.ts", true],
        ["c.ts", true],
      ]),
    ]);
    expect(file(out, "a.ts")).toMatchObject({ reviewed: true, coverage: { covered: 4, total: 4 } });
    expect(file(out, "c.ts").reviewed).toBe(true);
    expect(file(out, "b.ts")).toBe(file(s, "b.ts"));
    expect(file(s, "a.ts").reviewed).toBe(false); // input untouched
  });
  it("a check in All changes reads reviewed and drops what stood out; elsewhere a standing entry keeps it unchecked", () => {
    const s = session();
    const out = applyPendingReview(s, [check(s, [["c.ts", true]])]);
    expect(file(out, "c.ts").reviewed).toBe(true);
    expect(file(out, "c.ts").coverage).toEqual({ covered: 4, total: 4 });
  });

  it("an uncheck clears coverage and predicts nothing about the entry", () => {
    const s = session();
    const out = applyPendingReview(s, [check(s, [["c.ts", false]])]);
    expect(file(out, "c.ts")).toMatchObject({
      reviewed: false,
      coverage: { covered: 0, total: 4, outstanding: 1 },
    });
  });
  it("later entries apply over earlier ones, in click order", () => {
    const s = session();
    const out = applyPendingReview(s, [check(s, [["b.ts", false]]), check(s, [["b.ts", true]])]);
    expect(file(out, "b.ts").reviewed).toBe(true);
  });
  it("an entry whose view moved shows nothing", () => {
    const s = session();
    const entry = check(s, [["a.ts", true]]);
    const pushed = { ...s, head: "newer-head" };
    expect(applyPendingReview(pushed, [entry])).toBe(pushed);
  });
  it("a line write unchecks head files only while All changes is the one it saw", () => {
    const s = session();
    const entry: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: {
        kind: "lines",
        changes: [{ path: "b.ts", side: "RIGHT", start: 1, end: 1, on: false }],
        marks: { base: "base-sha", head: "head-sha", mode: "shown" },
      },
    };
    expect(file(applyPendingReview(s, [entry]), "b.ts").reviewed).toBe(false);
    const pushed = { ...s, head: "newer-head" };
    expect(applyPendingReview(pushed, [entry])).toBe(pushed);
  });
});

describe("applyPendingReview in other views", () => {
  it("a commit check changes that commit's files and recounts it, leaving head files alone", () => {
    const s = session();
    const commit = s.commits[0]!;
    const out = applyPendingReview(s, [check(s, [["src/widget.ts", true]], commit.oid)]);
    const after = out.commits[0]!;
    expect(after.files.find((f) => f.path === "src/widget.ts")?.reviewed).toBe(true);
    expect(after.reviewedCount).toBe(after.files.filter((f) => f.reviewed).length);
    expect(out.headFiles).toBe(s.headFiles);
  });

  it("a range check changes the view's files", () => {
    const base = session();
    const scope = "aaaa11..cccc33";
    const s: SessionWithRanges = {
      ...base,
      ranges: {
        [scope]: makeRangeView({
          left: "aaaa11",
          to: "cccc33",
          files: [makeFile("a.ts", { reviewed: false, coverage: { covered: 0, total: 4 } })],
        }),
      },
    };
    const out = applyPendingReview(s, [check(s, [["a.ts", true]], scope)]);
    expect(out.ranges?.[scope]?.files[0]?.reviewed).toBe(true);
    expect(out.headFiles).toBe(s.headFiles);
  });
});

const marksAt = (
  coverage: MarksPayload["coverage"],
  base = "base-sha",
  head = "head-sha",
): MarksPayload => makeMarks(coverage, { base, head });
const on = (path: string, start: number, end = start): MarkChange => ({
  path,
  side: "RIGHT",
  start,
  end,
  on: true,
});
const off = (path: string, start: number, end = start): MarkChange => ({
  ...on(path, start, end),
  on: false,
});

const lines = (
  changes: MarkChange[],
  marks: { base: string; head: string; mode: "shown" | "hidden" } = {
    base: "base-sha",
    head: "head-sha",
    mode: "shown",
  },
  scope = "head",
): PendingReview => {
  const s = session();
  return {
    scope,
    revs: at(s, scope),
    headRevs: at(s),
    change: { kind: "lines", changes, marks },
  };
};

describe("composeMarks", () => {
  it("returns the stored payload itself when no line write applies", () => {
    const stored = marksAt({ "a.ts": { newLines: [1], oldLines: [] } });
    expect(composeMarks(stored, "head", [])).toBe(stored);
    expect(composeMarks(stored, "c1oid", [lines([on("a.ts", 2)])])).toBe(stored);
    expect(composeMarks(stored, "head", [check(session(), [["a.ts", true]])])).toBe(stored);
  });

  it("an answer of the other whitespace setting says only which lines were written", () => {
    const stored: MarksPayload = {
      ...marksAt({ "a.ts": { newLines: [1], oldLines: [] } }),
      mode: "hidden",
      stamp: { epoch: 1, revision: 1 },
    };
    const answered = (mode: "shown" | "hidden"): PendingReview => ({
      ...lines([on("a.ts", 2)]),
      ack: {
        at: 2,
        epoch: 1,
        mode,
        identities: {},
        marks: { scope: "head", coverage: { "a.ts": { newLines: [1, 2, 3], oldLines: [] } } },
      },
    });
    const linesAfter = (mode: "shown" | "hidden") =>
      composeMarks(stored, "head", [answered(mode)])!.coverage["a.ts"]!.newLines;
    expect(linesAfter("shown")).toEqual([1, 2]);
    expect(linesAfter("hidden")).toEqual([1, 2, 3]);
  });

  it("an older answer of the other whitespace setting says nothing after a newer one", () => {
    const stored: MarksPayload = {
      ...marksAt({ "a.ts": { newLines: [1], oldLines: [] } }),
      mode: "shown",
      stamp: { epoch: 1, revision: 1 },
    };
    const answered = (
      change: MarkChange,
      mode: "shown" | "hidden",
      revision: number,
      newLines: number[],
    ): PendingReview => ({
      ...lines([change]),
      seq: revision,
      ack: {
        at: revision,
        epoch: 1,
        mode,
        identities: {},
        marks: { scope: "head", coverage: { "a.ts": { newLines, oldLines: [] } } },
      },
    });
    const marked = answered(on("a.ts", 2), "hidden", 2, [2]);
    const unmarked = answered(off("a.ts", 2), "shown", 3, [1]);
    const linesOf = (...pending: PendingReview[]) =>
      composeMarks(stored, "head", pending)!.coverage["a.ts"]!.newLines;
    expect(linesOf(marked, unmarked)).toEqual([1]);
    // One made after it still counts, before what is not answered yet.
    const again = answered(on("a.ts", 3), "hidden", 4, [3]);
    expect(linesOf(marked, unmarked, again)).toEqual([1, 3]);
    expect(linesOf(marked, unmarked, again, lines([off("a.ts", 3)]))).toEqual([1]);
  });

  it("a hunk marked with whitespace hidden leaves its lines that did not show as they were", () => {
    const stored: MarksPayload = {
      ...marksAt({ "a.ts": { newLines: [2, 3], oldLines: [] } }),
      mode: "shown",
      stamp: { epoch: 1, revision: 1 },
    };
    const revs = { base: "base-sha", head: "head-sha" };
    // The rows from 4 to 8, of which 6 showed no change: the server says so, the write cannot.
    const marked = lines([on("a.ts", 4, 8)], { ...revs, mode: "hidden" });
    const answered: PendingReview = {
      ...marked,
      ack: {
        at: 2,
        epoch: 1,
        mode: "hidden",
        identities: {},
        marks: { scope: "head", coverage: { "a.ts": { newLines: [2, 4, 5, 7, 8], oldLines: [] } } },
      },
    };
    const linesOf = (...pending: PendingReview[]) =>
      composeMarks(stored, "head", pending)!.coverage["a.ts"]!.newLines;
    expect(linesOf(marked)).toEqual([2, 3]);
    expect(linesOf(answered)).toEqual([2, 3, 4, 5, 7, 8]);
    // Unmarked, all of them are to be reviewed until the server says which are.
    expect(linesOf(answered, lines([off("a.ts", 2, 5)], { ...revs, mode: "hidden" }))).toEqual([
      7, 8,
    ]);
    // Over the view it was made in, it is what it says.
    expect(
      composeMarks({ ...stored, mode: "hidden" }, "head", [marked])!.coverage["a.ts"]!.newLines,
    ).toEqual([2, 3, 4, 5, 6, 7, 8]);
  });

  it("is marks for the rows it is read for, whichever setting they were answered under", () => {
    const stored: MarksPayload = { ...marksAt({}), mode: "hidden" };
    expect(composeMarks(stored, "head", [], "hidden")).toBe(stored);
    const other = composeMarks(stored, "head", NO_PENDING, "shown")!;
    expect(other).toEqual({ ...stored, mode: "shown" });
    expect(composeMarks(stored, "head", NO_PENDING, "shown")).toBe(other);
  });

  it("applies line writes in click order, keeping untouched files' references", () => {
    const b = { newLines: [7], oldLines: [] };
    const stored = marksAt({ "a.ts": { newLines: [1], oldLines: [] }, "b.ts": b });
    const out = composeMarks(stored, "head", [lines([on("a.ts", 2, 3)]), lines([off("a.ts", 1)])])!;
    expect(out.coverage["a.ts"]?.newLines).toEqual([2, 3]);
    expect(out.coverage["b.ts"]).toBe(b);
  });

  it("shows nothing for a write pinned to other revisions", () => {
    const stored = marksAt({ "a.ts": { newLines: [1], oldLines: [] } }, "base-sha", "newer-head");
    expect(composeMarks(stored, "head", [lines([on("a.ts", 2)])])).toBe(stored);
  });

  it("with no stored payload, applies the writes over an empty one at the first write's revisions", () => {
    const out = composeMarks(undefined, "head", [
      lines([on("a.ts", 2)]),
      lines([on("a.ts", 5)], { base: "other", head: "other-head", mode: "shown" as const }),
    ])!;
    expect(out).toMatchObject({ base: "base-sha", head: "head-sha" });
    expect(out.coverage["a.ts"]?.newLines).toEqual([2]);
  });

  it("a root commit's write pinned to <head>^ composes over the empty-tree base the server reports", () => {
    const stored = marksAt({}, EMPTY_TREE_SHA, "root");
    const out = composeMarks(stored, "root", [
      lines([on("a.ts", 1)], { base: "root^", head: "root", mode: "shown" as const }, "root"),
    ])!;
    expect(out.coverage["a.ts"]?.newLines).toEqual([1]);
  });

  it("a line write's unmarked files read unchecked; one that only marks changes no file", () => {
    const s = session();
    expect(applyPendingReview(s, [lines([on("b.ts", 1)])])).toBe(s);
    const out = applyPendingReview(s, [lines([off("b.ts", 1)])]);
    expect(file(out, "b.ts").reviewed).toBe(false);
  });
});

describe("acknowledged layers and composition", () => {
  it("a write's answer then an older whole read — the effect stands", () => {
    const s = makeSession({
      stamp: { epoch: 1, revision: 1 },
      identities: { head: "head-id-1", commits: {} },
      headFiles: [makeFile("a.ts", { reviewed: false })],
    });
    const entry: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
      ack: {
        at: 2,
        epoch: 1,
        identities: { head: "head-id-1" },
        rows: [{ scope: "head", path: "a.ts", reviewed: true, coverage: { covered: 1, total: 1 } }],
      },
      seq: 1,
    };
    const composed = applyPendingReview(s, [entry]);
    expect(composed.headFiles.find((f) => f.path === "a.ts")?.reviewed).toBe(true);
  });

  it("two acknowledged answers out of order compose by revision", () => {
    const s = makeSession({
      stamp: { epoch: 1, revision: 1 },
      identities: { head: "head-id-1", commits: {} },
      headFiles: [makeFile("a.ts", { reviewed: false })],
    });
    // Layer at rev 3: uncheck
    const layerRev3: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: { kind: "check", verdicts: new Map([["a.ts", false]]) },
      ack: {
        at: 3,
        epoch: 1,
        identities: { head: "head-id-1" },
        rows: [
          { scope: "head", path: "a.ts", reviewed: false, coverage: { covered: 0, total: 1 } },
        ],
      },
      seq: 1,
    };
    // Layer at rev 2: check
    const layerRev2: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
      ack: {
        at: 2,
        epoch: 1,
        identities: { head: "head-id-1" },
        rows: [{ scope: "head", path: "a.ts", reviewed: true, coverage: { covered: 1, total: 1 } }],
      },
      seq: 2,
    };
    const composed = applyPendingReview(s, [layerRev3, layerRev2]);
    expect(composed.headFiles.find((f) => f.path === "a.ts")?.reviewed).toBe(false);
  });

  it("a committed check whose read fails then a confirmed uncheck at a later revision shows the uncheck", () => {
    const s = makeSession({
      stamp: { epoch: 1, revision: 1 },
      identities: { head: "head-id-1", commits: {} },
      headFiles: [makeFile("a.ts", { reviewed: false })],
    });
    const checkRev2: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
      ack: {
        at: 2,
        epoch: 1,
        identities: { head: "head-id-1" },
      },
      seq: 1,
    };
    const uncheckRev3: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: { kind: "check", verdicts: new Map([["a.ts", false]]) },
      ack: {
        at: 3,
        epoch: 1,
        identities: { head: "head-id-1" },
        rows: [
          { scope: "head", path: "a.ts", reviewed: false, coverage: { covered: 0, total: 1 } },
        ],
      },
      seq: 2,
    };
    const composed = applyPendingReview(s, [checkRev2, uncheckRev3]);
    expect(composed.headFiles.find((f) => f.path === "a.ts")?.reviewed).toBe(false);
  });

  it("a layer for another identity is not shown and is dropped once a snapshot at or above its revision arrives", async () => {
    vi.useFakeTimers();
    const pr: PrRefPayload = testRef(7);
    const s = makeSession({
      repo: "octo/purr",
      pr: { ...makeSession().pr, number: 7 },
      stamp: { epoch: 1, revision: 1 },
      identities: { head: "head-id-A", commits: {} },
      headFiles: [makeFile("a.ts", { reviewed: false })],
    });
    const layerIdentityB: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
      ack: {
        at: 2,
        epoch: 1,
        identities: { head: "head-id-B" },
        rows: [{ scope: "head", path: "a.ts", reviewed: true, coverage: { covered: 1, total: 1 } }],
      },
      seq: 1,
    };
    addPending(pr, layerIdentityB);

    const composed = applyPendingReview(s, pendingFor(pr));
    expect(composed.headFiles.find((f) => f.path === "a.ts")?.reviewed).toBe(false);

    const s2 = { ...s, stamp: { epoch: 1, revision: 2 } };
    applyPendingReview(s2, pendingFor(pr), pr);

    await vi.runAllTimersAsync();
    expect(pendingFor(pr)).toEqual([]);
    vi.useRealTimers();
  });

  it("a no-op answer (at = current revision) never moves the snapshot", () => {
    const s = makeSession({
      stamp: { epoch: 1, revision: 2 },
      identities: { head: "head-id-1", commits: {} },
      headFiles: [makeFile("a.ts", { reviewed: false })],
    });
    const noOpLayer: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
      ack: {
        at: 2,
        epoch: 1,
        identities: { head: "head-id-1" },
        rows: [{ scope: "head", path: "a.ts", reviewed: true, coverage: { covered: 1, total: 1 } }],
      },
      seq: 1,
    };
    const composed = applyPendingReview(s, [noOpLayer]);
    expect(composed.headFiles.find((f) => f.path === "a.ts")?.reviewed).toBe(false);
    expect(composed.stamp.revision).toBe(2);
  });

  it("an answer read at at > committed survives a whole read between the two", () => {
    const layer: PendingReview = {
      scope: "head",
      revs: at(session()),
      headRevs: at(session()),
      change: { kind: "check", verdicts: new Map([["a.ts", true]]) },
      ack: {
        at: 4,
        epoch: 1,
        identities: { head: "head-id-1" },
        rows: [{ scope: "head", path: "a.ts", reviewed: true, coverage: { covered: 1, total: 1 } }],
      },
      seq: 1,
    };
    const readAt3 = makeSession({
      stamp: { epoch: 1, revision: 3 },
      identities: { head: "head-id-1", commits: {} },
      headFiles: [makeFile("a.ts", { reviewed: false })],
    });
    const composed = applyPendingReview(readAt3, [layer]);
    expect(composed.headFiles.find((f) => f.path === "a.ts")?.reviewed).toBe(true);
  });

  it("composition returns the same object for the same inputs", () => {
    const s = session();
    const p: PendingReview[] = [check(s, [["a.ts", true]])];
    const out1 = applyPendingReview(s, p);
    const out2 = applyPendingReview(s, p);
    expect(out1).toBe(out2);

    const stored = marksAt({ "a.ts": { newLines: [1], oldLines: [] } });
    const lineWrites: PendingReview[] = [lines([on("a.ts", 2)])];
    const marks1 = composeMarks(stored, "head", lineWrites);
    const marks2 = composeMarks(stored, "head", lineWrites);
    expect(marks1).toBe(marks2);
  });

  it("an undo intent composes to nothing", () => {
    const s = session();
    const undoEntry: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: { kind: "undo" },
      seq: 1,
    };
    expect(applyPendingReview(s, [undoEntry])).toBe(s);
  });

  it("a layer's marks coverage replaces snapshot coverage when identity matches and at > snapshot.stamp.revision", () => {
    const stored = makeMarks(
      { "a.ts": { newLines: [1], oldLines: [] } },
      { stamp: { epoch: 1, revision: 2 }, identity: "marks-id-1" },
    );
    const layer: PendingReview = {
      scope: "head",
      revs: at(session()),
      headRevs: at(session()),
      change: {
        kind: "lines",
        changes: [{ path: "a.ts", side: "RIGHT", start: 5, end: 5, on: true }],
        marks: { base: "base-sha", head: "head-sha", mode: "shown" },
      },
      ack: {
        at: 3,
        epoch: 1,
        identities: { head: "marks-id-1" },
        marks: {
          scope: "head",
          coverage: { "a.ts": { newLines: [5], oldLines: [] } },
        },
      },
      seq: 1,
    };
    const out = composeMarks(stored, "head", [layer])!;
    expect(out.coverage["a.ts"]?.newLines).toEqual([5]);
    expect(out.stamp.revision).toBe(3);
  });

  it("a layer's rows replace prediction row by row; rows the answer did not carry use prediction", () => {
    const s = makeSession({
      stamp: { epoch: 1, revision: 1 },
      identities: { head: "head-id-1", commits: {} },
      headFiles: [makeFile("a.ts", { reviewed: false }), makeFile("b.ts", { reviewed: false })],
    });
    const layer: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: {
        kind: "check",
        verdicts: new Map([
          ["a.ts", true],
          ["b.ts", true],
        ]),
      },
      ack: {
        at: 2,
        epoch: 1,
        identities: { head: "head-id-1" },
        rows: [{ scope: "head", path: "a.ts", reviewed: true, coverage: { covered: 2, total: 2 } }],
      },
      seq: 1,
    };
    const composed = applyPendingReview(s, [layer]);
    expect(composed.headFiles.find((f) => f.path === "a.ts")?.reviewed).toBe(true);
    expect(composed.headFiles.find((f) => f.path === "b.ts")?.reviewed).toBe(true);
  });
});

describe("removals ticked while their write is out", () => {
  const item = (id: string, over: Partial<RemovalItem> = {}): RemovalItem => ({
    id,
    version: `${id}-v1`,
    kind: "removed",
    count: 10,
    left: 10,
    done: [],
    firstLine: id,
    placements: [
      {
        key: "RIGHT:1",
        above: { side: "RIGHT", line: 1 },
        headLine: 1,
        owner: null,
        look: [],
        onChanged: false,
        done: [],
        left: 10,
      },
    ],
    ...over,
  });
  const FILE_ID = "base:a.ts";
  const standing = (
    items: RemovalItem[],
    {
      covered = 4,
      entry = {},
    }: { covered?: number; entry?: Partial<ChangedSinceReviewEntry> } = {},
  ): SessionWithRanges => {
    const outstanding = items.reduce((sum, { left }) => sum + left, 0);
    const base = makeSession({
      stamp: { epoch: 1, revision: 1 },
      identities: { head: "head-id", commits: {} },
      headFiles: [
        makeFile("a.ts", { reviewed: false, coverage: { covered, total: 4, outstanding } }),
        makeFile("b.ts", { reviewed: false, coverage: { covered: 1, total: 1, outstanding: 1 } }),
      ],
    });
    return {
      ...base,
      summary: {
        ...base.summary,
        changedSinceReview: [
          {
            path: "a.ts",
            headPath: "a.ts",
            status: "changed",
            lines: outstanding,
            groups: [],
            fileId: FILE_ID,
            items,
            ...entry,
          },
        ],
      },
    };
  };
  let seq = 1;
  const tick = (
    s: SessionWithRanges,
    items: ItemWrite[],
    over: Partial<PendingReview> = {},
  ): PendingReview => ({
    scope: "head",
    revs: at(s),
    headRevs: at(s),
    change: {
      kind: "lines",
      changes: [],
      items,
      marks: { base: "base-sha", head: "head-sha", mode: "shown" },
    },
    seq: seq++,
    ...over,
  });
  const write = (id: string, over: Partial<ItemWrite> = {}): ItemWrite => ({
    fileId: FILE_ID,
    id,
    version: `${id}-v1`,
    done: [],
    ...over,
  });
  const itemsOf = (s: SessionWithRanges): [string, number, [number, number][]][] =>
    s.summary.changedSinceReview.flatMap(({ items }) =>
      items.map(({ id, left, done }): [string, number, [number, number][]] => [id, left, done]),
    );

  it("a whole one leaves, and the entry, the file and its verdict say so together", () => {
    const s = standing([item("x"), item("y")]);
    const one = applyPendingReview(s, [tick(s, [write("x")])]);
    expect(itemsOf(one)).toEqual([["y", 10, []]]);
    expect(one.summary.changedSinceReview[0]!.lines).toBe(10);
    expect(file(one, "a.ts")).toMatchObject({
      reviewed: false,
      coverage: { covered: 4, total: 4, outstanding: 10 },
    });
    expect(file(one, "b.ts")).toBe(file(s, "b.ts"));

    const both = applyPendingReview(s, [tick(s, [write("x")]), tick(s, [write("y")])]);
    expect(both.summary.changedSinceReview).toEqual([]);
    expect(file(both, "a.ts").reviewed).toBe(true);
    expect(file(both, "a.ts").coverage).toEqual({ covered: 4, total: 4 });
    // The input is untouched.
    expect(itemsOf(s)).toHaveLength(2);
  });

  it("the file stays to be reviewed while lines of it are, or its new name is", () => {
    const some = standing([item("x")], { covered: 3 });
    expect(file(applyPendingReview(some, [tick(some, [write("x")])]), "a.ts").reviewed).toBe(false);
    const renamed = standing([item("x")], { entry: { renamedFrom: "old.ts" } });
    const out = applyPendingReview(renamed, [tick(renamed, [write("x")])]);
    expect(file(out, "a.ts").reviewed).toBe(false);
    expect(out.summary.changedSinceReview).toMatchObject([{ lines: 0, items: [] }]);
  });

  it("a part of one leaves the rest on screen", () => {
    const s = standing([item("x", { left: 9, done: [[1, 1]] })]);
    const out = applyPendingReview(s, [tick(s, [write("x", { lines: [[3, 5]] })])]);
    expect(itemsOf(out)).toEqual([
      [
        "x",
        6,
        [
          [1, 1],
          [3, 5],
        ],
      ],
    ]);
    expect(out.summary.changedSinceReview[0]!.items[0]!.placements[0]!.left).toBe(6);
    expect(file(out, "a.ts").coverage?.outstanding).toBe(6);
    // The rest of it, ticked next, ends it.
    const rest = applyPendingReview(s, [
      tick(s, [write("x", { lines: [[3, 5]] })]),
      tick(s, [write("x")]),
    ]);
    expect(itemsOf(rest)).toEqual([]);
  });

  it("lines reviewed when it was ticked, and not any more, stand", () => {
    // Another window took back lines 1 to 3.
    const s = standing([item("x")]);
    const whole = applyPendingReview(s, [tick(s, [write("x", { done: [[1, 3]] })])]);
    expect(itemsOf(whole)).toEqual([["x", 3, [[4, 10]]]]);
    expect(file(whole, "a.ts")).toMatchObject({ reviewed: false, coverage: { outstanding: 3 } });
    const part = tick(s, [write("x", { done: [[1, 3]], lines: [[2, 5]] })]);
    expect(itemsOf(applyPendingReview(s, [part]))).toEqual([["x", 8, [[4, 5]]]]);
  });

  it("code that came back leaves place by place, and counts until its last one", () => {
    const place = (line: number, over: Partial<RemovalPlacement> = {}): RemovalPlacement => ({
      key: `RIGHT:${line}`,
      above: { side: "RIGHT", line },
      headLine: line,
      owner: null,
      look: [[line, line + 1]],
      onChanged: false,
      done: [],
      left: 2,
      ...over,
    });
    const s = standing([
      item("x", { kind: "check", count: 1, left: 1, placements: [place(3), place(9)] }),
    ]);
    const first = tick(s, [write("x", { at: "RIGHT:3" })]);
    const one = applyPendingReview(s, [first]);
    expect(one.summary.changedSinceReview[0]!.items[0]!.placements).toEqual([
      place(3, { done: [[3, 4]], left: 0 }),
      place(9),
    ]);
    expect(file(one, "a.ts").coverage?.outstanding).toBe(1);
    const both = applyPendingReview(s, [first, tick(s, [write("x", { at: "RIGHT:9" })])]);
    expect(both.summary.changedSinceReview).toEqual([]);
    expect(file(both, "a.ts").reviewed).toBe(true);
  });

  it("a line at head looked at for one is looked at for the others that ask for it", () => {
    const place = (from: number, to: number): RemovalPlacement => ({
      key: `RIGHT:${from}`,
      above: { side: "RIGHT", line: from },
      headLine: from,
      owner: null,
      look: [[from, to]],
      onChanged: false,
      done: [],
      left: to - from + 1,
    });
    const s = standing([
      item("a", { kind: "back", count: 1, left: 1, placements: [place(3, 3)] }),
      item("b", { kind: "check", count: 1, left: 1, placements: [place(3, 3)] }),
      item("c", { kind: "back", count: 2, left: 2, placements: [place(3, 4)] }),
      item("d"),
    ]);
    const { items } = applyPendingReview(s, [tick(s, [write("a", { at: "RIGHT:3" })])]).summary
      .changedSinceReview[0]!;
    expect(items.map(({ id }) => id)).toEqual(["c", "d"]);
    expect(items[0]!.placements).toEqual([{ ...place(3, 4), done: [[3, 3]], left: 1 }]);
  });

  it("an answer of the other whitespace setting says only what the write did", () => {
    const s = { ...standing([item("x"), item("y")]), mode: "hidden" as const };
    const answered = (mode: "shown" | "hidden"): PendingReview => ({
      ...tick(s, [write("x")]),
      ack: {
        at: 2,
        epoch: 1,
        mode,
        identities: { head: "head-id" },
        summary: standing([item("y", { firstLine: mode })]).summary,
        rows: [
          {
            scope: "head",
            path: "a.ts",
            reviewed: false,
            coverage: { covered: 40, total: 40, outstanding: 10 },
          },
        ],
      },
    });
    const other = applyPendingReview(s, [answered("shown")]);
    expect(other.summary.changedSinceReview[0]!.items).toEqual([item("y")]);
    expect(file(other, "a.ts").coverage).toMatchObject({ covered: 4, total: 4 });
    const same = applyPendingReview(s, [answered("hidden")]);
    expect(same.summary.changedSinceReview[0]!.items[0]!.firstLine).toBe("hidden");
    expect(file(same, "a.ts").coverage).toMatchObject({ covered: 40, total: 40 });
  });

  it.each([
    ["not answered yet", false],
    ["answered", true],
  ])("a check with whitespace hidden covers no line it did not show: %s", (_, isAnswered) => {
    const checked = (s: SessionWithRanges, mode: "shown" | "hidden"): PendingReview => ({
      ...check(s, [["a.ts", true]]),
      change: { kind: "check", verdicts: new Map([["a.ts", true]]), mode },
      ...(isAnswered
        ? { ack: { at: 2, epoch: 1, mode, identities: { head: "head-id" }, rows: [] } }
        : {}),
    });
    const after = (covered: number, made: "shown" | "hidden", now: "shown" | "hidden") => {
      const s = { ...standing([item("x")], { covered }), mode: now };
      const out = applyPendingReview(s, [checked(s, made)]);
      expect(out.summary.changedSinceReview.map(({ path }) => path)).not.toContain("a.ts");
      return file(out, "a.ts");
    };
    const all = { reviewed: true, coverage: { covered: 4, total: 4 } };
    // What it took with it is gone; whether the lines shown only now are left, the server says.
    expect(after(1, "hidden", "shown")).toMatchObject({
      reviewed: false,
      coverage: { covered: 1, total: 4, outstanding: 0 },
    });
    expect(after(4, "hidden", "shown")).toMatchObject(all);
    expect(after(1, "shown", "hidden")).toMatchObject(all);
    expect(after(1, "hidden", "hidden")).toMatchObject(all);
  });

  it("an undo with rows of the other whitespace setting restores none of them", () => {
    const s = { ...standing([]), mode: "hidden" as const };
    const undo = (mode: "shown" | "hidden"): PendingReview => ({
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: {
        kind: "restore",
        mode,
        rows: [
          { scope: "head", path: "a.ts", reviewed: false, coverage: { covered: 9, total: 9 } },
        ],
      },
    });
    expect(file(applyPendingReview(s, [undo("shown")]), "a.ts").coverage?.covered).toBe(4);
    expect(file(applyPendingReview(s, [undo("hidden")]), "a.ts").coverage?.covered).toBe(9);
  });

  it("a rewritten line that shows as one of its own leaves as a removed one does", () => {
    const s = standing([item("x", { kind: "rewritten" })]);
    expect(itemsOf(applyPendingReview(s, [tick(s, [write("x")])]))).toEqual([]);
  });

  it("one ticked at another head stays: its write will be refused", () => {
    const s = standing([item("x")]);
    const old = { base: "base-sha", head: "head-before" };
    const late = tick(s, [write("x")], { revs: old, headRevs: old });
    expect(itemsOf(applyPendingReview(s, [late]))).toEqual([["x", 10, []]]);
  });

  it("one that is not as it was ticked stays: its write will be refused", () => {
    const s = standing([item("x", { version: "x-v2" })]);
    expect(applyPendingReview(s, [tick(s, [write("x")])])).toBe(s);
  });

  it("a part and another whole one keep the rest on screen, whichever is answered or fails", () => {
    const s = standing([item("x"), item("y")]);
    const part = tick(s, [write("x", { lines: [[3, 5]] })]);
    const whole = tick(s, [write("y")]);
    const rest = [["x", 7, [[3, 5]]]];
    expect(itemsOf(applyPendingReview(s, [part, whole]))).toEqual(rest);
    expect(itemsOf(applyPendingReview(s, [whole, part]))).toEqual(rest);

    // The first answered: the server's summary, with the second still to compose.
    const partDone = item("x", { left: 7, done: [[3, 5]] });
    const answered = (entry: PendingReview, left: RemovalItem[]): PendingReview => ({
      ...entry,
      ack: {
        at: 2,
        epoch: 1,
        identities: { head: "head-id" },
        summary: standing(left).summary,
        rows: [
          {
            scope: "head",
            path: "a.ts",
            reviewed: false,
            coverage: {
              covered: 4,
              total: 4,
              outstanding: left.reduce((sum, of) => sum + of.left, 0),
            },
          },
        ],
      },
    });
    const one = applyPendingReview(s, [answered(part, [partDone, item("y")]), whole]);
    expect(itemsOf(one)).toEqual(rest);
    expect(file(one, "a.ts").coverage?.outstanding).toBe(7);
    const other = applyPendingReview(s, [answered(whole, [item("x")]), part]);
    expect(itemsOf(other)).toEqual(rest);
    expect(file(other, "a.ts").coverage?.outstanding).toBe(7);

    // A read that holds the first already, before its answer: nothing counts twice.
    const read = standing([partDone, item("y")]);
    const refreshed = applyPendingReview(read, [part, whole]);
    expect(itemsOf(refreshed)).toEqual(rest);
    expect(file(refreshed, "a.ts").coverage?.outstanding).toBe(7);

    // Only the first fails: what it held comes back, and no more.
    expect(itemsOf(applyPendingReview(s, [whole]))).toEqual([["x", 10, []]]);
    // Saved, with its answer lost: it stands until a read has it.
    const lost: PendingReview = {
      ...part,
      ack: { at: 2, epoch: 1, identities: { head: "head-id" } },
    };
    expect(itemsOf(applyPendingReview(s, [lost, whole]))).toEqual(rest);
  });

  it("a file check takes its removals off the screen with it", () => {
    const s = standing([item("x"), item("y")]);
    const out = applyPendingReview(s, [check(s, [["a.ts", true]])]);
    expect(out.summary.changedSinceReview).toEqual([]);
    expect(itemsOf(applyPendingReview(s, [check(s, [["a.ts", false]])]))).toHaveLength(2);
  });
});
