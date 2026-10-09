import { describe, expect, it } from "vitest";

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
