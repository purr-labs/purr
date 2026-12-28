import type {
  ChangedSinceReviewEntry,
  FileView,
  MarkChange,
  MovedSinceReview,
  RemovalItem,
} from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { makeFile, makeMarks, makeSession } from "../test/fixtures.tsx";
import {
  moveOfLeft,
  movesFinishedBy,
  newPlaceLine,
  shownMoves,
  withoutMoved,
  type MovesView,
} from "./movedReview.ts";

const NEW = "src/new.ts";
const revs = { base: "base-sha", head: "head-sha" };

const item = (id: string, over: Partial<RemovalItem> = {}): RemovalItem => ({
  id,
  version: `${id}-v`,
  kind: "removed",
  count: 2,
  left: 2,
  done: [],
  firstLine: id,
  placements: [],
  ...over,
});
const entry = (path: string, ...items: RemovalItem[]): ChangedSinceReviewEntry => ({
  path,
  headPath: path,
  status: "changed",
  lines: 2,
  groups: [],
  fileId: `id:${path}`,
  items,
});
const named = (path: string, id: string, done: [number, number][] = []) => ({
  fileId: `id:${path}`,
  id,
  version: `${id}-v`,
  done,
});
const move = (over: Partial<MovedSinceReview> = {}): MovedSinceReview => ({
  id: "m",
  reviewedAt: "r",
  comparison: { base: "r", head: "head-sha" },
  source: { path: "src/old.ts", startLine: 1, endLine: 2 },
  reviewed: [[1, 2]],
  target: { path: NEW, startLine: 5, endLine: 7 },
  changed: [[5, 7]],
  changedHidden: [[6, 6]],
  allChanges: revs,
  anchorLine: 5,
  items: [named("src/old.ts", "gone")],
  ...over,
});

const view = (
  newLines: number[] | null = [],
  {
    file = {},
    entries = [entry("src/old.ts", item("gone"), item("other"))],
    marks = {},
    ...over
  }: Partial<Omit<MovesView, "marks">> & {
    file?: Partial<FileView>;
    entries?: ChangedSinceReviewEntry[];
    marks?: Partial<MovesView["marks"]>;
  } = {},
): MovesView => {
  const base = makeSession({ headFiles: [makeFile("src/old.ts"), makeFile(NEW, file)] });
  return {
    session: { ...base, summary: { ...base.summary, changedSinceReview: entries } },
    marks: makeMarks(newLines ? { [NEW]: { newLines, oldLines: [] } } : {}, { ...revs, ...marks }),
    moves: [move()],
    loaded: new Set(),
    isSource: () => true,
    ...over,
  };
};
const isShown = (of: MovesView): boolean => shownMoves(of).length > 0;

describe("the marker of moved code", () => {
  it("shows while a line of the new place is left to review", () => {
    expect(isShown(view())).toBe(true);
    expect(isShown(view([5, 6]))).toBe(true);
    expect(isShown(view([5, 6, 7]))).toBe(false);
    expect(isShown(view(null))).toBe(true);
    expect(isShown(view(null, { file: { reviewed: true } }))).toBe(false);
  });

  it("goes by the lines that show with whitespace hidden", () => {
    const hidden = { marks: { mode: "hidden" as const } };
    expect(isShown(view([5, 7], hidden))).toBe(true);
    expect(isShown(view([6], hidden))).toBe(false);
    expect(isShown(view([], { ...hidden, moves: [move({ changedHidden: [] })] }))).toBe(false);
  });

  it.each<[string, MovesView]>([
    ["of other revisions", view([], { marks: { head: "other" } })],
    ["compared with another base", view([], { marks: { base: "other" } })],
    ["in no listed file", view([], { moves: [move({ target: { ...move().target, path: "x" } })] })],
    ["in a file that is gone", view([], { file: { status: "removed" } })],
    ["in a file that is not loaded", view([], { file: { generated: true } })],
    ["in a file that is rendered", view([], { isSource: (path) => path !== NEW })],
    ["with nothing to review there", view([], { moves: [move({ changed: [] })] })],
  ])("does not show %s", (_, of) => {
    expect(isShown(of)).toBe(false);
  });

  it("shows in a large file once it is loaded", () => {
    expect(isShown(view([], { file: { generated: true }, loaded: new Set([NEW]) }))).toBe(true);
  });
});

it("the new place is found at its first line that shows as changed", () => {
  expect(newPlaceLine(move(), "shown")).toBe(5);
  expect(newPlaceLine(move(), "hidden")).toBe(6);
  expect(newPlaceLine(move({ changedHidden: [] }), "hidden")).toBeUndefined();
});

describe("withoutMoved", () => {
  it("leaves out what a marker asks for, and nothing else", () => {
    const old = entry("src/old.ts", item("gone"), item("other"));
    const far = entry("src/far.ts", item("gone"));
    const entries = [old, far];
    const left = withoutMoved(entries, [move()]);
    expect(left).toEqual([{ ...old, items: [item("other")] }, far]);
    expect(left[1]).toBe(far);
    expect(withoutMoved(entries, [move()])).not.toBe(entries);
  });

  it("leaves in an item that is another by now", () => {
    const entries = [entry("src/old.ts", item("gone", { version: "later" }))];
    expect(withoutMoved(entries, [move()])).toBe(entries);
  });

  it("leaves in an item once more of it is left than moved", () => {
    const partly = move({ items: [named("src/old.ts", "gone", [[3, 3]])] });
    const doing = (done: [number, number][]) => [entry("src/old.ts", item("gone", { done }))];
    expect(withoutMoved(doing([[3, 3]]), [partly])[0]!.items).toEqual([]);
    expect(withoutMoved(doing([[2, 4]]), [partly])[0]!.items).toEqual([]);
    const undone = doing([]);
    expect(withoutMoved(undone, [partly])).toBe(undone);
    expect(withoutMoved(doing([[1, 2]]), [partly])[0]!.items).toHaveLength(1);
  });

  it("answers the same list for the same moves", () => {
    const entries = [entry("src/old.ts", item("gone"))];
    const moves = [move()];
    expect(withoutMoved(entries, moves)).toBe(withoutMoved(entries, moves));
    expect(withoutMoved(entries, [])).toBe(entries);
  });
});

describe("movesFinishedBy", () => {
  const lines = (start: number, end: number, over: Partial<MarkChange> = {}): MarkChange => ({
    path: NEW,
    side: "RIGHT",
    start,
    end,
    on: true,
    ...over,
  });
  const finished = (of: MovesView, write: Parameters<typeof movesFinishedBy>[2]) =>
    movesFinishedBy([move()], of, write);
  const all = [{ id: "m", items: [named("src/old.ts", "gone")] }];

  it("names what was left out once the last lines of the new place are reviewed", () => {
    expect(finished(view(), { changes: [lines(5, 6)] })).toEqual([]);
    expect(finished(view(), { changes: [lines(5, 7)] })).toEqual(all);
    expect(finished(view([5]), { changes: [lines(6, 6), lines(7, 7)] })).toEqual(all);
  });

  it.each<[string, MarkChange]>([
    ["unreviewed", lines(5, 7, { on: false })],
    ["on the old side", lines(5, 7, { side: "LEFT" })],
    ["in another file", lines(5, 7, { path: "src/old.ts" })],
  ])("does not go by lines %s", (_, change) => {
    expect(finished(view(), { changes: [change] })).toEqual([]);
  });

  it("does not count lines by the marks of another push", () => {
    const pushed = view([5], { marks: { head: "pushed" } });
    expect(finished(pushed, { changes: [lines(6, 7)] })).toEqual([]);
  });

  it("goes by a check of the file", () => {
    expect(finished(view(), { verdicts: new Map([[NEW, true]]) })).toEqual(all);
    expect(finished(view(), { verdicts: new Map([[NEW, false]]) })).toEqual([]);
    expect(finished(view(), { verdicts: new Map([["src/old.ts", true]]) })).toEqual([]);
  });

  it("says what was reviewed of an item already, and leaves out one that is another by now", () => {
    const verdicts = new Map([[NEW, true]]);
    const done: [number, number][] = [[1, 1]];
    const partly = view([], { entries: [entry("src/old.ts", item("gone", { done }))] });
    expect(finished(partly, { verdicts })).toEqual([
      { id: "m", items: [named("src/old.ts", "gone", done)] },
    ]);
    const later = view([], { entries: [entry("src/old.ts", item("gone", { version: "later" }))] });
    expect(finished(later, { verdicts })).toEqual([]);
    const more = move({ items: [named("src/old.ts", "gone", [[2, 2]])] });
    expect(movesFinishedBy([more], partly, { verdicts })).toEqual([]);
  });
});

describe("where what is left of a file moved", () => {
  const of = (...items: RemovalItem[]) => entry("src/old.ts", ...items);
  const [first, second] = [
    move({ id: "1", items: [named("src/old.ts", "gone", [[1, 1]])] }),
    move({ id: "2", items: [named("src/old.ts", "other")] }),
  ];
  const cases: [string, ChangedSinceReviewEntry, string | undefined][] = [
    ["the first of them", of(item("gone", { done: [[1, 1]], left: 1 }), item("other")), "1"],
    ["not of what is reviewed", of(item("gone", { done: [[1, 2]], left: 0 }), item("other")), "2"],
    ["not of what it explains only a part of", of(item("gone"), item("other")), "2"],
    ["not of what changed since", of(item("other", { version: "new" })), undefined],
    ["not of another file", entry("src/else.ts", item("other")), undefined],
  ];
  it.each(cases)("is %s", (_, left, id) => {
    expect(moveOfLeft(left, [first, second])?.id).toBe(id);
  });
});
