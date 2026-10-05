import { describe, expect, it } from "vitest";
import type { LineHistoryEntry, LineHistoryRecord } from "@purr/api-types";

import {
  displayItems,
  emptyPage,
  endingText,
  entryLabel,
  isRetryable,
  offersDeepSearch,
  reducePage,
  runLabel,
  type PageState,
} from "./lineHistory.ts";

const entry = (index: number, overrides: Partial<LineHistoryEntry> = {}): LineHistoryEntry => ({
  index,
  commit: {
    oid: `${index}`.padStart(40, "0"),
    short: `${index}`.padStart(7, "0"),
    author: "a",
    authorTime: "2020-01-01T00:00:00Z",
    summary: "s",
    inPr: false,
  },
  kind: "change",
  parent: "p",
  before: null,
  after: { oid: "x", path: "f.ts", exists: true, focusLine: 1 },
  predecessor: null,
  whitespaceOnly: false,
  ignoredByBlame: false,
  rows: [],
  trackedRow: 0,
  truncated: false,
  ...overrides,
});

const page = (records: LineHistoryRecord[]): PageState => records.reduce(reducePage, emptyPage());

describe("reducePage", () => {
  it("folds every record kind into the page", () => {
    const state = page([
      {
        kind: "walk",
        id: "w",
        history: "full",
        start: { rev: "r", path: "f", line: 1, side: "RIGHT" },
        deep: false,
      },
      { kind: "entry", entry: entry(0) },
      { kind: "collapsed", from: 0, to: 1, reason: "whitespace" },
      { kind: "end", reason: "more", nextIndex: 1 },
    ]);
    expect(state.walk).toEqual({ id: "w", history: "full", deep: false });
    expect(state.entries.map((e) => e.index)).toEqual([0]);
    expect(state.collapsed).toEqual([{ from: 0, to: 1, reason: "whitespace" }]);
    expect(state.end).toEqual({ reason: "more", nextIndex: 1 });
  });
});

describe("displayItems", () => {
  it("merges same-reason runs across pages and keeps different reasons apart", () => {
    const first = page([
      { kind: "entry", entry: entry(0) },
      { kind: "entry", entry: entry(1) },
      { kind: "entry", entry: entry(2) },
      { kind: "collapsed", from: 1, to: 3, reason: "whitespace" },
      { kind: "end", reason: "more", nextIndex: 3 },
    ]);
    const second = page([
      { kind: "entry", entry: entry(3) },
      { kind: "entry", entry: entry(4) },
      { kind: "entry", entry: entry(5) },
      { kind: "collapsed", from: 3, to: 4, reason: "whitespace" },
      { kind: "collapsed", from: 4, to: 5, reason: "ignored" },
      { kind: "end", reason: "first-seen", nextIndex: 6 },
    ]);
    const items = displayItems([first, second]);
    expect(
      items.map((item) =>
        item.kind === "run" ? `${item.reason}:${item.entries.length}` : `e${item.entry.index}`,
      ),
    ).toEqual(["e0", "whitespace:3", "ignored:1", "e5"]);
  });

  it("leaves out the first entry when it repeats the top", () => {
    const first = page([
      {
        kind: "blame",
        top: {
          blame: {
            line: 1,
            oid: "0".repeat(40),
            short: "0000000",
            author: "a",
            authorTime: "x",
            summary: "s",
          },
          entry: null,
          ignoredRevs: 0,
          ignoredUnavailable: 0,
          ignoredInvalid: 0,
          ignoreList: null,
          sameAsFirst: true,
        },
      },
      { kind: "entry", entry: entry(0) },
      { kind: "entry", entry: entry(1) },
    ]);
    expect(
      displayItems([first]).map((item) => (item.kind === "entry" ? item.entry.index : -1)),
    ).toEqual([1]);
  });
});

describe("labels", () => {
  it("names what the server established", () => {
    expect(
      entryLabel(entry(0, { source: { oid: "o", path: "a.ts", line: 3, relation: "moved" } })),
    ).toBe("Moved here from a.ts");
    expect(
      entryLabel(entry(0, { source: { oid: "o", path: "a.ts", line: 3, relation: "copied" } })),
    ).toBe("Copied here from a.ts");
    expect(
      entryLabel(
        entry(0, { source: { oid: "o", path: "a.ts", line: 3, relation: "moved-or-copied" } }),
      ),
    ).toBe("Moved or copied from a.ts");
    expect(entryLabel(entry(0, { shape: "split", confidence: "likely" }))).toBe(
      "Split from one line",
    );
    expect(entryLabel(entry(0, { shape: "joined", joinedCount: 3, confidence: "likely" }))).toBe(
      "Joined from 3 lines",
    );
    expect(entryLabel(entry(0, { shape: "line", confidence: "likely" }))).toBe(
      "Likely previous version",
    );
    expect(entryLabel(entry(0, { shape: "line", confidence: "exact" }))).toBeNull();
    expect(runLabel("whitespace", 12)).toBe("⋯ 12 whitespace-only changes");
    expect(runLabel("ignored", 1)).toBe("⋯ 1 change ignored by blame");
  });

  it("states every ending, and offers deep search where an older version may exist", () => {
    const last = entry(4);
    expect(endingText("first-seen", last.commit.short)).toBe("First seen in 0000004");
    expect(endingText("unclear-rewritten", last.commit.short)).toBe(
      "Earlier history unclear: rewritten in 0000004",
    );
    expect(endingText("unclear-ambiguous", last.commit.short)).toBe(
      "Earlier history unclear: several identical lines in 0000004",
    );
    expect(endingText("unclear-too-large", last.commit.short)).toBe(
      "Earlier history unclear: change too large in 0000004",
    );
    expect(endingText("shallow", last.commit.short)).toBe("≤ 0000004");
    expect(endingText("unavailable", last.commit.short)).toBe("History not available here");
    expect(endingText("budget", last.commit.short)).toBe("Stopped: history too long");
    expect(endingText("more", last.commit.short)).toBeNull();
    expect(offersDeepSearch("first-seen", last, false)).toBe(true);
    expect(offersDeepSearch("first-seen", entry(4, { parent: null }), false)).toBe(false);
    expect(offersDeepSearch("first-seen", last, true)).toBe(false);
    expect(offersDeepSearch("unclear-ambiguous", last, false)).toBe(false);
  });
});

describe("isRetryable", () => {
  it("is true for the endings that say nothing about the history, false for the rest", () => {
    expect(
      (["paused", "unavailable", "error"] as const).every((reason) => isRetryable(reason)),
    ).toBe(true);
    expect(
      (
        [
          "first-seen",
          "shallow",
          "unclear-ambiguous",
          "inconsistent",
          "budget",
          "more",
          "stale",
        ] as const
      ).some((reason) => isRetryable(reason)),
    ).toBe(false);
  });
});
