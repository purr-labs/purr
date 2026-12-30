import type { ChangedSinceReviewEntry, DiffHunk } from "@purr/api-types";
import { describe, expect, it } from "vitest";

import { makeFile, makeSession } from "../test/fixtures.tsx";
import { hunksOfGroup, isCheckOfOpen, isStillOpenIn, openEntries, openItems } from "./stillOpen.ts";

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
    expect(openEntries(session, "a.ts")).toEqual([renamed]);
    expect(openEntries(session, "gone.ts")).toEqual([gone]);
    expect(openEntries(session, "old.ts")).toEqual([]);
    expect(openEntries(undefined, "a.ts")).toEqual([]);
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

  it("is over once the file's row says so, or when nothing of it can be marked", () => {
    expect(isStillOpenIn(sessionOf([entry()]), "a.ts")).toBe(true);
    const checked = sessionOf([entry()], { covered: 4, total: 4, outstanding: 0 });
    expect(isStillOpenIn(checked, "a.ts")).toBe(false);
    const unlisted = sessionOf([entry({ groups: [group({ viewPath: null })] })]);
    expect(isStillOpenIn(unlisted, "a.ts")).toBe(false);
    // Nothing is known yet: not "done".
    expect(isStillOpenIn(undefined, "a.ts")).toBe(true);
  });

  it("can be marked by checking the file only when all of its lines are reviewed", () => {
    const partly = sessionOf([entry()]);
    expect(isCheckOfOpen(partly, "a.ts")).toBe(false);
    const whole = sessionOf([entry()], { covered: 4, total: 4, outstanding: 2 });
    expect(isCheckOfOpen(whole, "a.ts")).toBe(true);
    expect(isCheckOfOpen(whole, "gone.ts")).toBe(false);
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
