import type {
  MarkChange,
  MarksPayload,
  OutlineSymbol,
  WalkFile,
  Walkthrough,
} from "@purr/api-types";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { goToFileLine, resetActionLatches, setRangeReviewed, toggleReviewed } from "../actions.ts";
import { incarnationOf } from "../api.ts";
import { FULL_CONTEXT } from "../lib/diff.ts";
import { blockScope, sectionId } from "../lib/blockHeights.ts";
import { readFindSources } from "../lib/findSources.ts";
import type { PanelLayout } from "../lib/panels.ts";
import { reviewModel } from "../lib/reviewModels.ts";
import { ownerOf, stopById } from "../lib/walkPath.ts";
import { resetNav } from "../navTransaction.ts";
import { diffKey, marksKey, notesKey, reviewKey } from "../queries.ts";
import { aiWalkthroughKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { navigateUnreviewed } from "../reviewNavigation.ts";
import { symbolsQuery } from "../queries/symbols.ts";
import { toggleExpandedSymbol, useUi } from "../store.ts";
import { openedByPurr } from "../test/aiFixtures.ts";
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
} from "../test/fixtures.tsx";
import {
  makeWalkthrough,
  walkFile,
  walkPart,
  walkPayload,
  walkStop,
} from "../test/walkFixtures.ts";
import { DiffPane } from "./DiffPane.tsx";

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
  panels: [{ id: "main", path, dir: "", stop }],
});

/** Every write of marks, and what the server's marks are after them. */
let writes: MarkChange[][] = [];
/** The writes an undo asked to take back. */
let undone: string[] = [];
const NO_MARKS: MarksPayload = { ...emptyMarks, base: REVS.left, head: REVS.right };
let marks: MarksPayload = NO_MARKS;

/** What the server does with a write: a span marks the lines in it that the diff changed. */
const serverMarks = (changes: MarkChange[]): MarksPayload => {
  const coverage = structuredClone(marks.coverage);
  for (const { path, side, start, end, on } of changes) {
    const rows = path === SHARED ? fileRows(RUNS) : fileRows([" 3", "+2", " 3"]);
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
  marks = { ...marks, coverage, stamp: { epoch: 1, revision: marks.stamp.revision + 1 } };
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
      <DiffPane panelId="main" />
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
  undone = [];
  marks = NO_MARKS;
  seed();
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => {
      if (input.includes("/marks/batch") && typeof init?.body === "string") {
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the page's own request
        const { changes } = JSON.parse(init.body) as { changes: MarkChange[] };
        writes.push(changes);
        return Promise.resolve(
          Response.json({
            ...serverMarks(changes),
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
  [...section(path).querySelectorAll<HTMLTableRowElement>("table.diff-table tr")].flatMap((row) => {
    if (row.classList.contains("elsewhere-fold")) {
      return [`(${/\d+/.exec(row.textContent)?.[0] ?? ""})`];
    }
    const key = row.dataset["rightKey"] ?? row.dataset["leftKey"];
    if (key === undefined) return [];
    const isChange = row.classList.contains("add") || row.classList.contains("del");
    const [side, line] = key.split(":");
    const name = `${side === "LEFT" ? "-" : isChange ? "+" : ""}${line ?? ""}`;
    return [row.classList.contains("elsewhere") ? `~${name}` : name];
  });

const keysOf = (before: readonly number[], after: readonly number[]): string[] => [
  ...before.map((line) => `LEFT:${String(line)}`),
  ...after.map((line) => `RIGHT:${String(line)}`),
];

/** The changed lines the writes covered, as the diff has them with white space shown. */
const covered = (): string[] => {
  const { newLines, oldLines } = marks.coverage[SHARED] ?? { newLines: [], oldLines: [] };
  return keysOf(oldLines, newLines);
};

/** The lines of stop `id` in the shared file, and those of no stop at all. */
const linesOf = (id: string, ws: Ws): { own: string[]; ofNone: string[] } => {
  const owner = ownerOf(walkFor(ws), SHARED);
  const rows = fileRows(RUNS);
  const of = (stop: string | undefined): string[] =>
    keysOf(
      rows.flatMap(({ type, oldNumber: line }) =>
        type === "del" && line !== null && owner("LEFT", line)?.id === stop ? [line] : [],
      ),
      rows.flatMap(({ type, newNumber: line }) =>
        type === "add" && line !== null && owner("RIGHT", line)?.id === stop ? [line] : [],
      ),
    );
  return { own: of(id), ofNone: of(undefined) };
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
    const others = section().querySelectorAll("tr.elsewhere");
    expect(others).toHaveLength(3);
    expect(others[0]!.querySelector("[data-elsewhere-note]")!.textContent.trim()).toBe("in stop 2");
    expect(others[1]!.querySelector("[data-elsewhere-note]")).toBeNull();
    for (const host of section().querySelectorAll("tr.elsewhere [data-action-host]")) {
      expect(host.getAttribute("data-action-changed")).toBe("false");
    }
  });

  it("says of a fold which stops its lines are in, and opens it there", () => {
    show("one");
    const [fold] = section().querySelectorAll<HTMLElement>("tr.elsewhere-fold");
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
    expect(panels.panels[0]).toMatchObject({ stop: "two", dir: "", path: SHARED });
    expect(focusLine).toBe("LEFT:13");
    expect(rowsOf()).toContain("+22");
    expect(document.querySelector(`[data-section-path="${WHOLE}"]`)).toBeNull();
  });

  it("opens the fold a jump goes into", async () => {
    show("one");
    act(() => goToFileLine(SHARED, 22));
    await settled();
    expect(useUi.getState().panels.panels[0]).toMatchObject({ stop: "one", path: SHARED });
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
      [...section().querySelectorAll(`tr[data-right-key="${key}"] td.code`)].map((cell) =>
        cell.classList.contains("elsewhere") ? "other" : "own",
      );
    expect(cells("RIGHT:15")).toEqual(["own", "own"]);
    expect(cells("RIGHT:12")).toEqual(["own", "other"]);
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
      const { own, ofNone } = linesOf(id, ws);
      expect(covered().filter((line) => !ofNone.includes(line))).toEqual(own);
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
      const ticks = section().querySelectorAll<HTMLInputElement>("input.hunk-check");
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
    expect(covered()).toContain("RIGHT:30");
  });

  it("is taken back by one undo", async () => {
    show("one");
    act(() => toggleReviewed());
    await settled();
    expect(covered()).toEqual(linesOf("one", "shown").own);
    const { action, message } = useUi.getState().toast!;
    expect(message).toBe("Marked reviewed");
    expect(writes).toHaveLength(1);
    act(() => action!.run());
    await settled();
    expect(undone).toEqual(["tx1"]);
  });

  it("is taken back by the same key, and the tick is of the stop's lines", async () => {
    show("three");
    const tick = (): HTMLInputElement =>
      within(section()).getByRole<HTMLInputElement>("checkbox", { name: "Reviewed" });
    fireEvent.click(section().querySelector("input.hunk-check")!);
    await settled();
    expect([tick().checked, tick().indeterminate]).toEqual([false, true]);
    fireEvent.click(tick());
    await settled();
    expect([tick().checked, tick().indeterminate]).toEqual([true, false]);
    act(() => toggleReviewed());
    await settled();
    expect(covered()).toEqual([]);
    expect(tick().checked).toBe(false);
  });

  it("goes on to the stop's next file, though the one before has lines left in other stops", async () => {
    show("one");
    act(() => toggleReviewed());
    expect(useUi.getState().path).toBe(WHOLE);
    await settled();
  });

  it("does not go back to a file with its lines of the stop reviewed", async () => {
    seedCoverage({ [SHARED]: { oldLines: [23, 26, 27], newLines: [11, 12, 30, 33] } });
    show("one", { path: WHOLE, panels: stopPanel("one", WHOLE) });
    act(() => toggleReviewed());
    await settled();
    expect(useUi.getState().path).toBe(WHOLE);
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
      [WHOLE, "RIGHT:4"],
    ]);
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
    expect(section(whole).querySelector("table.diff-table td.code")).toBeNull();
    expect(screen.queryAllByText("Reviewed").length).toBeGreaterThan(0);
  });
});
