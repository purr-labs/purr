import type { ChangedSinceReviewEntry, DiffHunk } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { diffOf } from "../test/diffRows.ts";
import { makeFile, makeSession } from "../test/fixtures.tsx";
import {
  closingOf,
  excerptsOf,
  hunksOfGroup,
  isAmong,
  isStillOpenIn,
  openChanges,
  openEntries,
  openItems,
  openNextIn,
} from "./stillOpen.ts";

type Group = ChangedSinceReviewEntry["groups"][number];

const group = (over: Partial<Group> = {}): Group => ({
  since: "since:aaaa11",
  path: "a.ts",
  viewPath: "a.ts",
  rows: [{ side: "RIGHT", start: 4, end: 5 }],
  viewRows: [{ side: "RIGHT", start: 4, end: 5 }],
  ...over,
});
const entry = (over: Partial<ChangedSinceReviewEntry> = {}): ChangedSinceReviewEntry => ({
  path: "a.ts",
  headPath: "a.ts",
  status: "changed",
  lines: 2,
  groups: [group()],
  ...over,
});
const sessionOf = (
  entries: ChangedSinceReviewEntry[],
  coverage = { covered: 2, total: 4, outstanding: 2 },
) => {
  const base = makeSession();
  return makeSession({
    headFiles: [makeFile("a.ts", { reviewed: false, coverage })],
    summary: { ...base.summary, changedSinceReview: entries },
  });
};

describe("what is still open in a file", () => {
  it("is found by the name it has now, or had when it is gone", () => {
    const renamed = entry({ path: "old.ts", headPath: "a.ts" });
    const gone = entry({ path: "gone.ts", headPath: null, status: "removed" });
    const session = sessionOf([renamed, gone]);
    expect(openEntries(session, "a.ts", "head")).toEqual([renamed]);
    expect(openEntries(session, "gone.ts", "head")).toEqual([gone]);
    expect(openEntries(session, "old.ts", "head")).toEqual([]);
    expect(openEntries(undefined, "a.ts", "head")).toEqual([]);
  });

  it("is a new name or mode first, then each group that a view lists", () => {
    const seen = group();
    const unlisted = group({ since: "since:bbbb22", viewPath: null });
    expect(openItems([entry({ renamedFrom: "b.ts", groups: [seen, unlisted] })])).toEqual([
      { kind: "name", headPath: "a.ts" },
      { kind: "lines", group: seen, viewPath: "a.ts" },
    ]);
    expect(openItems([entry({ modeFrom: "100644", groups: [] })])).toHaveLength(1);
  });

  it("is over once the file's row says so, and not because nothing of it can be marked", () => {
    expect(isStillOpenIn(sessionOf([entry()]), "a.ts", "head")).toBe(true);
    const checked = sessionOf([entry()], { covered: 4, total: 4, outstanding: 0 });
    expect(isStillOpenIn(checked, "a.ts", "head")).toBe(false);
    const unlisted = sessionOf([entry({ groups: [group({ viewPath: null })] })]);
    expect(isStillOpenIn(unlisted, "a.ts", "head")).toBe(true);
    // A file that is gone has no row: it is open while it is listed.
    const gone = entry({ path: "gone.ts", headPath: null, status: "removed" });
    expect(isStillOpenIn(sessionOf([gone]), "gone.ts", "head")).toBe(true);
    expect(isStillOpenIn(sessionOf([]), "gone.ts", "head")).toBe(false);
    // Nothing is known yet: not "done".
    expect(isStillOpenIn(undefined, "a.ts", "head")).toBe(true);
  });

  describe("the next mark", () => {
    const WHOLE = { covered: 4, total: 4, outstanding: 2 };
    const read = { isRead: () => true, isLineless: false };

    it("is of one thing while lines of the file are not reviewed, and of all of it after", () => {
      const two = [entry({ renamedFrom: "b.ts" })];
      expect(openNextIn(sessionOf(two), "a.ts", read)).toEqual({
        kind: "one",
        item: { kind: "name", headPath: "a.ts" },
        count: 2,
      });
      expect(openNextIn(sessionOf(two, WHOLE), "a.ts", read)).toEqual({
        kind: "check",
        withFile: false,
      });
    });

    it("is none while lines that it covers are not on the page", () => {
      const unread = { ...read, isRead: () => false };
      expect(openNextIn(sessionOf([entry()]), "a.ts", unread)).toEqual({ kind: "unread" });
      expect(openNextIn(sessionOf([entry()], WHOLE), "a.ts", unread)).toEqual({ kind: "unread" });
    });

    it("is none while the page has only a part of those lines", () => {
      const cut = { ...read, isCut: () => true };
      const items = [{ kind: "lines", group: group(), viewPath: "a.ts" }];
      expect(openNextIn(sessionOf([entry()]), "a.ts", cut)).toEqual({ kind: "cut", items });
      expect(openNextIn(sessionOf([entry()], WHOLE), "a.ts", cut)).toEqual({ kind: "cut", items });
    });

    it("leaves the change that another stop has of the file for last, and says it has it", () => {
      const both = { ...read, isLineless: true };
      expect(openNextIn(sessionOf([entry()], WHOLE), "a.ts", both).kind).toBe("one");
      const unlisted = [entry({ groups: [group({ viewPath: null })] })];
      expect(openNextIn(sessionOf(unlisted, WHOLE), "a.ts", both)).toEqual({
        kind: "check",
        withFile: true,
      });
    });

    it("counts what can only be opened, and says why there is nothing to mark", () => {
      const groups = [group(), group({ since: "since:bbbb22", viewPath: null })];
      expect(openNextIn(sessionOf([entry({ groups })]), "a.ts", read)).toMatchObject({ count: 2 });
      const unlisted = [entry({ groups: [group({ viewPath: null })] })];
      expect(openNextIn(sessionOf(unlisted), "a.ts", read)).toEqual({
        kind: "none",
        why: "lines-left",
      });
      const gone = [
        entry({ path: "gone.ts", headPath: null, groups: [group({ viewPath: null })] }),
      ];
      expect(openNextIn(sessionOf(gone), "gone.ts", read)).toEqual({
        kind: "none",
        why: "no-file",
      });
    });
  });

  it("is nothing of a commit, or of some: the server says it of all changes", () => {
    const session = sessionOf([entry()]);
    for (const scope of ["abc123def", "aaaa..bbbb"]) {
      expect(openEntries(session, "a.ts", scope)).toEqual([]);
      expect(isStillOpenIn(session, "a.ts", scope)).toBe(false);
    }
  });

  describe("the excerpt of a long change", () => {
    const lines = Array.from({ length: 1000 }, (_, index) => ({
      type: "add" as const,
      oldNumber: null,
      newNumber: index + 1,
      text: "",
    }));
    const diff = diffOf("a.ts", [{ header: "@@", oldStart: 0, newStart: 1, lines }]);
    const of = (start: number, end: number, whole: string[] = []) =>
      excerptsOf(diff, group({ viewRows: [{ side: "RIGHT", start, end }] }), whole)[0]!;

    it("is cut only when a line that is marked is left off, not for those around it", () => {
      expect(of(1, 800)).toMatchObject({ hidden: 3, isCut: false });
      expect(of(1, 801)).toMatchObject({ hidden: 4, isCut: true });
      // It begins close to its first line.
      expect(of(101, 897)).toMatchObject({ hidden: 3, isCut: false });
      expect(of(101, 897).lines[0]!.newNumber).toBe(98);
    });

    it("has all of them once they were asked for", () => {
      expect(of(1, 801, [of(1, 801).key])).toMatchObject({ hidden: 0, isCut: false });
    });
  });

  it("is marked by the changed lines the server named, and none beside them", () => {
    const line = (type: "add" | "del" | "context", number: number) => ({
      type,
      oldNumber: type === "add" ? null : number,
      newNumber: type === "del" ? null : number,
      text: "",
    });
    const hunk: DiffHunk = {
      header: "@@",
      oldStart: 3,
      newStart: 3,
      lines: [
        line("context", 3),
        line("del", 4),
        line("del", 5),
        line("add", 4),
        line("add", 5),
        line("add", 6),
      ],
    };
    expect(
      openChanges(
        "a.ts",
        [hunk],
        [
          { side: "RIGHT", start: 3, end: 5 },
          { side: "LEFT", start: 5, end: 5 },
        ],
      ),
    ).toEqual([
      { path: "a.ts", side: "LEFT", start: 5, end: 5, on: true },
      { path: "a.ts", side: "RIGHT", start: 4, end: 5, on: true },
    ]);
  });

  it("is in the hunks with its lines, on their own side", () => {
    const hunk = (type: "add" | "del", line: number): DiffHunk => ({
      header: "@@",
      oldStart: line,
      newStart: line,
      lines: [
        {
          type,
          oldNumber: type === "del" ? line : null,
          newNumber: type === "add" ? line : null,
          text: "",
        },
      ],
    });
    const hunks = [hunk("del", 4), hunk("add", 5), hunk("add", 6)];
    expect(hunksOfGroup({ hunks }, group())).toEqual([hunks[1]]);
    expect(hunksOfGroup(undefined, group())).toEqual([]);
  });
});

describe("what a check closes", () => {
  const of = (...entries: ChangedSinceReviewEntry[]) =>
    closingOf(sessionOf(entries), "head", ["a.ts"]);
  const right = (start: number, end: number): Group["rows"] => [{ side: "RIGHT", start, end }];
  const lines = (rows: Group["rows"]): ChangedSinceReviewEntry =>
    entry({ groups: [group({ rows, viewRows: rows })] });
  const seen = of(entry({ renamedFrom: "b.ts", modeFrom: "100644", headMode: "100755" }));

  it("is nothing in a commit, and only of the files that are checked", () => {
    const session = sessionOf([entry()]);
    expect(closingOf(session, "abc123", ["a.ts"])).toEqual([]);
    expect(closingOf(session, "head", ["other.ts"])).toEqual([]);
    expect(closingOf(session, "head", ["a.ts", "other.ts"])).toHaveLength(1);
  });

  it.each<[string, ChangedSinceReviewEntry]>([
    ["the same, without the name and the mode", entry()],
    ["one line less", lines(right(4, 4))],
    ["the same lines, in two parts", lines([...right(4, 4), ...right(5, 5)])],
  ])("is among what was seen: %s", (_, now) => {
    expect(isAmong(of(now), seen)).toBe(true);
  });

  it("is among what was seen in parts too", () => {
    expect(isAmong(of(entry()), of(lines([...right(5, 5), ...right(4, 4)])))).toBe(true);
    expect(isAmong([], seen)).toBe(true);
  });

  it.each<[string, ChangedSinceReviewEntry]>([
    ["a line more", lines(right(4, 6))],
    ["a line before", lines(right(3, 5))],
    ["the same lines of the other side", lines([{ side: "LEFT", start: 4, end: 5 }])],
    ["lines of another review", entry({ groups: [group({ since: "since:bbbb22" })] })],
    [
      "lines that no view lists any more",
      entry({ groups: [group({ viewPath: null, viewRows: [] })] }),
    ],
    ["another name", entry({ renamedFrom: "c.ts" })],
    ["another mode", entry({ modeFrom: "100644", headMode: "120000" })],
  ])("is something else: %s", (_, now) => {
    expect(isAmong(of(now), seen)).toBe(false);
  });
});
