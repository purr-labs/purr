import { describe, expect, it } from "vitest";

import { removedLineKey, spotKey } from "./removals.ts";
import { nextTarget, type FileData, type NavFile, type Position } from "./reviewNav.ts";

const f = (path: string, over: Partial<NavFile> = {}): NavFile => ({
  path,
  reviewed: false,
  lineless: false,
  gated: false,
  outstanding: false,
  queued: false,
  ...over,
});
/** `rows` holds every row; `targets` the unreviewed ones among them. */
const ready = (rows: string[], targets: string[], whitespaceOnly = false): FileData => ({
  state: "ready",
  rows,
  targets,
  whitespaceOnly,
});
const data =
  (map: Record<string, FileData>) =>
  (path: string): FileData =>
    map[path] ?? { state: "unloaded" };
const row = (path: string, key: string, inclusive = false): Position => ({
  kind: "row",
  path,
  key,
  inclusive,
});
const none: Position = { kind: "none" };

const ROWS = ["RIGHT:1", "RIGHT:2", "RIGHT:3", "RIGHT:4", "RIGHT:5"];

describe("nextTarget within a file", () => {
  const a = data({ a: ready(ROWS, ["RIGHT:2", "RIGHT:4"]) });

  it("goes to the first target strictly after the start", () => {
    expect(nextTarget([f("a")], a, row("a", "RIGHT:2"), 1)).toEqual({
      kind: "line",
      path: "a",
      key: "RIGHT:4",
      wrapped: false,
    });
  });

  it("an inclusive start can itself be the target", () => {
    expect(nextTarget([f("a")], a, row("a", "RIGHT:2", true), 1)).toMatchObject({
      key: "RIGHT:2",
    });
  });

  it("starts from a context row between two targets", () => {
    expect(nextTarget([f("a")], a, row("a", "RIGHT:3"), 1)).toMatchObject({ key: "RIGHT:4" });
    expect(nextTarget([f("a")], a, row("a", "RIGHT:3"), -1)).toMatchObject({ key: "RIGHT:2" });
  });

  it("starts from a covered row", () => {
    expect(nextTarget([f("a")], a, row("a", "RIGHT:1"), 1)).toMatchObject({ key: "RIGHT:2" });
  });

  it("treats a vanished row as before the file's first row", () => {
    expect(nextTarget([f("a")], a, row("a", "RIGHT:99"), 1)).toMatchObject({ key: "RIGHT:2" });
  });

  it("follows split order: LEFT and RIGHT interleaved", () => {
    const split = data({
      a: ready(["LEFT:1", "RIGHT:1", "LEFT:2", "RIGHT:2"], ["LEFT:1", "RIGHT:1", "LEFT:2"]),
    });
    expect(nextTarget([f("a")], split, row("a", "LEFT:1"), 1)).toMatchObject({ key: "RIGHT:1" });
    expect(nextTarget([f("a")], split, row("a", "RIGHT:1"), 1)).toMatchObject({ key: "LEFT:2" });
  });
});

describe("nextTarget from code a push took away", () => {
  const spot = spotKey("f", "RIGHT:3", null);
  const line = removedLineKey("item", "RIGHT:3", 40);
  const rows = ["RIGHT:1", "RIGHT:2", spot, "RIGHT:3", "RIGHT:4", "RIGHT:5"];
  const withSpot: FileData = {
    state: "ready",
    rows,
    targets: ["RIGHT:2", spot, "RIGHT:4"],
    whitespaceOnly: false,
    spotOf: (key) => (key === line ? spot : undefined),
  };
  const next = (of: FileData, key: string, by: 1 | -1, inclusive = false): unknown =>
    nextTarget([f("a")], data({ a: of }), row("a", key, inclusive), by);

  it("goes on from its folded line, either way", () => {
    expect(next(withSpot, "RIGHT:2", 1)).toMatchObject({ key: spot });
    expect(next(withSpot, spot, 1)).toMatchObject({ key: "RIGHT:4" });
    expect(next(withSpot, spot, -1)).toMatchObject({ key: "RIGHT:2" });
  });

  it("goes on from one of its lines, and back to its folded line", () => {
    for (const inclusive of [true, false]) {
      expect(next(withSpot, line, 1, inclusive)).toMatchObject({ key: "RIGHT:4" });
      expect(next(withSpot, line, -1, inclusive)).toMatchObject({ key: spot });
    }
    expect(next({ ...withSpot, targets: [spot] }, line, 1)).toEqual({
      kind: "none",
      reason: "only",
    });
  });

  it("goes on to the next one in the same gap once it is reviewed", () => {
    const first = spotKey("f", "RIGHT:20", null);
    const second = spotKey("f", "RIGHT:30", null);
    const left = (targets: string[]): FileData => ready(["RIGHT:10", second, "RIGHT:40"], targets);
    const all = left(["RIGHT:10", second, "RIGHT:40"]);
    expect(next(all, first, 1)).toMatchObject({ key: second, wrapped: false });
    expect(next(all, first, -1)).toMatchObject({ key: "RIGHT:10", wrapped: false });
  });

  it("goes on from where it was once it is reviewed", () => {
    const code = ROWS;
    for (const key of [spot, line]) {
      const after = (targets: string[]): FileData => ready(code, targets);
      expect(next(after(["RIGHT:2", "RIGHT:3"]), key, 1)).toMatchObject({ key: "RIGHT:3" });
      expect(next(after(["RIGHT:2", "RIGHT:3"]), key, -1)).toMatchObject({ key: "RIGHT:2" });
      // Its row is in no hunk: the first row after it, or the file's end.
      const cut = (left: string[]): FileData => ready(left, left);
      expect(next(cut(["RIGHT:1", "RIGHT:5"]), key, 1)).toMatchObject({ key: "RIGHT:5" });
      expect(next(cut(["RIGHT:1"]), key, 1)).toMatchObject({ key: "RIGHT:1", wrapped: true });
    }
  });
});

describe("nextTarget and removed lines the view hides", () => {
  const files = [
    f("a", { reviewed: true }),
    f("b", { removedOnly: true }),
    f("c", { removedOnly: true }),
  ];

  it("says how many files have nothing else left, once every other stop is done", () => {
    const all = data({ d: ready(ROWS, ["RIGHT:2"]) });
    expect(nextTarget([...files, f("d")], all, none, 1)).toMatchObject({ path: "d" });
    for (const from of [none, { kind: "file", path: "c" } as const]) {
      expect(nextTarget(files, all, from, 1)).toEqual({
        kind: "none",
        reason: "removed-only",
        files: 2,
        path: "b",
      });
    }
  });
});

describe("nextTarget across files", () => {
  it("continues into the next file and skips server-reviewed files", () => {
    const files = [f("a"), f("b", { reviewed: true }), f("c")];
    const d = data({ a: ready(["RIGHT:1"], ["RIGHT:1"]), c: ready(["RIGHT:3"], ["RIGHT:3"]) });
    expect(nextTarget(files, d, row("a", "RIGHT:1"), 1)).toEqual({
      kind: "line",
      path: "c",
      key: "RIGHT:3",
      wrapped: false,
    });
  });

  it("asks for the first unloaded file before looking further", () => {
    const files = [f("a", { reviewed: true }), f("b"), f("c")];
    const d = data({ a: ready(["RIGHT:1"], []), c: ready(["RIGHT:3"], ["RIGHT:3"]) });
    expect(nextTarget(files, d, row("a", "RIGHT:1"), 1)).toEqual({ kind: "need", path: "b" });
  });

  it("makes line-less and gated files file targets, without their data", () => {
    expect(nextTarget([f("a", { lineless: true })], data({}), none, 1)).toEqual({
      kind: "file",
      path: "a",
      wrapped: false,
    });
    expect(nextTarget([f("a", { gated: true })], data({}), none, 1)).toEqual({
      kind: "file",
      path: "a",
      wrapped: false,
    });
  });

  it("advances past file targets one at a time", () => {
    const files = [f("a", { gated: true }), f("b", { gated: true }), f("c", { gated: true })];
    expect(nextTarget(files, data({}), { kind: "file", path: "a" }, 1)).toMatchObject({
      kind: "file",
      path: "b",
    });
    expect(nextTarget(files, data({}), { kind: "file", path: "b" }, 1)).toMatchObject({
      kind: "file",
      path: "c",
    });
  });

  it("outstanding: the lines first, then the file; in reverse the file first", () => {
    const files = [f("a", { outstanding: true })];
    const d = data({ a: ready(["RIGHT:4"], ["RIGHT:4"]) });
    expect(nextTarget(files, d, none, 1)).toMatchObject({ kind: "line", key: "RIGHT:4" });
    expect(nextTarget(files, d, row("a", "RIGHT:4"), 1)).toEqual({
      kind: "file",
      path: "a",
      wrapped: false,
    });
    expect(nextTarget(files, d, none, -1)).toEqual({ kind: "file", path: "a", wrapped: false });
    expect(nextTarget(files, d, { kind: "file", path: "a" }, -1)).toMatchObject({
      kind: "line",
      key: "RIGHT:4",
    });
  });

  it("passes over a whitespace-only file, but lands on any other empty unreviewed file", () => {
    const files = [f("a"), f("b")];
    const d = data({ a: ready([], [], true), b: ready(["RIGHT:1"], [], false) });
    expect(nextTarget(files, d, none, 1)).toEqual({ kind: "file", path: "b", wrapped: false });
  });

  it("a nothingToReview file is never a stop", () => {
    const files = [f("a", { nothingToReview: true }), f("b")];
    const d = data({ b: ready(["RIGHT:1"], ["RIGHT:1"]) });
    expect(nextTarget(files, d, none, 1)).toEqual({
      kind: "line",
      path: "b",
      key: "RIGHT:1",
      wrapped: false,
    });
    expect(nextTarget([f("a", { nothingToReview: true })], d, none, 1)).toEqual({
      kind: "none",
      reason: "reviewed",
    });
  });

  it("reaches an empty unreviewed file's own stop from a row inside it", () => {
    const files = [f("a"), f("b")];
    const d = data({
      a: ready(["RIGHT:1", "RIGHT:2"], []),
      b: ready(["RIGHT:3"], ["RIGHT:3"]),
    });
    expect(nextTarget(files, d, row("a", "RIGHT:2"), 1)).toEqual({
      kind: "file",
      path: "a",
      wrapped: false,
    });
    expect(nextTarget(files, d, { kind: "file", path: "a" }, 1)).toMatchObject({
      kind: "line",
      path: "b",
    });
    // Backward from inside it: the file stop sorts after every row, so a walk
    // back from a row has passed it already; from the next file it is reached.
    expect(nextTarget(files, d, row("b", "RIGHT:3"), -1)).toEqual({
      kind: "file",
      path: "a",
      wrapped: false,
    });
  });

  it("lets queued writes decide, even in a server-reviewed file", () => {
    expect(
      nextTarget(
        [f("a", { reviewed: true, queued: true })],
        data({ a: ready(["RIGHT:2"], ["RIGHT:2"]) }),
        none,
        1,
      ),
    ).toMatchObject({ kind: "line", key: "RIGHT:2" });
    expect(
      nextTarget([f("a", { queued: true })], data({ a: ready(["RIGHT:2"], []) }), none, 1),
    ).toEqual({ kind: "none", reason: "not-shown" });
  });
});

describe("nextTarget wrapping and ends", () => {
  it("wraps once, past the end, to the first target", () => {
    const files = [f("a"), f("b", { reviewed: true })];
    const d = data({ a: ready(["RIGHT:1", "RIGHT:9"], ["RIGHT:1"]) });
    expect(nextTarget(files, d, row("a", "RIGHT:9"), 1)).toEqual({
      kind: "line",
      path: "a",
      key: "RIGHT:1",
      wrapped: true,
    });
  });

  it("p walks the exact reverse of n", () => {
    const files = [f("a"), f("b")];
    const d = data({
      a: ready(["RIGHT:1", "RIGHT:2"], ["RIGHT:1", "RIGHT:2"]),
      b: ready(["RIGHT:7"], ["RIGHT:7"]),
    });
    expect(nextTarget(files, d, row("b", "RIGHT:7"), -1)).toMatchObject({
      path: "a",
      key: "RIGHT:2",
    });
    expect(nextTarget(files, d, none, -1)).toMatchObject({ path: "b", key: "RIGHT:7" });
    expect(nextTarget(files, d, row("a", "RIGHT:1"), -1)).toMatchObject({
      path: "b",
      key: "RIGHT:7",
      wrapped: true,
    });
  });

  it("says when the start is the only target", () => {
    expect(
      nextTarget([f("a")], data({ a: ready(["RIGHT:3"], ["RIGHT:3"]) }), row("a", "RIGHT:3"), 1),
    ).toEqual({ kind: "none", reason: "only" });
  });

  it("tells everything-reviewed apart from nothing-shown", () => {
    expect(nextTarget([f("a", { reviewed: true })], data({}), none, 1)).toEqual({
      kind: "none",
      reason: "reviewed",
    });
    expect(nextTarget([f("a")], data({ a: ready([], [], true) }), none, 1)).toEqual({
      kind: "none",
      reason: "not-shown",
    });
    expect(nextTarget([], data({}), none, 1)).toEqual({ kind: "none", reason: "reviewed" });
  });
});
