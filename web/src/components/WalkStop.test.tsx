import type {
  BlobPayload,
  ChangedSinceReviewEntry,
  ChangedSymbol,
  CodeMove,
  DiffHunk,
  DiffResponse,
  MarkChange,
  MarksPayload,
  MovedSinceReview,
  OutlineSymbol,
  SessionPayload,
  WalkFile,
  Walkthrough,
  WalkthroughPayload,
} from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  goToFileLine,
  resetActionLatches,
  setRangeReviewed,
  switchScope,
  toggleCurrentHunkReviewed,
  toggleReviewed,
} from "../actions.ts";
import { incarnationOf } from "../api.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { blockScope, sectionId } from "../lib/blockHeights.ts";
import { appFindEnv } from "../lib/findEnv.ts";
import { matchExists, readFindSources } from "../lib/findSources.ts";
import { markGutterDragMoved, startGutterDrag } from "../lib/gutterDrag.ts";
import { activePanelStop, type PanelLayout } from "../lib/panels.ts";
import { pendingFor } from "../lib/pendingReview.ts";
import { reviewModel } from "../lib/reviewModels.ts";
import { offerClientUndoToast } from "../lib/undoStack.ts";
import { bumpUndoIntentToken } from "../lib/undoToken.ts";
import { ownerOf, stopById } from "../lib/walkPath.ts";
import { shownStop, type DocumentStop } from "../shownStop.ts";
import { resetNav } from "../navTransaction.ts";
import {
  diffKey,
  marksKey,
  movedSinceReviewKey,
  notesKey,
  prBlobQuery,
  reviewKey,
  sessionKey,
  SNIPPET_CONTEXT,
} from "../queries.ts";
import {
  aiProviderKey,
  aiWalkthroughKey,
  moveComparisonKey,
  movedSinceReviewComparisonKey,
  movesKey,
} from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { navigateUnreviewed } from "../reviewNavigation.ts";
import { symbolsQuery } from "../queries/symbols.ts";
import {
  beginLineSelection,
  dragLineSelection,
  lineDraftKey,
  openTab,
  patchWalk,
  saveDraft,
  setActivePanelLocation,
  setFileFilterQuery,
  toggleExpandedSymbol,
  useUi,
} from "../store.ts";
import { CLAUDE, openedByPurr } from "../test/aiFixtures.ts";
import { diffOf, fileRows, hunksAt } from "../test/diffRows.ts";
import {
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
  seedSession,
  testRef,
} from "../test/fixtures.tsx";
import {
  atStop,
  makeWalkthrough,
  walkFile,
  walkPart,
  walkPayload,
  walkStop,
} from "../test/walkFixtures.ts";
import { ChangedSinceNotice } from "./ChangedSinceNotice.tsx";
import { WalkProvider } from "./walk/WalkProvider.tsx";
import { itemsOf, openSteps, setItemsReviewed, walkSpotNow, walkViewNow } from "../walk.ts";
import { DiffPane } from "./DiffPane.tsx";
import { JumpBar } from "./JumpBar.tsx";
import { MoveComparison } from "./MoveComparison.tsx";
import { WalkStopContext } from "./WalkStop.tsx";

const SHARED = "src/widget.ts";
const WHOLE = "src/other.ts";
const REVS = { left: "base-sha", right: "head-sha" };

// Old 1 to 60 and new 1 to 71. In one hunk with three lines of context: added 11 and 12 (one),
// replaced 15 (two), added 21 to 24 (two), 27 (three), white space alone in 30, and replaced 33
// (one). Then, twenty lines on, added 54 to 56 (three).
const RUNS = [
  " 10",
  "+2",
  " 2",
  "-1",
  "+1",
  " 5",
  "+4",
  " 2",
  "+1",
  " 2",
  "~1",
  " 2",
  "-2",
  "+1",
  " 20",
  "+3",
  " 10",
];

type Ws = "shown" | "hidden";

/** The walkthrough over `RUNS`: with white space hidden, line 30 is no change and so in no stop. */
const walkFor = (ws: Ws): Walkthrough => {
  const one: WalkFile = walkFile(
    SHARED,
    [[11, 12], ...(ws === "shown" ? ([[30, 30]] as [number, number][]) : []), [33, 33]],
    [...(ws === "shown" ? ([[23, 23]] as [number, number][]) : []), [26, 27]],
  );
  return makeWalkthrough(
    [
      walkPart("p", [
        walkStop("one", [one, walkFile(WHOLE, [[4, 5]])]),
        walkStop(
          "two",
          [
            walkFile(
              SHARED,
              [
                [15, 15],
                [21, 24],
              ],
              [[13, 13]],
            ),
          ],
          { title: "The second" },
        ),
        walkStop("three", [
          walkFile(SHARED, [
            [27, 27],
            [54, 56],
          ]),
        ]),
      ]),
    ],
    { revs: REVS },
  );
};

const session = makeSession({
  snapshotId: "snap-1",
  headFiles: [
    makeFile(SHARED, { additions: 14, deletions: 4 }),
    makeFile(WHOLE, { additions: 2 }),
    makeFile("src/elsewhere.ts", { additions: 1 }),
  ],
});

const stopPanel = (stop: string, path = SHARED): PanelLayout => ({
  active: "main",
  panels: [{ id: "main", path, dir: "", stop: atStop(stop) }],
});

/** Every write of marks, and what the server's marks are after them. */
let writes: MarkChange[][] = [];
/** What each request to mark lines, or a whole file, said besides them. */
let asked: { path?: string; mode?: string; reviewed?: boolean }[] = [];
/** The writes an undo asked to take back. */
let undone: string[] = [];
const NO_MARKS: MarksPayload = { ...emptyMarks, base: REVS.left, head: REVS.right };
let marks: MarksPayload = NO_MARKS;

/** What the server does with a write: a span marks the lines in it that the diff of `ws` changed. */
const serverMarks = (changes: MarkChange[], ws: Ws): MarksPayload => {
  const coverage = structuredClone(marks.coverage);
  for (const { path, side, start, end, on } of changes) {
    const rows = path === SHARED ? fileRows(RUNS, ws) : fileRows([" 3", "+2", " 3"]);
    const own = (coverage[path] ??= { newLines: [], oldLines: [] });
    const type = side === "RIGHT" ? "add" : "del";
    const inSpan = rows.flatMap((row) => {
      const number = side === "RIGHT" ? row.newNumber : row.oldNumber;
      return row.type === type && number !== null && number >= start && number <= end
        ? [number]
        : [];
    });
    const key = side === "RIGHT" ? "newLines" : "oldLines";
    const before = own[key].filter((line) => !inSpan.includes(line));
    own[key] = (on ? [...before, ...inSpan] : before).toSorted((a, b) => a - b);
  }
  marks = { ...marks, mode: ws, coverage, stamp: { epoch: 1, revision: marks.stamp.revision + 1 } };
  return marks;
};

const seed = (): void => {
  seedSession(queryClient, fixtureRef, session);
  queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
  queryClient.setQueryData(notesKey(fixtureRef, "snap-1"), emptyNotes);
  for (const ws of ["shown", "hidden"] as const) {
    queryClient.setQueryData(
      aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", ws),
      walkPayload(walkFor(ws)),
    );
    queryClient.setQueryData(marksKey(fixtureRef, "snap-1", "head", ws), {
      ...NO_MARKS,
      mode: ws,
    });
    for (const context of [3, 12, FULL_CONTEXT]) {
      const hide = ws === "hidden";
      queryClient.setQueryData(
        diffKey(fixtureRef, "snap-1", "head", SHARED, context, hide),
        diffOf(SHARED, hunksAt(fileRows(RUNS, ws), context), hide ? { whitespace: "hidden" } : {}),
      );
      queryClient.setQueryData(
        diffKey(fixtureRef, "snap-1", "head", WHOLE, context, hide),
        diffOf(WHOLE, hunksAt(fileRows([" 3", "+2", " 3"]), context)),
      );
    }
  }
};

const seedCoverage = (coverage: MarksPayload["coverage"]): void => {
  const key = marksKey(fixtureRef, "snap-1", "head", "shown");
  queryClient.setQueryData(key, { ...NO_MARKS, coverage });
};

const show = (stop: string, over: Parameters<typeof resetUi>[0] = {}): void => {
  resetUi({
    pr: fixtureRef,
    scope: "head",
    booted: true,
    routeSettled: true,
    dir: "",
    path: SHARED,
    panels: stopPanel(stop),
    hideWhitespace: false,
    view: "unified",
    ...over,
  });
  render(
    <QueryClientProvider client={queryClient}>
      <WalkProvider>
        <DiffPane panelId="main" />
      </WalkProvider>
    </QueryClientProvider>,
  );
};

beforeEach(() => {
  localStorage.clear();
  openedByPurr();
  queryClient.clear();
  resetActionLatches();
  resetNav();
  writes = [];
  asked = [];
  undone = [];
  marks = NO_MARKS;
  seed();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      if (/\/reviewed(\?|$)/.test(input) && typeof init?.body === "string") {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page's own request
        asked.push(JSON.parse(init.body) as (typeof asked)[number]);
      }
      if (input.includes("/marks/batch") && typeof init?.body === "string") {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page's own request
        const { changes, mode } = JSON.parse(init.body) as { changes: MarkChange[]; mode: Ws };
        writes.push(changes);
        asked.push({ mode });
        return Promise.resolve(
          Response.json({
            ...serverMarks(changes, mode),
            files: [],
            views: [],
            summary: {
              total: 3,
              reviewed: 0,
              remaining: 3,
              size: { total: 1, reviewed: 0 },
              sizeExcludingGenerated: { total: 1, reviewed: 0 },
              changedSinceReview: [],
              unplacedReviews: 0,
              carryOver: null,
            },
            transactionId: `tx${String(writes.length)}`,
          }),
        );
      }
      if (input.includes("/review/undo") && typeof init?.body === "string") {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page's own request
        undone.push((JSON.parse(init.body) as { transactionId: string }).transactionId);
      }
      if (/\/marks\?/.test(input)) return Promise.resolve(Response.json(marks));
      // Nothing else is needed: a read that stays open.
      return new Promise<Response>(() => {});
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

const section = (path = SHARED): HTMLElement =>
  document.querySelector<HTMLElement>(`[data-section-path="${path}"]`)!;

/** The rows on screen, by line: `~` for another stop's, `(n)` for `n` lines folded away. */
const rowsOf = (path = SHARED): string[] =>
  within(section(path))
    .queryAllByRole("row")
    .flatMap((row) => {
      const { rightKey, leftKey, elsewhere, elsewhereFold } = row.dataset;
      if (elsewhereFold !== undefined) return [`(${/\d+/.exec(row.textContent)?.[0] ?? ""})`];
      const line = (rightKey ?? leftKey)?.split(":")[1];
      if (line === undefined) return [];
      // A line that did not change has a number on both sides.
      const name = `${rightKey === undefined ? "-" : leftKey === undefined ? "+" : ""}${line}`;
      return [elsewhere === undefined ? name : `~${name}`];
    });

const hunkTicks = (): HTMLInputElement[] =>
  within(section()).queryAllByRole<HTMLInputElement>("checkbox", { name: /hunk reviewed$/ });

const keysOf = (before: readonly number[], after: readonly number[]): string[] => [
  ...before.map((line) => `LEFT:${String(line)}`),
  ...after.map((line) => `RIGHT:${String(line)}`),
];

/** The changed lines the writes covered. */
const covered = (): string[] => {
  const { newLines, oldLines } = marks.coverage[SHARED] ?? { newLines: [], oldLines: [] };
  return keysOf(oldLines, newLines);
};

/** The lines of stop `id` in the shared file. */
const linesOf = (id: string, ws: Ws): string[] => {
  const owner = ownerOf(walkFor(ws), SHARED);
  const rows = fileRows(RUNS, ws);
  return keysOf(
    rows.flatMap(({ type, oldNumber: line }) =>
      type === "del" && line !== null && owner("LEFT", line)?.id === id ? [line] : [],
    ),
    rows.flatMap(({ type, newNumber: line }) =>
      type === "add" && line !== null && owner("RIGHT", line)?.id === id ? [line] : [],
    ),
  );
};

const settled = (): Promise<void> =>
  act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

describe("a stop in the real diff", () => {
  it("shows its own lines, those near them, and one row for the others", () => {
    show("one");
    expect(rowsOf().join(" ")).toBe(
      "8 9 10 +11 +12 13 14 ~-13 ~+15 16 17 18 (4) 25 26 ~+27 28 29 -23 +30 31 32 -26 -27 +33 34 35 36 (3)",
    );
    expect(rowsOf(WHOLE)).toEqual(["1", "2", "3", "+4", "+5", "6", "7", "8"]);
    // Only the first line of a run says whose it is, and nothing of it can be marked.
    const others = section().querySelectorAll("tr[data-elsewhere]");
    expect(others).toHaveLength(3);
    expect(others[0]!.querySelector("[data-elsewhere-note]")!.textContent.trim()).toBe("in stop 2");
    expect(others[1]!.querySelector("[data-elsewhere-note]")).toBeNull();
    for (const host of section().querySelectorAll("tr[data-elsewhere] [data-action-host]")) {
      expect(host.getAttribute("data-action-changed")).toBe("false");
    }
  });

  it("says of a fold which stops its lines are in, and opens it there", () => {
    show("one");
    const [fold] = section().querySelectorAll<HTMLElement>("[data-elsewhere-fold]");
    expect(fold!.textContent).toContain("4 changed lines in stop 2");
    fireEvent.click(within(fold!).getByRole("button", { name: "Show 4 changed lines" }));
    expect(rowsOf().join(" ")).toBe(
      "8 9 10 +11 +12 13 14 ~-13 ~+15 16 17 18 19 20 ~+21 ~+22 ~+23 ~+24 25 26 ~+27 28 29 -23 +30 31 32 -26 -27 +33 34 35 36 (3)",
    );
    act(() => useUi.setState({ context: 12 }));
    expect(rowsOf()).toContain("~+22");
    act(() => useUi.setState({ context: FULL_CONTEXT }));
    expect(rowsOf()).toContain("~+22");
    expect(rowsOf().filter((row) => row.startsWith("("))).toEqual(["(3)"]);
  });

  it("goes to the stop a line is in, at that line", async () => {
    show("one");
    fireEvent.click(within(section()).getAllByRole("button", { name: "stop 2" })[0]!);
    await settled();
    const { panels, focusLine } = useUi.getState();
    expect(panels.panels[0]).toMatchObject({ stop: atStop("two"), dir: "", path: SHARED });
    expect(focusLine).toBe("LEFT:13");
    expect(rowsOf()).toContain("+22");
    expect(document.querySelector(`[data-section-path="${WHOLE}"]`)).toBeNull();
  });

  it("opens the fold a jump goes into", async () => {
    show("one");
    act(() => goToFileLine(SHARED, 22));
    await settled();
    expect(useUi.getState().panels.panels[0]).toMatchObject({ stop: atStop("one"), path: SHARED });
    expect(useUi.getState().focusLine).toBe("RIGHT:22");
    expect(rowsOf()).toContain("~+22");
  });

  it("shows another stop's addition in an opened symbol as the change it is", async () => {
    const symbol: OutlineSymbol = {
      id: "17:function:both",
      kind: "function",
      name: "both",
      startLine: 17,
      endLine: 28,
      headerEndLine: 17,
      children: [],
    };
    const newOutline = { blob: "new", language: "typescript", symbols: [symbol] };
    queryClient.setQueryData(symbolsQuery(fixtureRef, "snap-1", "head", SHARED, "shown").queryKey, {
      oldOutline: null,
      newOutline,
      changed: [],
      formattingOnlyRuns: [],
    });
    show("one");
    expect(rowsOf()).not.toContain("~+22");
    act(() => toggleExpandedSymbol(SHARED, symbol.id, newOutline));
    await settled();
    await waitFor(() => expect(rowsOf()).toContain("~+22"));
    expect(rowsOf()).not.toContain("22");
    expect(rowsOf()).not.toContain("+22");
  });

  it("splits a pair between its two sides", () => {
    show("two", { view: "split" });
    const cells = (key: string): string[] =>
      [
        ...section().querySelectorAll<HTMLElement>(
          `tr[data-right-key="${key}"] td[data-code-cell]`,
        ),
      ].map((cell) => (cell.dataset["elsewhere"] === undefined ? "own" : "other"));
    expect(cells("RIGHT:15")).toEqual(["own", "own"]);
    // Nothing was removed for it.
    expect(cells("RIGHT:12")).toEqual(["other"]);
  });

  it("does not draw a stop's rows over another version's walkthrough", () => {
    const key = aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown");
    const revs = { ...REVS, right: "older-sha" };
    queryClient.setQueryData(key, walkPayload({ ...walkFor("shown"), revs }));
    show("one");
    expect(rowsOf()).toEqual([]);
  });

  it("shows a thread's own hunk with the file, and not a thread of another stop's folded line", () => {
    queryClient.setQueryData(
      reviewKey(fixtureRef),
      makeReview({
        threads: [
          makeThread({ id: "t-near", path: SHARED, line: 12 }),
          makeThread({ id: "t-far", path: SHARED, line: 22 }),
        ],
      }),
    );
    show("one");
    const threads = [...section().querySelectorAll<HTMLElement>("[data-thread-id]")];
    expect(new Set(threads.map(({ dataset }) => dataset["threadId"]))).toEqual(new Set(["t-near"]));
    fireEvent.click(within(section()).getByRole("button", { name: "Show 4 changed lines" }));
    expect(section().querySelector('[data-thread-id="t-far"]')).not.toBeNull();
    expect(section().querySelector("[data-unplaced-threads]")).toBeNull();
  });
});

describe("what a stop marks", () => {
  const settings = ([3, 12, FULL_CONTEXT] as const).flatMap((context) =>
    (["shown", "hidden"] as const).flatMap((ws) =>
      (["unified", "split"] as const).map((view) => ({ context, ws, view })),
    ),
  );

  /** Runs `gesture` in each stop, and holds what it wrote against the stop's own lines. */
  const marksExactly = async (
    { context, ws, view }: (typeof settings)[number],
    gesture: () => void | Promise<void>,
  ): Promise<void> => {
    for (const id of ["one", "two", "three"]) {
      marks = NO_MARKS;
      writes = [];
      seed();
      show(id, { context, hideWhitespace: ws === "hidden", view });
      await act(async () => gesture());
      await settled();
      expect(covered()).toEqual(linesOf(id, ws));
      cleanup();
    }
  };

  /** For gestures that read the rows in no other order in the split view. */
  const unified = settings.filter(({ view }) => view === "unified");

  it.each(unified)("with the main key: $context lines, $ws", async (setting) => {
    await marksExactly(setting, () => toggleReviewed());
    expect(writes).toHaveLength(1);
  });

  it.each(settings)("with each hunk's tick: $context lines, $ws, $view", async (setting) => {
    await marksExactly(setting, async () => {
      const ticks = hunkTicks();
      expect(ticks.length).toBeGreaterThan(0);
      for (const tick of ticks) {
        fireEvent.click(tick);
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    });
  });

  it.each(unified)("with a drag over all of the file: $context lines, $ws", async (setting) => {
    await marksExactly(setting, async () => {
      await setRangeReviewed(SHARED, "RIGHT", { start: 1, end: 71 }, true, "main", REVS);
      await setRangeReviewed(SHARED, "LEFT", { start: 1, end: 60 }, true, "main", REVS);
    });
  });

  it("goes over a line the hidden white space leaves out, as a hunk of one stop does", async () => {
    show("one", { hideWhitespace: true });
    act(() => toggleReviewed());
    await settled();
    // One span from 28 on, and the server marks what changed in it with white space hidden.
    expect(writes[0]).toContainEqual({ path: SHARED, side: "RIGHT", start: 28, end: 33, on: true });
    expect(asked).toEqual([{ mode: "hidden" }]);
    expect(covered()).toEqual(linesOf("one", "hidden"));
  });

  it("is taken back by one undo", async () => {
    show("one");
    act(() => toggleReviewed());
    await settled();
    expect(covered()).toEqual(linesOf("one", "shown"));
    const { action, message } = useUi.getState().toast!;
    expect(message).toBe("Marked widget.ts reviewed");
    expect(writes).toHaveLength(1);
    act(() => action!.run());
    await settled();
    expect(undone).toEqual(["tx1"]);
  });

  it("has a tick of the stop's lines, that goes on like the key and takes them back", async () => {
    show("three");
    const tick = (): HTMLInputElement =>
      within(section()).getByRole<HTMLInputElement>("checkbox", { name: "Reviewed" });
    fireEvent.click(hunkTicks()[0]!);
    await settled();
    expect([tick().checked, tick().indeterminate]).toEqual([false, true]);
    fireEvent.click(tick());
    await settled();
    expect(covered()).toEqual(linesOf("three", "shown"));
    expect(activePanelStop(useUi.getState().panels)).toBe("one");
    act(() => openSteps(({ stop }) => stop.id === "three"));
    await settled();
    expect([tick().checked, tick().indeterminate]).toEqual([true, false]);
    fireEvent.click(tick());
    await settled();
    expect(covered()).toEqual([]);
    expect(tick().checked).toBe(false);
    expect(activePanelStop(useUi.getState().panels)).toBe("three");
  });

  it("goes on to the stop's next file, though the one before has lines left in other stops", async () => {
    show("one");
    act(() => toggleReviewed());
    expect(useUi.getState().path).toBe(WHOLE);
    await settled();
  });

  it("goes on to the next stop, not back to a file with its lines of this one reviewed", async () => {
    seedCoverage({ [SHARED]: { oldLines: [23, 26, 27], newLines: [11, 12, 30, 33] } });
    show("one", { path: WHOLE, panels: stopPanel("one", WHOLE) });
    act(() => toggleReviewed());
    await settled();
    expect(activePanelStop(useUi.getState().panels)).toBe("two");
    expect(useUi.getState().path).toBe(SHARED);
  });
});

describe("getting around in a stop", () => {
  it("goes with n and p over the stop's lines only", async () => {
    show("one");
    const visited: (string | null)[] = [];
    for (let step = 0; step < 8; step++) {
      await act(() => navigateUnreviewed(1));
      visited.push(useUi.getState().focusLine);
    }
    expect(visited).toEqual([
      "RIGHT:11",
      "RIGHT:12",
      "LEFT:23",
      "RIGHT:30",
      "LEFT:26",
      "LEFT:27",
      "RIGHT:33",
      "RIGHT:4",
    ]);
  });

  it("passes by a file whose lines of the stop are reviewed, though others have lines left", async () => {
    seedCoverage({ [SHARED]: { oldLines: [23, 26, 27], newLines: [11, 12, 30, 33] } });
    show("one");
    const visited: [string | null, string | null][] = [];
    for (let step = 0; step < 3; step++) {
      await act(() => navigateUnreviewed(1));
      visited.push([useUi.getState().path, useUi.getState().focusLine]);
    }
    expect(visited).toEqual([
      [WHOLE, "RIGHT:4"],
      [WHOLE, "RIGHT:5"],
      // The stop has no more: on into the next one, at the first line it has left.
      [SHARED, "LEFT:13"],
    ]);
    expect(useUi.getState().panels.panels[0]?.stop).toEqual(atStop("two"));
  });

  it("finds words in the rows it shows, not in those folded away", () => {
    show("one");
    const lines = (): string[] =>
      readFindSources("main").files.flatMap(({ path, hunks }) =>
        path === SHARED
          ? (hunks ?? []).flatMap((hunk) => hunk.lines.map(({ newNumber }) => String(newNumber)))
          : [],
      );
    expect(readFindSources("main").files.map(({ path }) => path)).toEqual([SHARED, WHOLE]);
    expect(lines()).toContain("11");
    expect(lines()).not.toContain("22");
    cleanup();
    // With no table on screen, as for a section far from it.
    expect(lines()).toContain("11");
    expect(lines()).not.toContain("22");
  });

  it("gives a file another height, and another table's rows, in each stop", () => {
    const at = (stop: string): string =>
      sectionId(blockScope("head", "base-sha", "head-sha", stop), SHARED);
    expect(at("one")).not.toBe(at("two"));
    show("one");
    const before = section();
    act(() => useUi.setState({ panels: stopPanel("two") }));
    expect(section()).not.toBe(before);
    expect(reviewModel("main", SHARED)!.hunks.flatMap(({ lines }) => lines)).not.toHaveLength(0);
    expect(stopById(walkFor("shown"), "two")!.files).toHaveLength(1);
  });

  it("shows the source of a file it shares, and a file of its own as it is set", () => {
    const [shared, whole] = ["docs/a.md", "docs/b.md"];
    const walk = makeWalkthrough(
      [
        walkPart("p", [
          walkStop("one", [walkFile(shared, [[4, 4]]), walkFile(whole, [[4, 5]])]),
          walkStop("two", [walkFile(shared, [[5, 5]])]),
        ]),
      ],
      { revs: REVS },
    );
    const key = aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", "shown");
    queryClient.setQueryData(key, walkPayload(walk));
    const files = [makeFile(shared, { additions: 2 }), makeFile(whole, { additions: 2 })];
    seedSession(queryClient, fixtureRef, { ...session, headFiles: files });
    for (const path of [shared, whole]) {
      queryClient.setQueryData(
        diffKey(fixtureRef, "snap-1", "head", path, 3, false),
        diffOf(path, hunksAt(fileRows([" 3", "+2", " 3"]), 3)),
      );
    }
    show("one", { markdownDiffMode: "rendered", path: shared, panels: stopPanel("one", shared) });
    expect(rowsOf(shared)).toEqual(["1", "2", "3", "+4", "~+5", "6", "7", "8"]);
    expect(within(section(shared)).queryByRole("radiogroup")).toBeNull();
    expect(section(whole).querySelector("[data-line-key]")).toBeNull();
    expect(screen.queryAllByText("Reviewed").length).toBeGreaterThan(0);
  });
});

const walkKey = (ws: Ws) =>
  aiWalkthroughKey(fixtureRef, incarnationOf(session), "snap-1", "head", ws);
const diffKeyFor = (path: string, ws: Ws) =>
  diffKey(fixtureRef, "snap-1", "head", path, 3, ws === "hidden");

/** `walkFor("shown")` with the stops' lines of the shared file given anew. */
const walkWith = (lines: Record<string, WalkFile[]>): Walkthrough =>
  makeWalkthrough(
    [
      walkPart(
        "p",
        Object.entries(lines).map(([id, files]) => walkStop(id, files)),
      ),
    ],
    { revs: REVS },
  );

const sectionTick = (path: string): HTMLInputElement =>
  within(section(path)).getByRole<HTMLInputElement>("checkbox", { name: "Reviewed" });

/** Answers the next request whose address has `part` when told to: as told, or as the server would. */
const holdNext = (part: string): ((answer?: Response) => void) => {
  const held = Promise.withResolvers<Response | undefined>();
  const inner = vi.mocked(fetch).getMockImplementation()!;
  let isTaken = false;
  vi.mocked(fetch).mockImplementation((input, init) => {
    if (isTaken || typeof input !== "string" || !input.includes(part)) return inner(input, init);
    isTaken = true;
    return held.promise.then((answer) => answer ?? inner(input, init));
  });
  return held.resolve;
};

const DOC = "src/widget.md";

const blobKeyOf = (rev: string, snapshot = "snap-1") =>
  prBlobQuery(fixtureRef, snapshot, DOC, rev).queryKey;

const blobInfo = (rev: string, size: number) => ({
  owner: "octo",
  repo: "purr",
  rev,
  oid: `blob-${rev}`,
  path: DOC,
  size,
});

/** The text of `DOC` at `rev`, without the lines that are only on the other side. */
const seedBlob = (rev: string, gone: "add" | "del", snapshot?: string): void => {
  const lines = fileRows(RUNS, "shown").flatMap(({ type, text }) => (type === gone ? [] : [text]));
  const content = lines.join("\n");
  const blob: BlobPayload = {
    ...blobInfo(rev, content.length),
    content,
    lines,
    totalLines: lines.length,
    binary: false,
  };
  queryClient.setQueryData(blobKeyOf(rev, snapshot), blob);
};

/** One more file, of the first stop alone and so shown rendered, with the lines of `RUNS`. */
const seedDoc = (): void => {
  const more = makeFile(DOC, { additions: 14, deletions: 4 });
  seedSession(queryClient, fixtureRef, { ...session, headFiles: [...session.headFiles, more] });
  for (const ws of ["shown", "hidden"] as const) {
    const rows = fileRows(RUNS, ws);
    const changed = (type: "add" | "del"): [number, number][] =>
      rows.flatMap((row) => {
        const line = type === "add" ? row.newNumber : row.oldNumber;
        return row.type === type && line !== null ? [[line, line]] : [];
      });
    const doc = walkFile(DOC, changed("add"), changed("del"));
    const walk = makeWalkthrough([walkPart("p", [walkStop("one", [doc])])], { revs: REVS });
    queryClient.setQueryData(walkKey(ws), walkPayload(walk));
    queryClient.setQueryData(
      diffKeyFor(DOC, ws),
      diffOf(DOC, hunksAt(rows, 3), ws === "hidden" ? { whitespace: "hidden" } : {}),
    );
  }
  seedBlob(REVS.left, "add");
  seedBlob(REVS.right, "del");
};

describe("nothing is marked but what is shown now", () => {
  const OLDER = { ...REVS, right: "older-sha" };

  it("goes to a file the filter shows, and marks none that it hides", async () => {
    show("one");
    act(() => setFileFilterQuery("!widget"));
    expect(section()).toBeNull();
    act(() => toggleReviewed());
    await settled();
    expect([writes, asked]).toEqual([[], []]);
    expect(useUi.getState().path).toBe(WHOLE);
    act(() => toggleReviewed());
    await settled();
    expect(asked).toMatchObject([{ path: WHOLE }]);
  });

  it("marks nothing in a stop the filter hides all of", async () => {
    show("one");
    act(() => setFileFilterQuery("!src"));
    act(() => toggleReviewed());
    await settled();
    expect([writes, asked]).toEqual([[], []]);
    expect(useUi.getState().path).toBe(SHARED);
  });

  const byR = (): void => act(() => toggleReviewed());
  const byTick = (): void => {
    fireEvent.click(sectionTick(SHARED));
  };
  const byDocTick = (): void => {
    fireEvent.click(sectionTick(DOC));
  };

  it.each([
    ["the walkthrough", "r", walkKey("shown"), byR],
    ["the walkthrough", "the tick", walkKey("shown"), byTick],
    ["the diff", "r", diffKeyFor(SHARED, "shown"), byR],
    ["the diff", "the tick", diffKeyFor(SHARED, "shown"), byTick],
  ] as const)(
    "keeps the rows and marks nothing while %s of another whitespace setting is read, then marks by %s",
    async (_, __, key, mark) => {
      const answer = queryClient.getQueryData(key);
      queryClient.removeQueries({ queryKey: key, exact: true });
      show("one", { hideWhitespace: true });
      const before = rowsOf();
      act(() => useUi.setState({ hideWhitespace: false }));
      await settled();
      expect(rowsOf()).toEqual(before);
      expect(sectionTick(SHARED).disabled).toBe(true);
      mark();
      for (const tick of hunkTicks()) fireEvent.click(tick);
      await act(() => setRangeReviewed(SHARED, "RIGHT", { start: 1, end: 71 }, true, "main", REVS));
      await settled();
      expect([writes, asked]).toEqual([[], []]);

      act(() => void queryClient.setQueryData(key, answer));
      await waitFor(() => expect(rowsOf()).toContain("+30"));
      mark();
      await settled();
      expect(covered()).toEqual(linesOf("one", "shown"));
      expect(asked).toEqual([{ mode: "shown" }]);
    },
  );

  /** Until what is being read for `queryKey` is there: also before anything is drawn by it. */
  const arrivalOf = async (queryKey: readonly unknown[]): Promise<void> => {
    await queryClient.getQueryCache().find({ queryKey, exact: true })!.promise;
    expect(queryClient.getQueryData(queryKey)).toBeDefined();
  };

  it.each([
    ["r", byR],
    ["the tick", byTick],
  ] as const)(
    "marks nothing by %s while a diff that was refused is read again",
    async (_, mark) => {
      const key = diffKeyFor(SHARED, "shown");
      const answer = queryClient.getQueryData(key);
      queryClient.removeQueries({ queryKey: key, exact: true });
      show("one", { hideWhitespace: true });
      const refuse = holdNext("/diff?");
      act(() => useUi.setState({ hideWhitespace: false }));
      refuse(Response.json({ error: "no" }, { status: 400 }));
      const retry = await within(section()).findByRole("button", { name: "Retry" });
      holdNext("/diff?");
      fireEvent.click(retry);
      await settled();
      // The rows from before have no line 30 to tick, and 23 is still there in them.
      mark();
      await settled();
      expect([writes, asked]).toEqual([[], []]);

      act(() => void queryClient.setQueryData(key, answer));
      await waitFor(() => expect(rowsOf()).toContain("+30"));
      mark();
      await settled();
      expect(covered()).toEqual(linesOf("one", "shown"));
    },
  );

  it.each([
    ["r", byR],
    ["the tick", byDocTick],
  ] as const)(
    "marks nothing by %s in a rendered file whose diff was refused and is read again",
    async (_, mark) => {
      seedDoc();
      const key = diffKeyFor(DOC, "shown");
      const answer = queryClient.getQueryData(key);
      queryClient.removeQueries({ queryKey: key, exact: true });
      show("one", {
        hideWhitespace: true,
        markdownDiffMode: "rendered",
        path: DOC,
        panels: stopPanel("one", DOC),
      });
      const rendered = (): Element | null => section(DOC).querySelector("[data-md-rendered]");
      await waitFor(() => expect(rendered()).not.toBeNull());
      const refuse = holdNext("/diff?");
      act(() => useUi.setState({ hideWhitespace: false }));
      refuse(Response.json({ error: "no" }, { status: 400 }));
      const retry = await within(section(DOC)).findByRole("button", { name: "Retry" });
      holdNext("/diff?");
      fireEvent.click(retry);
      await settled();
      mark();
      await settled();
      expect([writes, asked]).toEqual([[], []]);

      act(() => void queryClient.setQueryData(key, answer));
      await waitFor(() => expect(rendered()).not.toBeNull());
      mark();
      await waitFor(() => expect(asked).toHaveLength(1));
      expect(asked[0]).toMatchObject({ mode: "shown" });
    },
  );

  it("marks nothing by a diff that came just before the setting was changed back", async () => {
    const keys = [diffKeyFor(SHARED, "shown"), diffKeyFor(SHARED, "hidden")] as const;
    const [shown, hidden] = keys.map((key) => queryClient.getQueryData(key));
    for (const queryKey of keys) queryClient.removeQueries({ queryKey, exact: true });
    show("one");
    await settled();
    const answerHidden = holdNext("/diff?");
    act(() => useUi.setState({ hideWhitespace: true }));
    // Nothing is drawn between the two.
    await act(async () => {
      answerHidden(Response.json(hidden));
      await arrivalOf(keys[1]);
      useUi.setState({ hideWhitespace: false });
    });
    await settled();
    byR();
    await settled();
    expect([writes, asked]).toEqual([[], []]);
    act(() => void queryClient.setQueryData(keys[0], shown));
    await waitFor(() => expect(rowsOf()).toContain("+30"));
  });

  it("draws no line by an answer that came just before the setting was changed back", async () => {
    const [shown, hidden] = [walkKey("shown"), walkKey("hidden")].map((key) => {
      const answer = queryClient.getQueryData(key);
      queryClient.removeQueries({ queryKey: key, exact: true });
      return { key, answer };
    });
    queryClient.setQueryData(aiProviderKey(), CLAUDE);
    show("one");
    await settled();
    const answerHidden = holdNext("/ai/walkthrough?ws=hide");
    act(() => useUi.setState({ hideWhitespace: true }));
    await settled();
    // Nothing is drawn between the two.
    await act(async () => {
      answerHidden(Response.json(hidden!.answer));
      await arrivalOf(hidden!.key);
      useUi.setState({ hideWhitespace: false });
    });
    await settled();
    expect(document.querySelectorAll("tr[data-elsewhere], [data-right-key]")).toHaveLength(0);
    act(() => void queryClient.setQueryData(shown!.key, shown!.answer));
    await waitFor(() => expect(rowsOf()).toContain("+30"));
  });

  /** Leaves the first stop, and comes back to it once white space counts and that is not read. */
  const comesBack = {
    "at once": async (): Promise<void> => {
      act(() => useUi.setState({ hideWhitespace: false }));
      act(() => setActivePanelLocation(SHARED, "", atStop("one")));
    },
    "by a second try": async (): Promise<void> => {
      queryClient.setQueryData(aiProviderKey(), CLAUDE);
      const refuse = holdNext("/ai/walkthrough");
      act(() => useUi.setState({ hideWhitespace: false }));
      refuse(Response.json({ error: "no" }, { status: 400 }));
      await settled();
      act(() => setActivePanelLocation(SHARED, "", atStop("one")));
      fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    },
    "from a commit": async (): Promise<void> => {
      act(() => setActivePanelLocation(SHARED, "", atStop("one")));
      act(() => switchScope("c1oid0000000000"));
      act(() => useUi.setState({ hideWhitespace: false }));
      await settled();
      act(() => {
        switchScope("head");
        setActivePanelLocation(SHARED, "", atStop("one"));
      });
    },
  };

  it.each(Object.entries(comesBack))(
    "draws no line of a stop come back to %s by a walkthrough of another setting",
    async (_, comeBack) => {
      const key = walkKey("shown");
      const answer = queryClient.getQueryData(key);
      queryClient.removeQueries({ queryKey: key, exact: true });
      show("one", { hideWhitespace: true });
      act(() => setActivePanelLocation(SHARED, ""));
      await comeBack();
      await settled();
      // Line 30 is this stop's own once white space counts, and in none by the one from before.
      expect(document.querySelectorAll("tr[data-elsewhere], [data-right-key]")).toHaveLength(0);
      act(() => void queryClient.setQueryData(key, answer));
      await waitFor(() => expect(rowsOf()).toContain("+30"));
    },
  );

  it("ticks no file by a walkthrough of another setting", async () => {
    queryClient.removeQueries({ queryKey: walkKey("shown"), exact: true });
    show("one", { hideWhitespace: true, path: WHOLE, panels: stopPanel("one", WHOLE) });
    expect(sectionTick(WHOLE).disabled).toBe(false);
    act(() => useUi.setState({ hideWhitespace: false }));
    await settled();
    for (const path of [SHARED, WHOLE]) {
      expect(sectionTick(path).disabled).toBe(true);
      fireEvent.click(sectionTick(path));
    }
    act(() => toggleReviewed());
    await settled();
    expect([writes, asked]).toEqual([[], []]);
  });

  /** Of the part in the list: the stop on the page is in it, with others that are not. */
  const byPart = (): void => {
    const view = walkViewNow()!;
    act(() => void setItemsReviewed(view, itemsOf(view.steps), true));
  };

  it.each([
    ["r", "are read", byR],
    ["the tick", "are read", byTick],
    ["the tick of the part", "are read", byPart],
    ["r", "could not be read", byR],
    ["the tick", "could not be read", byTick],
    ["the tick of the part", "could not be read", byPart],
  ])("marks nothing by %s after a push while its rows %s", async (_, how, mark) => {
    const isFailing = how === "could not be read";
    const inner = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) =>
      isFailing && typeof input === "string" && /\/diff\?/.test(input)
        ? Promise.resolve(Response.json({ error: "git failed" }, { status: 400 }))
        : inner(input, init),
    );
    show("one");
    expect(rowsOf()).toContain("+11");
    const revs = { left: REVS.left, right: "head-2" };
    const pushed = makeSession({ ...session, snapshotId: "snap-2", head: revs.right });
    act(() => {
      queryClient.setQueryData(
        aiWalkthroughKey(fixtureRef, incarnationOf(pushed), "snap-2", "head", "shown"),
        walkPayload({ ...walkFor("shown"), revs }),
      );
      queryClient.setQueryData(marksKey(fixtureRef, "snap-2", "head", "shown"), {
        ...NO_MARKS,
        head: revs.right,
      });
      seedSession(queryClient, fixtureRef, pushed);
    });
    await settled();
    expect(shownStop()?.walk.revs).toEqual(revs);
    expect(rowsOf()).toEqual([]);
    if (isFailing) await within(section()).findByRole("button", { name: "Retry" });
    expect(sectionTick(SHARED).disabled).toBe(true);
    const { scope, walk, steps } = walkViewNow()!;
    const skipped = [steps[0]!.id];
    act(() => patchWalk(scope, walk.conversation, { skipped }));
    mark();
    await settled();
    expect([writes, asked]).toEqual([[], []]);
    // The reader is where they were, with what they passed over.
    expect(useUi.getState().path).toBe(SHARED);
    expect(shownStop()?.stop.id).toBe("one");
    expect(walkSpotNow(walkViewNow()!).state.skipped).toEqual(skipped);

    const hunks = hunksAt(fileRows(RUNS, "shown"), 3);
    act(
      () =>
        void queryClient.setQueryData(diffKey(fixtureRef, "snap-2", "head", SHARED, 3, false), {
          ...diffOf(SHARED, hunks),
          revs,
        }),
    );
    await waitFor(() => expect(rowsOf()).toContain("+11"));
    expect(sectionTick(SHARED).disabled).toBe(false);
  });

  it.each([
    ["r", "is read", byR],
    ["the tick", "is read", byDocTick],
    ["r", "could not be read", byR],
    ["the tick", "could not be read", byDocTick],
    ["r", "is too large", byR],
    ["the tick", "is too large", byDocTick],
  ])(
    "marks nothing by %s after a push while the text of a rendered file %s",
    async (_, how, mark) => {
      seedDoc();
      show("one", { markdownDiffMode: "rendered", path: DOC, panels: stopPanel("one", DOC) });
      const rendered = (): Element | null => section(DOC).querySelector("[data-md-rendered]");
      await waitFor(() => expect(rendered()).not.toBeNull());
      const revs = { left: REVS.left, right: "head-2" };
      const old = queryClient.getQueryData<SessionPayload>(sessionKey(fixtureRef))!;
      const pushed = makeSession({ ...old, snapshotId: "snap-2", head: revs.right });
      const answer = holdNext(`rev=${revs.right}`);
      act(() => {
        const { walkthrough } = queryClient.getQueryData<WalkthroughPayload>(walkKey("shown"))!;
        queryClient.setQueryData(
          aiWalkthroughKey(fixtureRef, incarnationOf(pushed), "snap-2", "head", "shown"),
          walkPayload({ ...walkthrough!, revs }),
        );
        const newMarks = { ...NO_MARKS, head: revs.right };
        queryClient.setQueryData(marksKey(fixtureRef, "snap-2", "head", "shown"), newMarks);
        seedBlob(REVS.left, "add", "snap-2");
        const diff = queryClient.getQueryData<DiffResponse>(diffKeyFor(DOC, "shown"))!;
        const key = diffKey(fixtureRef, "snap-2", "head", DOC, 3, false);
        queryClient.setQueryData(key, { ...diff, revs });
        seedSession(queryClient, fixtureRef, pushed);
      });
      await settled();
      if (how === "could not be read") {
        answer(Response.json({ error: "git failed" }, { status: 400 }));
        await within(section(DOC)).findByRole("button", { name: "Retry" });
      }
      if (how === "is too large") {
        answer(Response.json({ ...blobInfo(revs.right, 6_000_000), tooLarge: true }));
        await within(section(DOC)).findByText(/^Too large to render here/);
      }
      expect(rendered()).toBeNull();
      expect(sectionTick(DOC).disabled).toBe(true);
      mark();
      await settled();
      expect([writes, asked]).toEqual([[], []]);

      act(() => seedBlob(revs.right, "del", "snap-2"));
      await waitFor(() => expect(rendered()).not.toBeNull());
      expect(sectionTick(DOC).disabled).toBe(false);
    },
  );

  it("lets a rendered file be marked before its first text is there, also by a second try", async () => {
    seedDoc();
    queryClient.removeQueries({ queryKey: blobKeyOf(REVS.right), exact: true });
    const refuse = holdNext(`rev=${REVS.right}`);
    show("one", { markdownDiffMode: "rendered", path: DOC, panels: stopPanel("one", DOC) });
    await settled();
    expect(sectionTick(DOC).disabled).toBe(false);
    refuse(Response.json({ error: "no" }, { status: 400 }));
    const retry = await within(section(DOC)).findByRole("button", { name: "Retry" });
    expect(sectionTick(DOC).disabled).toBe(false);
    holdNext(`rev=${REVS.right}`);
    fireEvent.click(retry);
    await settled();
    expect(sectionTick(DOC).disabled).toBe(false);
  });

  it("marks a file that is folded away, whose rows nobody waits for", async () => {
    show("one");
    fireEvent.click(within(section()).getByRole("button", { name: `Collapse ${SHARED}` }));
    expect(sectionTick(SHARED).disabled).toBe(false);
    byTick();
    await settled();
    expect(covered()).toEqual(linesOf("one", "shown"));
  });

  it("ticks no file by a walkthrough of an older version", async () => {
    queryClient.setQueryData(walkKey("shown"), walkPayload({ ...walkFor("shown"), revs: OLDER }));
    show("one", { path: WHOLE, panels: stopPanel("one", WHOLE) });
    expect(sectionTick(WHOLE).disabled).toBe(true);
    fireEvent.click(sectionTick(WHOLE));
    act(() => toggleReviewed());
    await settled();
    expect([writes, asked]).toEqual([[], []]);
  });

  it("sends a write that waited for the whitespace setting it was made in", async () => {
    show("three", { hideWhitespace: true });
    const answer = holdNext("/marks/batch");
    fireEvent.click(hunkTicks()[0]!);
    await settled();
    act(() => useUi.setState({ panels: stopPanel("one") }));
    act(() => toggleReviewed());
    act(() => toggleReviewed());
    act(() => useUi.setState({ hideWhitespace: false }));
    answer();
    await waitFor(() => expect(asked).toHaveLength(3));
    expect(asked.map(({ mode }) => mode)).toEqual(["hidden", "hidden", "hidden"]);
    expect(writes[1]).toContainEqual({ path: SHARED, side: "RIGHT", start: 28, end: 33, on: true });
  });
});

describe("a mark in a stop, and what else has the same edit", () => {
  const lookedFor = (): boolean =>
    vi
      .mocked(fetch)
      .mock.calls.some(([url]) => typeof url === "string" && url.includes("/same-edits"));

  it.each([
    ["a hunk is marked", SHARED, () => fireEvent.click(hunkTicks()[0]!)],
    ["the file is", WHOLE, () => act(() => toggleReviewed())],
  ])("looks for nothing in other stops when %s", async (_, path, mark) => {
    show("one", { path, panels: stopPanel("one", path) });
    mark();
    await waitFor(() => expect([...writes, ...asked]).not.toEqual([]));
    await settled();
    expect(useUi.getState().sameEdits).toEqual({ newest: null, offer: null });
    expect(lookedFor()).toBe(false);
  });
});

describe("a file check that something still blocks", () => {
  const blocked = (): Response =>
    Response.json({
      path: WHOLE,
      reviewed: true,
      headChanged: false,
      base: REVS.left,
      head: REVS.right,
      coverage: {},
      files: [],
      views: [],
      summary: { ...session.summary, changedSinceReview: [] },
      syncPaths: [],
      transactionId: "tx1",
      blocked: [WHOLE],
      removedLines: 0,
      at: 1,
      committed: 1,
      epoch: 1,
      undoTop: null,
      identities: {},
      mode: "shown",
    });

  it.each([
    // The mark went on to the next stop.
    [
      "comes back to it",
      () => useUi.setState({ panels: stopPanel("one", WHOLE), path: WHOLE }),
      { stop: atStop("one"), panelId: "main" },
    ],
    ["is at another stop", () => {}, null],
    [
      "is at the stop of another walkthrough with that name",
      () => {
        const { panels, active } = stopPanel("one", WHOLE);
        const at = { ...panels[0]!, stop: atStop("one", "c2") };
        useUi.setState({ panels: { active, panels: [at] }, path: WHOLE });
      },
      null,
    ],
    ["goes to the files", () => setActivePanelLocation(SHARED, ""), null],
    ["goes to a commit", () => switchScope("c1oid0000000000"), null],
  ])("opens the notice for its stop, when the reader %s", async (_, leave, from) => {
    show("one", { path: WHOLE, panels: stopPanel("one", WHOLE) });
    const answer = holdNext("/reviewed");
    act(() => toggleReviewed());
    await settled();
    act(leave);
    await act(async () => answer(blocked()));
    await waitFor(() => expect(useUi.getState().toast?.action?.label).toBe("Undo"));
    const notice = useUi.getState().sinceNotice;
    expect(notice === null ? null : notice.from).toEqual(from);
  });

  it("opens no notice for a stop that is marked from another one", async () => {
    show("two");
    const answer = holdNext("/reviewed");
    const [one] = walkViewNow()!.walk.parts[0]!.stops;
    act(() => {
      setItemsReviewed(walkViewNow()!, [{ stop: one!, paths: [WHOLE] }], true);
    });
    await settled();
    await act(async () => answer(blocked()));
    await waitFor(() => expect(useUi.getState().toast?.action?.label).toBe("Undo"));
    expect(useUi.getState().sinceNotice).toBeNull();
  });
});

describe("a file that became another kind", () => {
  beforeEach(() => {
    const [one, two, three] = walkFor("shown").parts[0]!.stops;
    const link = { ...one!.files[1]!, isLineless: true as const };
    queryClient.setQueryData(
      walkKey("shown"),
      walkPayload(walkWith({ one: [one!.files[0]!, link], two: two!.files, three: three!.files })),
    );
    seedCoverage({ [WHOLE]: { newLines: [4, 5], oldLines: [] } });
  });

  it.each([
    ["r", () => act(() => toggleReviewed())],
    ["the tick", () => void fireEvent.click(sectionTick(WHOLE))],
  ])("is not reviewed with its lines alone, and is marked by %s", async (_, mark) => {
    show("one", { path: WHOLE, panels: stopPanel("one", WHOLE) });
    expect(sectionTick(WHOLE).checked).toBe(false);
    expect(sectionTick(WHOLE).indeterminate).toBe(true);
    mark();
    await settled();
    expect(asked).toMatchObject([{ path: WHOLE, reviewed: true }]);
    expect(writes).toEqual([]);
  });
});

describe.each([
  ["a part of a file", "Marked widget.ts reviewed", () => toggleReviewed()],
  [
    "a part of a file with a whole one",
    "Marked 2 files reviewed",
    () => {
      const view = walkViewNow()!;
      setItemsReviewed(view, itemsOf(view.steps.filter(({ stop }) => stop.id === "one")), true);
    },
  ],
])("the Undo offered for %s", (_, text, mark) => {
  const press = async (): Promise<(answer?: Response) => void> => {
    show("one");
    const answer = holdNext("/marks/batch");
    act(() => void mark());
    await settled();
    return answer;
  };
  const toastText = (): string | undefined => useUi.getState().toast?.message;

  it("comes with the answer", async () => {
    const answer = await press();
    expect(toastText()).toBeUndefined();
    answer();
    await waitFor(() => expect(toastText()).toBe(text));
  });

  it("is not offered in the tab of another PR", async () => {
    const answer = await press();
    act(() => openTab(testRef(3, { repoPath: "octo/widgets" })));
    answer();
    await waitFor(() => expect(writes).toHaveLength(1));
    await settled();
    expect(toastText()).toBeUndefined();
  });

  it("is not offered for an answer about versions the PR has left", async () => {
    const answer = await press();
    const body = { ...NO_MARKS, transactionId: "tx1", files: [], views: [], snapshotId: "snap-2" };
    answer(Response.json(body));
    await waitFor(() => expect(pendingFor(fixtureRef)).toEqual([]));
    await settled();
    expect(toastText()).toBeUndefined();
  });

  it("does not take the place of a newer one", async () => {
    const answer = await press();
    act(
      () =>
        void offerClientUndoToast({
          prKey: fixtureRef.locator,
          text: "Newer",
          token: bumpUndoIntentToken(),
          run: () => Promise.resolve(),
        }),
    );
    answer();
    await waitFor(() => expect(writes).toHaveLength(1));
    await settled();
    expect(toastText()).toBe("Newer");
  });
});

describe("a comparison of moved lines opened from a stop", () => {
  const at = (path: string, startLine: number, endLine: number) => ({ path, startLine, endLine });
  const copy = (id: string, target: CodeMove["target"]): CodeMove => ({
    id,
    kind: "exact",
    source: at(SHARED, 26, 27),
    target,
    groupId: "g",
    groupSize: 2,
    groupRole: "source",
  });

  const open = (moves: CodeMove[], isInStop = true): void => {
    const [move] = moves;
    queryClient.setQueryData(movesKey(fixtureRef, "snap-1", "head"), {
      base: REVS.left,
      head: REVS.right,
      moves,
      limited: false,
      complete: true,
      skippedFiles: 0,
    });
    const { left, right } = REVS;
    queryClient.setQueryData(
      moveComparisonKey(fixtureRef, "snap-1", move!.id, "head", left, right),
      { base: left, head: right, move, sourceLines: ["a", "b"], targetLines: ["a", "b"] },
    );
    resetUi({
      pr: fixtureRef,
      scope: "head",
      booted: true,
      routeSettled: true,
      dir: "",
      path: SHARED,
      panels: isInStop
        ? stopPanel("one")
        : { active: "main", panels: [{ id: "main", path: SHARED, dir: null }] },
    });
    const walk = queryClient.getQueryData<WalkthroughPayload>(walkKey("shown"))!.walkthrough!;
    const stop: DocumentStop = { walk, stop: stopById(walk, "one")!, ws: "shown", isCurrent: true };
    render(
      <QueryClientProvider client={queryClient}>
        <WalkProvider>
          <WalkStopContext.Provider value={isInStop ? stop : null}>
            <MoveComparison
              move={move}
              expectedBase={left}
              expectedHead={right}
              onClose={() => {}}
            />
          </WalkStopContext.Provider>
        </WalkProvider>
      </QueryClientProvider>,
    );
  };

  const allTick = (): HTMLInputElement => screen.getByRole<HTMLInputElement>("checkbox");
  const lineTicks = (): number =>
    screen.queryAllByRole("button", { name: /line reviewed/i }).length;

  it("marks no copy that is in another stop", async () => {
    open([copy("m1", at(WHOLE, 4, 5)), copy("m2", at(SHARED, 21, 22))]);
    expect(allTick().disabled).toBe(true);
    fireEvent.click(allTick());
    await settled();
    expect(writes).toEqual([]);
    // Each of the two places it shows is the stop's.
    expect(lineTicks()).toBe(4);
  });

  it("marks no copy that the filter hides", async () => {
    open([copy("m1", at(SHARED, 11, 12)), copy("m2", at(WHOLE, 4, 5))]);
    expect(allTick().disabled).toBe(false);
    act(() => setFileFilterQuery("!other"));
    fireEvent.click(allTick());
    await settled();
    expect(writes).toEqual([]);
  });

  it("has no control for a place that is another stop's in part", async () => {
    open([{ ...copy("m1", at(SHARED, 12, 15)), groupId: undefined }]);
    expect(allTick().disabled).toBe(true);
    expect(lineTicks()).toBe(2);
  });

  it("marks what is all of the stop, and anything outside of one", async () => {
    open([copy("m1", at(WHOLE, 4, 5)), copy("m2", at(SHARED, 11, 12))]);
    fireEvent.click(allTick());
    await settled();
    expect(writes).toHaveLength(1);
    cleanup();
    open([copy("m1", at(WHOLE, 4, 5)), copy("m2", at(SHARED, 21, 22))], false);
    expect(allTick().disabled).toBe(false);
    fireEvent.click(allTick());
    await settled();
    expect(writes[1]).toContainEqual({ path: SHARED, side: "RIGHT", start: 21, end: 22, on: true });
  });
});

describe("when the walkthrough comes to say something else", () => {
  /** Stop two has what was stop one's first change. */
  const moved = walkWith({
    one: [
      walkFile(
        SHARED,
        [
          [30, 30],
          [33, 33],
        ],
        [
          [23, 23],
          [26, 27],
        ],
      ),
      walkFile(WHOLE, [[4, 5]]),
    ],
    two: [
      walkFile(
        SHARED,
        [
          [11, 12],
          [15, 15],
          [21, 24],
        ],
        [[13, 13]],
      ),
    ],
    three: [walkFile(SHARED, [[27, 27]])],
  });

  it.each([
    ["n", 1, null, SHARED, "LEFT:23"],
    // The first change of its stop: on to the last one there is, of the last stop.
    ["p", -1, "LEFT:23", SHARED, "RIGHT:27"],
  ] as const)("%s goes by the lines that the stops have now", async (_, by, from, path, line) => {
    show("one");
    if (from !== null) {
      const target = { kind: "line" as const, key: from };
      act(() =>
        useUi.setState({ navCursor: { scope: "head", panelId: "main", path: SHARED, target } }),
      );
    }
    const key = diffKeyFor(SHARED, "shown");
    const diff = queryClient.getQueryData(key);
    await act(() => queryClient.invalidateQueries({ queryKey: key, refetchType: "none" }));
    const answer = holdNext("/diff?");
    let going: Promise<void> | undefined;
    act(() => {
      going = navigateUnreviewed(by);
    });
    await settled();
    expect(useUi.getState().focusLine).toBeNull();
    act(() => void queryClient.setQueryData(walkKey("shown"), walkPayload(moved)));
    answer(Response.json(diff));
    await act(() => going!);
    expect([useUi.getState().path, useUi.getState().focusLine]).toEqual([path, line]);
  });

  it("n does not say that all is reviewed while the walkthrough is read", async () => {
    show("one");
    act(() => queryClient.removeQueries({ queryKey: walkKey("shown"), exact: true }));
    await act(() => navigateUnreviewed(1));
    expect(useUi.getState().toast?.message).toMatch(/^Couldn't load/);
  });

  const lines = (path = SHARED): (number | null)[] =>
    readFindSources("main").files.flatMap((file) =>
      file.path === path
        ? (file.hunks ?? []).flatMap((hunk) => hunk.lines.map(({ newNumber }) => newNumber))
        : [],
    );

  it("find has no row of a stop whose lines are of another version", () => {
    const older = { ...walkFor("shown"), revs: { ...REVS, right: "older-sha" } };
    queryClient.setQueryData(walkKey("shown"), walkPayload(older));
    show("one");
    expect(rowsOf()).toEqual([]);
    expect([...lines(), ...lines(WHOLE)]).toEqual([]);
    for (const line of [11, 22]) {
      const target = { section: SHARED, side: "RIGHT" as const, line, start: 0 };
      expect(matchExists(readFindSources("main"), target, "const")).toBe(false);
    }
  });

  it("find reads a stop's own rows, not those still mounted of the one before", () => {
    show("one");
    act(() => {
      useUi.setState({ panels: stopPanel("two") });
      expect(lines()).toContain(22);
    });
  });

  it("find looks again when the walkthrough comes, also for files that are not on screen", () => {
    show("one");
    cleanup();
    const onChange = vi.fn();
    const stop = appFindEnv("main").watch(onChange);
    expect(lines()).toContain(11);
    queryClient.setQueryData(walkKey("shown"), walkPayload(moved));
    expect(onChange).toHaveBeenCalled();
    expect(lines()).not.toContain(11);
    stop();
  });
});

describe("going from one stop to another in the same file", () => {
  const select = (from: number, to: number): void => {
    act(() => {
      beginLineSelection(SHARED, "RIGHT", from, false, "main", REVS);
      dragLineSelection(SHARED, "RIGHT", to, REVS);
    });
  };

  it("leaves the selected lines behind, and keeps what was written on one", async () => {
    show("one");
    select(11, 33);
    const draft = lineDraftKey(SHARED, "RIGHT", 12);
    act(() => saveDraft(draft, "not sent yet"));
    fireEvent.click(within(section()).getAllByRole("button", { name: "stop 2" })[0]!);
    await settled();
    expect(useUi.getState().focusLine).toBe("LEFT:13");
    expect(useUi.getState().lineSelection).toBeNull();
    expect(useUi.getState().drafts[draft]).toBe("not sent yet");
    await act(() => toggleCurrentHunkReviewed());
    expect(covered()).toEqual(linesOf("two", "shown"));
  });

  it.each([
    ["by the panel", () => useUi.setState({ panels: stopPanel("two") })],
    ["by a link", () => setActivePanelLocation(SHARED, "", atStop("two"))],
  ])("marks nothing by a drag that began in the stop before, left %s", async (_, leave) => {
    show("one");
    act(() =>
      startGutterDrag("mark", true, null, null, { path: SHARED, panelId: "main", pinned: REVS }),
    );
    select(11, 33);
    markGutterDragMoved();
    act(leave);
    act(() => dragLineSelection(SHARED, "RIGHT", 24, REVS));
    fireEvent.mouseUp(window, { button: 0 });
    await settled();
    expect(writes).toEqual([]);
    expect(useUi.getState().lineSelection).toBeNull();
  });

  /** Stop one with lines 21 to 24 too, which were the second stop's. */
  const wider = (): Walkthrough => {
    const [one, , three] = walkFor("shown").parts[0]!.stops;
    const shared = walkFile(
      SHARED,
      [
        [11, 12],
        [21, 24],
        [30, 30],
        [33, 33],
      ],
      [
        [23, 23],
        [26, 27],
      ],
    );
    return walkWith({
      one: [shared, one!.files[1]!],
      two: [walkFile(SHARED, [[15, 15]], [[13, 13]])],
      three: three!.files,
    });
  };

  it.each<[what: string, ws: Ws, change: () => void, row: string]>([
    ["the whitespace setting", "hidden", () => useUi.setState({ hideWhitespace: false }), "+30"],
    [
      "whose lines they are",
      "shown",
      () => void queryClient.setQueryData(walkKey("shown"), walkPayload(wider())),
      "+22",
    ],
  ])("marks nothing by a drag when %s changes under it", async (_, ws, change, row) => {
    show("one", { hideWhitespace: ws === "hidden" });
    act(() =>
      startGutterDrag("mark", true, null, null, { path: SHARED, panelId: "main", pinned: REVS }),
    );
    select(11, 33);
    markGutterDragMoved();
    act(() => change());
    await waitFor(() => expect(rowsOf()).toContain(row));
    fireEvent.mouseUp(window, { button: 0 });
    await settled();
    expect(writes).toEqual([]);
    expect(useUi.getState().lineSelection).toBeNull();
  });

  it("goes on with a drag for a comment when the walkthrough comes anew", async () => {
    show("one");
    act(() =>
      startGutterDrag("comment", true, null, null, { path: SHARED, panelId: "main", pinned: REVS }),
    );
    select(11, 12);
    markGutterDragMoved();
    act(() => void queryClient.setQueryData(walkKey("shown"), walkPayload(wider())));
    await waitFor(() => expect(rowsOf()).toContain("+22"));
    fireEvent.mouseUp(window, { button: 0 });
    expect(useUi.getState().composer).toMatchObject({ path: SHARED, side: "RIGHT", line: 12 });
  });

  it("shows the file there, though it was collapsed here", () => {
    show("one");
    fireEvent.click(within(section()).getByRole("button", { name: `Collapse ${SHARED}` }));
    expect(rowsOf()).toEqual([]);
    act(() => useUi.setState({ panels: stopPanel("two") }));
    expect(rowsOf()).toContain("+22");
    expect(readFindSources("main").files.map(({ eligibility }) => eligibility)).toEqual(["loaded"]);
  });
});

describe("the hunk that Shift+R marks", () => {
  beforeEach(() => {
    const three = [walkFile(SHARED, [[54, 56]])];
    const { stops } = walkFor("shown").parts[0]!;
    const walk = walkWith({
      one: stops[0]!.files,
      two: [
        walkFile(
          SHARED,
          [
            [15, 15],
            [21, 24],
            [27, 27],
          ],
          [[13, 13]],
        ),
      ],
      three,
    });
    queryClient.setQueryData(walkKey("shown"), walkPayload(walk));
  });

  it("is the first with a line of the stop, past what Show opened before it", async () => {
    show("three");
    fireEvent.click(within(section()).getByRole("button", { name: /^Show/ }));
    expect(rowsOf()).toContain("~+22");
    expect(useUi.getState().focusLine).toBeNull();
    await act(() => toggleCurrentHunkReviewed());
    expect(covered()).toEqual(["RIGHT:54", "RIGHT:55", "RIGHT:56"]);
  });

  it("is none for a line of another stop", async () => {
    show("three", { focusLine: "RIGHT:22" });
    fireEvent.click(within(section()).getByRole("button", { name: /^Show/ }));
    await act(() => toggleCurrentHunkReviewed());
    expect(writes).toEqual([]);
  });
});

describe("the menu of changed symbols in a stop", () => {
  const symbol = (name: string, startLine: number, endLine: number): OutlineSymbol => ({
    id: `${String(startLine)}:function:${name}`,
    kind: "function",
    name,
    startLine,
    endLine,
    headerEndLine: startLine,
    children: [],
  });
  const changedIn = (
    { name, startLine }: OutlineSymbol,
    changedOld: [number, number][],
    changedNew: [number, number][],
  ): ChangedSymbol => ({
    path: [{ kind: "function", name, side: "RIGHT", startLine }],
    status: "modified",
    additions: 0,
    deletions: 0,
    changedOld,
    changedNew,
  });
  const [first, last] = [symbol("first", 10, 26), symbol("last", 50, 60)];

  const openMenu = (stop: string): HTMLElement => {
    const newOutline = { blob: "new", language: "typescript", symbols: [first, last] };
    queryClient.setQueryData(symbolsQuery(fixtureRef, "snap-1", "head", SHARED, "shown").queryKey, {
      oldOutline: null,
      newOutline,
      changed: [
        changedIn(
          first,
          [[13, 13]],
          [
            [11, 12],
            [15, 15],
            [21, 24],
          ],
        ),
        changedIn(last, [], [[54, 56]]),
      ],
      formattingOnlyRuns: [],
    });
    resetUi({
      pr: fixtureRef,
      scope: "head",
      booted: true,
      routeSettled: true,
      dir: "",
      path: SHARED,
      panels: stopPanel(stop),
    });
    render(
      <QueryClientProvider client={queryClient}>
        <WalkProvider>
          <JumpBar />
        </WalkProvider>
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Changed symbols" }));
    return screen.getByRole("listbox", { name: "Changed symbols" });
  };

  it("counts the stop's lines, and goes to the first of them", async () => {
    const [row, ...others] = within(openMenu("two")).getAllByRole("option", { name: /first|last/ });
    expect(others).toEqual([]);
    expect(row!.textContent).toContain("6 left");
    fireEvent.click(row!);
    await settled();
    expect(useUi.getState().focusLine).toBe("RIGHT:15");
  });

  it("has nothing left once the stop's lines are reviewed, whatever is left in others", () => {
    seedCoverage({ [SHARED]: { oldLines: [], newLines: [11, 12] } });
    const row = within(openMenu("one")).getByRole("option", { name: /first/ });
    expect(row.textContent).not.toContain("left");
  });
});

describe("what changed since a review, opened from a stop", () => {
  const SINCE = "since:aaaa11";
  const added = (line: number): DiffHunk => ({
    header: "@@",
    oldStart: line,
    newStart: line,
    lines: [{ type: "add", oldNumber: null, newNumber: line, text: `added ${String(line)}` }],
  });
  const removed: DiffHunk = {
    header: "@@",
    oldStart: 40,
    newStart: 40,
    lines: [{ type: "del", oldNumber: 40, newNumber: null, text: "removed" }],
  };

  /** Stop one beside the notice; `target` is where lines that were reviewed have moved to. */
  const showNotice = (
    target: [number, number],
    hunks: DiffHunk[] = [added(11), added(21), removed],
  ): void => {
    const rows = [
      { side: "RIGHT" as const, start: 11, end: 13 },
      { side: "RIGHT" as const, start: 21, end: 21 },
      { side: "LEFT" as const, start: 40, end: 40 },
    ];
    const group = { since: SINCE, path: SHARED, viewPath: SHARED, rows, viewRows: rows };
    const entry: ChangedSinceReviewEntry = {
      path: SHARED,
      headPath: SHARED,
      renamedFrom: "src/old.ts",
      status: "changed",
      lines: 3,
      groups: [group],
    };
    const [startLine, endLine] = target;
    const witness: MovedSinceReview = {
      id: "w1",
      reviewedAt: "aaaa11",
      comparison: { base: "aaaa11", head: REVS.right },
      source: { path: SHARED, startLine: 40, endLine: 40 },
      reviewed: [[40, 40]],
      target: { path: SHARED, startLine, endLine },
      changed: [target],
      allChanges: { base: REVS.left, head: REVS.right },
      anchorLine: startLine,
    };
    const [shared, ...others] = session.headFiles;
    seedSession(queryClient, fixtureRef, {
      ...session,
      headFiles: [{ ...shared!, coverage: { covered: 0, total: 18, outstanding: 3 } }, ...others],
      summary: {
        ...session.summary,
        changedSinceReview: [entry, { ...entry, path: "x", headPath: "x" }],
      },
    });
    queryClient.setQueryData(movedSinceReviewKey(fixtureRef, "snap-1"), {
      moves: [witness],
      pending: false,
      incomplete: false,
    });
    queryClient.setQueryData(movedSinceReviewComparisonKey(fixtureRef, "snap-1", "w1"), {
      base: "aaaa11",
      head: REVS.right,
      move: { id: "w1", kind: "exact", source: witness.source, target: witness.target },
      sourceLines: ["a"],
      targetLines: ["a", "b"],
    });
    queryClient.setQueryData(diffKey(fixtureRef, "snap-1", SINCE, SHARED, SNIPPET_CONTEXT, false), {
      ...diffOf(SHARED, hunks),
      revs: { left: "aaaa11", right: REVS.right },
    });
    show("one");
    render(
      <QueryClientProvider client={queryClient}>
        <WalkProvider>
          <ChangedSinceNotice />
        </WalkProvider>
      </QueryClientProvider>,
    );
  };

  const fromHeader = (): HTMLElement => {
    fireEvent.click(within(section()).getByRole("button", { name: /changed since your review/ }));
    return screen.getByRole("dialog", { name: "Changed since your review" });
  };
  const fromToolbar = (): HTMLElement => {
    fireEvent.click(screen.getByRole("button", { name: "2 changed since review" }));
    return screen.getByRole("dialog", { name: "Changed since your review" });
  };
  const compare = (notice: HTMLElement): HTMLInputElement => {
    fireEvent.click(within(notice).getAllByRole("button", { name: "Compare" })[0]!);
    return within(screen.getByRole("dialog", { name: "Code Move Comparison" })).getByRole(
      "checkbox",
    );
  };
  const markButtons = (notice: HTMLElement): HTMLButtonElement[] =>
    within(within(notice).getAllByRole("listitem")[0]!).getAllByRole<HTMLButtonElement>("button", {
      name: "Mark reviewed",
    });

  it("marks no new place that is another stop's", async () => {
    showNotice([21, 22]);
    const tick = compare(fromHeader());
    expect(tick.disabled).toBe(true);
    fireEvent.click(tick);
    await settled();
    expect(writes).toEqual([]);
  });

  it("marks a new place that is the stop's", async () => {
    showNotice([11, 12]);
    fireEvent.click(compare(fromHeader()));
    await settled();
    expect(writes).toEqual([[{ path: SHARED, side: "RIGHT", start: 11, end: 12, on: true }]]);
  });

  it("marks only the changes that are all the stop's", async () => {
    showNotice([11, 12]);
    // A rename is of the whole file, the second line is another stop's, and a removed one is none's.
    const buttons = markButtons(fromHeader());
    expect(buttons.map(({ disabled }) => disabled)).toEqual([true, false, true, true]);
    for (const button of buttons) fireEvent.click(button);
    await settled();
    expect(writes).toEqual([[{ path: SHARED, side: "RIGHT", start: 11, end: 11, on: true }]]);
  });

  it("keeps to the stop when every file is shown", () => {
    showNotice([11, 12]);
    const notice = fromHeader();
    fireEvent.click(within(notice).getByRole("button", { name: "Show all 2" }));
    expect(markButtons(notice).map(({ disabled }) => disabled)).toEqual([true, false, true, true]);
  });

  it("closes when its panel leaves the stop", async () => {
    showNotice([21, 22]);
    compare(fromHeader());
    act(() => useUi.setState({ panels: stopPanel("two") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("does not open a comparison again when the reader comes back to the stop", async () => {
    showNotice([21, 22]);
    compare(fromHeader());
    act(() => useUi.setState({ panels: stopPanel("two") }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => useUi.setState({ panels: stopPanel("one") }));
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not open a comparison again when the reader comes back to the PR", async () => {
    showNotice([21, 22]);
    compare(fromHeader());
    act(() => useUi.setState({ pr: testRef(8) }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => useUi.setState({ pr: fixtureRef }));
    await settled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not mark a line put back as it was, which no stop has", async () => {
    // New line 13 is in no stop: the PR does not change it, though it came back since the review.
    showNotice([11, 12], [added(11), added(13)]);
    const buttons = markButtons(fromHeader());
    expect(buttons.map(({ disabled }) => disabled)).toEqual([true, false, true]);
    for (const button of buttons) fireEvent.click(button);
    await settled();
    expect(writes).toEqual([[{ path: SHARED, side: "RIGHT", start: 11, end: 11, on: true }]]);
  });

  it("is of all changes when it is opened for all of them", () => {
    showNotice([21, 22]);
    const notice = fromToolbar();
    expect(markButtons(notice).some(({ disabled }) => disabled)).toBe(false);
    expect(compare(notice).disabled).toBe(false);
  });
});
