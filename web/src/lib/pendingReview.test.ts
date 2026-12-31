import { describe, expect, it, vi } from "vitest";
import { makeFile, makeMarks, makeRangeView, makeSession, testRef } from "../test/fixtures.tsx";
import { scopeRevs, type SessionWithRanges } from "./scope.ts";
import type { MarkChange, MarksPayload, PrRefPayload } from "@purr/api-types";
import { EMPTY_TREE_SHA } from "@purr/scope";
import {
  addPending,
  applyPendingReview,
  composeMarks,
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
  it("a line write that checks files whole shows both, in its own view", () => {
    const s = session();
    const entry: PendingReview = {
      scope: "head",
      revs: at(s),
      headRevs: at(s),
      change: {
        kind: "lines",
        changes: [{ path: "b.ts", side: "RIGHT", start: 1, end: 1, on: false }],
        verdicts: new Map([["a.ts", true]]),
        marks: { base: "base-sha", head: "head-sha", mode: "shown" },
      },
    };
    const out = applyPendingReview(s, [entry]);
    expect(file(out, "a.ts")).toMatchObject({ reviewed: true, coverage: { covered: 4, total: 4 } });
    expect(file(out, "b.ts").reviewed).toBe(false);
    expect(file(out, "c.ts")).toBe(file(s, "c.ts"));
    const pushed = { ...s, head: "newer-head" };
    expect(applyPendingReview(pushed, [entry])).toBe(pushed);
  });
  it("a line write over many files is read once, and each file gets its own part", () => {
    const paths = Array.from({ length: 100 }, (_, index) => `src/${String(index)}.ts`);
    const s = makeSession({
      headFiles: paths.map((path) =>
        makeFile(path, { reviewed: true, coverage: { covered: 4, total: 4 } }),
      ),
    });
    let reads = 0;
    const changes = paths.flatMap((path, index) =>
      [1, 2].map((line) => ({
        get path() {
          reads++;
          return path;
        },
        side: "RIGHT" as const,
        start: line,
        end: line,
        // The even files lose both lines, the odd ones none.
        on: index % 2 === 1,
      })),
    );
    const out = applyPendingReview(s, [
      {
        scope: "head",
        revs: at(s),
        headRevs: at(s),
        change: {
          kind: "lines",
          changes,
          marks: { base: "base-sha", head: "head-sha", mode: "shown" },
        },
      },
    ]);
    expect(file(out, "src/8.ts")).toMatchObject({ reviewed: false, coverage: { covered: 2 } });
    expect(file(out, "src/9.ts")).toBe(file(s, "src/9.ts"));
    expect(reads).toBe(changes.length);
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
  marks = { base: "base-sha", head: "head-sha", mode: "shown" as const },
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
