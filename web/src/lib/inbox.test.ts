import { describe, expect, it } from "vitest";
import type { DiffFile, DiffLine } from "@purr/api-types";

import { makeComment, makeThread } from "../test/fixtures.tsx";
import {
  excerptAround,
  inboxItems,
  inboxProgress,
  matchesFilter,
  nextUnresolvedAfter,
  stepCursor,
} from "./inbox.ts";

describe("matchesFilter", () => {
  const open = makeThread({ id: "open" });
  const resolved = makeThread({ id: "resolved", isResolved: true });
  const outdated = makeThread({ id: "outdated", isOutdated: true });
  const pending = makeThread({ id: "pending", comments: [makeComment({ pending: true })] });

  it("all matches everything", () => {
    for (const thread of [open, resolved, outdated, pending]) {
      expect(matchesFilter(thread, "all")).toBe(true);
    }
  });

  it("unresolved/resolved split on isResolved", () => {
    expect(matchesFilter(open, "unresolved")).toBe(true);
    expect(matchesFilter(resolved, "unresolved")).toBe(false);
    expect(matchesFilter(resolved, "resolved")).toBe(true);
    expect(matchesFilter(open, "resolved")).toBe(false);
  });

  it("pending matches threads holding a pending comment", () => {
    expect(matchesFilter(pending, "pending")).toBe(true);
    expect(matchesFilter(open, "pending")).toBe(false);
  });

  it("outdated matches isOutdated", () => {
    expect(matchesFilter(outdated, "outdated")).toBe(true);
    expect(matchesFilter(open, "outdated")).toBe(false);
  });
});

describe("inboxItems", () => {
  it("orders by path then anchor line, anchor-less last within their file", () => {
    const threads = [
      makeThread({ id: "b9", path: "b.ts", line: 9 }),
      makeThread({ id: "a-none", path: "a.ts", line: null, originalLine: null }),
      makeThread({ id: "a2", path: "a.ts", line: 2 }),
      makeThread({ id: "b1", path: "b.ts", line: 1 }),
      // Outdated: line null falls back to originalLine for ordering.
      makeThread({ id: "a5", path: "a.ts", line: null, originalLine: 5, isOutdated: true }),
    ];
    expect(inboxItems(threads, "all").map((thread) => thread.id)).toEqual([
      "a2",
      "a5",
      "a-none",
      "b1",
      "b9",
    ]);
  });

  it("narrows by filter before ordering", () => {
    const threads = [
      makeThread({ id: "r", isResolved: true }),
      makeThread({ id: "u1", line: 8 }),
      makeThread({ id: "u2", line: 2 }),
    ];
    expect(inboxItems(threads, "unresolved").map((thread) => thread.id)).toEqual(["u2", "u1"]);
  });

  it("breaks same-line ties on thread id — a total order, independent of payload order", () => {
    const threads = [makeThread({ id: "zeta" }), makeThread({ id: "alpha" })];
    expect(inboxItems(threads, "all").map((thread) => thread.id)).toEqual(["alpha", "zeta"]);
  });

  it("orders two anchor-less threads in one file deterministically (no NaN)", () => {
    const threads = [
      makeThread({ id: "b-none", path: "a.ts", line: null, originalLine: null }),
      makeThread({ id: "a-none", path: "a.ts", line: null, originalLine: null }),
      makeThread({ id: "anchored", path: "a.ts", line: 5 }),
    ];
    expect(inboxItems(threads, "all").map((thread) => thread.id)).toEqual([
      "anchored",
      "a-none",
      "b-none",
    ]);
  });
});

describe("inboxProgress", () => {
  it("counts over all threads regardless of filter", () => {
    const threads = [
      makeThread({ id: "a" }),
      makeThread({ id: "b", isResolved: true }),
      makeThread({ id: "c", isResolved: true }),
    ];
    expect(inboxProgress(threads)).toEqual({ total: 3, resolved: 2, unresolved: 1 });
    expect(inboxProgress([])).toEqual({ total: 0, resolved: 0, unresolved: 0 });
  });
});

describe("stepCursor", () => {
  const items = [
    makeThread({ id: "one", line: 1 }),
    makeThread({ id: "two", line: 2 }),
    makeThread({ id: "three", line: 3 }),
  ];

  it("steps forward and backward", () => {
    expect(stepCursor(items, "one", 1)).toBe("two");
    expect(stepCursor(items, "two", -1)).toBe("one");
  });

  it("wraps at both ends", () => {
    expect(stepCursor(items, "three", 1)).toBe("one");
    expect(stepCursor(items, "one", -1)).toBe("three");
  });

  it("restarts at top/bottom when the cursor is null or gone from the queue", () => {
    expect(stepCursor(items, null, 1)).toBe("one");
    expect(stepCursor(items, null, -1)).toBe("three");
    expect(stepCursor(items, "vanished", 1)).toBe("one");
    expect(stepCursor(items, "vanished", -1)).toBe("three");
  });

  it("returns null for an empty queue", () => {
    expect(stepCursor([], "one", 1)).toBeNull();
  });
});

describe("nextUnresolvedAfter", () => {
  it("advances to the next unresolved thread in queue order", () => {
    const resolved = makeThread({ id: "b", path: "b.ts", line: 5, isResolved: true });
    const items = [
      makeThread({ id: "a", path: "a.ts", line: 1 }),
      resolved,
      makeThread({ id: "c", path: "c.ts", line: 2 }),
    ];
    expect(nextUnresolvedAfter(items, resolved)).toBe("c");
  });

  it("wraps to the first unresolved when the resolved thread was last", () => {
    const resolved = makeThread({ id: "z", path: "z.ts", line: 9, isResolved: true });
    const items = [makeThread({ id: "a", path: "a.ts", line: 1 }), resolved];
    expect(nextUnresolvedAfter(items, resolved)).toBe("a");
  });

  it("recovers the position by ordering when the resolved thread already left the queue", () => {
    // The default filter is "unresolved": at advance time the freshly
    // resolved thread is no longer among the items.
    const resolved = makeThread({ id: "m", path: "m.ts", line: 3, isResolved: true });
    const items = [
      makeThread({ id: "a", path: "a.ts", line: 1 }),
      makeThread({ id: "s", path: "s.ts", line: 2 }),
    ];
    expect(nextUnresolvedAfter(items, resolved)).toBe("s");
  });

  it("advances to a same-path+line sibling instead of wrapping past it", () => {
    // Two threads on one anchor: resolving the id-lower one must land on its
    // sibling (id tiebreak makes it "after"), not wrap to the file's top.
    const resolved = makeThread({ id: "T_1", path: "m.ts", line: 5, isResolved: true });
    const items = [
      makeThread({ id: "T_0", path: "a.ts", line: 1 }),
      makeThread({ id: "T_2", path: "m.ts", line: 5 }),
    ];
    expect(nextUnresolvedAfter(items, resolved)).toBe("T_2");
  });

  it("skips resolved threads and never returns the resolved thread itself", () => {
    const resolved = makeThread({ id: "a", path: "a.ts", line: 1, isResolved: true });
    const items = [resolved, makeThread({ id: "b", path: "b.ts", line: 1, isResolved: true })];
    expect(nextUnresolvedAfter(items, resolved)).toBeNull();
  });

  it("returns null when nothing is left to resolve", () => {
    const resolved = makeThread({ id: "only", isResolved: true });
    expect(nextUnresolvedAfter([], resolved)).toBeNull();
  });
});

const contextRow = (oldNumber: number, newNumber: number, text: string): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});

const addRow = (newNumber: number, text: string): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber,
  text,
});

const delRow = (oldNumber: number, text: string): DiffLine => ({
  type: "del",
  oldNumber,
  newNumber: null,
  text,
});

const makeDiffFile = (hunks: DiffFile["hunks"]): DiffFile => ({
  oldPath: "src/widget.ts",
  oldBlob: null,
  newBlob: null,
  path: "src/widget.ts",
  status: "modified",
  binary: false,
  hunks,
  displayPath: "src/widget.ts",
  additions: 1,
  deletions: 1,
});

describe("excerptAround", () => {
  const lines: DiffLine[] = [
    contextRow(1, 1, "line 1"),
    contextRow(2, 2, "line 2"),
    contextRow(3, 3, "line 3"),
    delRow(4, "old line 4"),
    addRow(4, "new line 4"),
    addRow(5, "new line 5"),
    contextRow(5, 6, "line 6"),
    contextRow(6, 7, "line 7"),
    contextRow(7, 8, "line 8"),
    contextRow(8, 9, "line 9"),
  ];
  const file = makeDiffFile([{ header: "@@ -1,8 +1,9 @@", oldStart: 1, newStart: 1, lines }]);

  it("centers a ~7-line window on the anchor and marks it", () => {
    const excerpt = excerptAround(file, "RIGHT", 5, null);
    expect(excerpt).not.toBeNull();
    expect(excerpt!.lines.map((row) => row.text)).toEqual([
      "line 3",
      "old line 4",
      "new line 4",
      "new line 5",
      "line 6",
      "line 7",
      "line 8",
    ]);
    expect(excerpt!.anchorStart).toBe(3);
    expect(excerpt!.anchorEnd).toBe(3);
  });

  it("anchors on the LEFT side by old line numbers", () => {
    const excerpt = excerptAround(file, "LEFT", 4, null);
    expect(excerpt).not.toBeNull();
    expect(excerpt!.lines[excerpt!.anchorEnd]!.text).toBe("old line 4");
  });

  it("clamps the window at hunk edges", () => {
    const excerpt = excerptAround(file, "RIGHT", 1, null);
    expect(excerpt).not.toBeNull();
    expect(excerpt!.lines.map((row) => row.text)).toEqual([
      "line 1",
      "line 2",
      "line 3",
      "old line 4",
    ]);
    expect(excerpt!.anchorEnd).toBe(0);
  });

  it("marks a multi-line range down to the END anchor", () => {
    const excerpt = excerptAround(file, "RIGHT", 6, 4);
    expect(excerpt).not.toBeNull();
    const marked = excerpt!.lines.slice(excerpt!.anchorStart, excerpt!.anchorEnd + 1);
    expect(marked.map((row) => row.text)).toEqual(["new line 4", "new line 5", "line 6"]);
  });

  it("returns null when the anchor line does not exist on that side", () => {
    expect(excerptAround(file, "RIGHT", 999, null)).toBeNull();
    // Old line 9 never existed (file has 8 old lines in this hunk).
    expect(excerptAround(file, "LEFT", 9, null)).toBeNull();
  });

  it("finds the anchor across multiple hunks", () => {
    const twoHunks = makeDiffFile([
      { header: "@@ -1,2 +1,2 @@", oldStart: 1, newStart: 1, lines: [contextRow(1, 1, "top")] },
      {
        header: "@@ -40,3 +40,3 @@",
        oldStart: 40,
        newStart: 40,
        lines: [contextRow(40, 40, "mid"), addRow(41, "target"), contextRow(41, 42, "after")],
      },
    ]);
    const excerpt = excerptAround(twoHunks, "RIGHT", 41, null);
    expect(excerpt).not.toBeNull();
    expect(excerpt!.lines[excerpt!.anchorEnd]!.text).toBe("target");
    expect(excerpt!.lines.map((row) => row.text)).toEqual(["mid", "target", "after"]);
  });
});
