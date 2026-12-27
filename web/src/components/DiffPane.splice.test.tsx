// Context rows spliced in around a placed-but-hidden thread
// (lib/threadPlacement.ts `contextRegions` -> `spliceContext`) change the
// file's code-row model: rows arrive above or below the reader, and a splice
// that merges into a hunk re-slices its chunks (they re-key and remount).
// These tests drive a whole pane in jsdom with a row-geometry model (every
// table row 20px, laid out in document order under the pane's scrollTop) and
// stand-in ResizeObservers delivered frame by frame, and measure where the
// reader's row ends up.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { BlobLinesPayload, DiffHunk, DiffLine } from "@purr/api-types";

import { resetGestureTrackingForTests, setGestureActiveForTesting } from "../lib/gesture.ts";
import { scrollMemory } from "../lib/panels.ts";
import {
  checkAnnotationsKey,
  diffKey,
  marksKey,
  marksPrefix,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  fixtureRef,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import type { DrawnRows, RowNow, RowsNow } from "../lib/nearestPlace.ts";
import { DiffPane, ReaderPlaceContext, RowModelHold } from "./DiffPane.tsx";

const PATH = "src/widget.ts";
const ROW = 20;
const PANE = { width: 800, height: 500 };

const context = (line: number): DiffLine => ({
  type: "context",
  oldNumber: line,
  newNumber: line,
  text: `L${line}`,
});
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, index) => context(from + index));

/**
 * Two hunks of context rows: A is lines 1-10, B is lines 30-129 (two chunks:
 * 30-79 and 80-129). Lines 11-29 and 130+ are hidden.
 */
const DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      displayPath: PATH,
      status: "modified",
      binary: false,
      additions: 0,
      deletions: 0,
      hunks: [
        { header: "a()", oldStart: 1, newStart: 1, lines: range(1, 10) },
        { header: "b()", oldStart: 30, newStart: 30, lines: range(30, 129) },
      ],
    },
  ],
};

const session = makeSession({ headFiles: [makeFile(PATH, { blob: "blob-at-head" })] });

/** The lines route, answered only when the test says so. */
let answerLines: () => void = () => {};
const stubLines = (): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/lines?")) {
        const params = new URL(url, "http://x").searchParams;
        const from = Number(params.get("from"));
        const to = Number(params.get("to"));
        const payload: BlobLinesPayload = {
          rev: params.get("rev") ?? "",
          path: params.get("path") ?? "",
          from,
          to,
          lines: Array.from({ length: to - from + 1 }, (_, index) => `L${from + index}`),
        };
        return new Promise((resolve) => {
          answerLines = () => resolve({ ok: true, json: () => Promise.resolve(payload) });
        });
      }
      return new Promise(() => {});
    }),
  );
};

type Observer = { callback: ResizeObserverCallback; targets: Set<Element>; self: ResizeObserver };
const observers: Observer[] = [];

/** Every table row in the pane with its height, in document order. */
const rowsOf = (pane: Element): { row: Element; height: number }[] =>
  [...pane.querySelectorAll("tr")].map((row) => {
    const style = (row as HTMLElement).style.height;
    return { row, height: style ? Number.parseFloat(style) : ROW };
  });

/** Where an element is: rows by their place in the table; containers by the rows they hold. */
const geometry = (element: Element): DOMRect => {
  if (element.classList.contains("diff")) return new DOMRect(0, 0, PANE.width, PANE.height);
  const pane = element.closest<HTMLElement>(".diff");
  if (pane === null) return new DOMRect(0, 100_000, PANE.width, 0);
  let top = -pane.scrollTop;
  let first: number | null = null;
  let height = 0;
  for (const { row, height: each } of rowsOf(pane)) {
    if (element === row || element.contains(row)) {
      first ??= top;
      height += each;
    }
    top += each;
  }
  return first === null
    ? new DOMRect(0, 100_000, PANE.width, 0)
    : new DOMRect(0, first, PANE.width, height);
};

let pane: HTMLElement;

/** One frame: every observer hears every target it watches, at its current size. */
const frame = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(resolve));
  });
  act(() => {
    for (const { callback, targets, self } of observers) {
      const entries = [...targets].map((target): ResizeObserverEntry => {
        const box = target.isConnected ? geometry(target) : new DOMRect(0, 0, 0, 0);
        const size = [{ blockSize: box.height, inlineSize: box.width }];
        return {
          target,
          borderBoxSize: size,
          contentBoxSize: size,
          devicePixelContentBoxSize: size,
          contentRect: new DOMRect(0, 0, box.width, box.height),
        };
      });
      callback(entries, self);
    }
  });
};

const frames = async (count: number): Promise<void> => {
  for (let index = 0; index < count; index++) await frame();
};

const rowTop = (line: number): number =>
  pane.querySelector(`tr[data-right-key="RIGHT:${line}"]`)!.getBoundingClientRect().top;

/** The pane open on the file, scrolled so line `reading` is near the top, its place captured. */
const open = async (threadLine: number, reading: number): Promise<void> => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
  });
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(
    reviewKey(fixtureRef),
    makeReview({ threads: [makeThread({ id: "T", path: PATH, line: threadLine, side: "RIGHT" })] }),
  );
  client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
    base: session.base,
    head: session.head,
    moves: [],
    limited: false,
    skippedFiles: 0,
    skippedPaths: [],
  });
  client.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), emptyMarks);
  client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, emptyMarks);
  client.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
  client.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, true), DIFF);
  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  render(<DiffPane />, { wrapper });
  pane = document.querySelector<HTMLElement>(".diff")!;
  Object.defineProperty(pane, "clientHeight", { configurable: true, value: PANE.height });
  Object.defineProperty(pane, "clientWidth", { configurable: true, value: PANE.width });
  Object.defineProperty(pane, "scrollHeight", {
    configurable: true,
    get: () => rowsOf(pane).reduce((sum, { height }) => sum + height, 0),
  });
  await frames(3);
  // The reader scrolls to their line and reads.
  const top = rowTop(reading);
  pane.scrollTop += top - 40;
  fireEvent.scroll(pane);
  await frames(3);
};

/** The hidden thread's context rows arrive; the pane settles. */
const splice = async (): Promise<void> => {
  await act(async () => {
    answerLines();
    await Promise.resolve();
  });
  await frames(8);
};

beforeEach(() => {
  observers.length = 0;
  scrollMemory.clear();
  resetGestureTrackingForTests();
  class WatchingObserver implements ResizeObserver {
    private readonly targets = new Set<Element>();
    constructor(callback: ResizeObserverCallback) {
      observers.push({ callback, targets: this.targets, self: this });
    }
    observe(target: Element): void {
      this.targets.add(target);
    }
    unobserve(target: Element): void {
      this.targets.delete(target);
    }
    disconnect(): void {
      this.targets.clear();
    }
  }
  vi.stubGlobal("ResizeObserver", WatchingObserver);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    return geometry(this);
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
  stubLines();
  resetUi({ scope: "head", path: PATH, hideWhitespace: true, booted: true, view: "unified" });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("context spliced around a hidden thread holds the reader's line", () => {
  it("a splice above the reader's row, merged into the chunk straddling the viewport top", async () => {
    // Line 27 is hidden: its region 24-30 prepends lines 24-29 to hunk B,
    // whose first chunk the reader (on line 50) is in.
    await open(27, 50);
    const before = rowTop(50);
    await splice();
    expect(pane.querySelector('tr[data-right-key="RIGHT:24"]')).toBeTruthy();
    expect(rowTop(50) - before).toBe(0);
  });

  it("a splice wholly above the reader's chunk (merged into the hunk above)", async () => {
    // Line 12 is hidden: its region 9-15 appends lines 11-15 to hunk A.
    await open(12, 50);
    const before = rowTop(50);
    await splice();
    expect(pane.querySelector('tr[data-right-key="RIGHT:15"]')).toBeTruthy();
    expect(rowTop(50) - before).toBe(0);
  });

  it("a splice below the reader moves nothing", async () => {
    // Line 140 is hidden: its region 137-143 is a new hunk after B.
    await open(140, 50);
    const before = rowTop(50);
    const scrolled = pane.scrollTop;
    await splice();
    expect(pane.querySelector('tr[data-right-key="RIGHT:140"]')).toBeTruthy();
    expect(rowTop(50) - before).toBe(0);
    expect(pane.scrollTop).toBe(scrolled);
  });

  it("rows that land mid-gesture wait for it to end, then hold the reader's line", async () => {
    await open(27, 50);
    const before = rowTop(50);
    setGestureActiveForTesting(true); // the reader is scrolling
    await splice();
    // Nothing committed under the moving reader.
    expect(pane.querySelector('tr[data-right-key="RIGHT:24"]')).toBeNull();
    expect(rowTop(50) - before).toBe(0);
    act(() => setGestureActiveForTesting(false));
    await frames(8);
    expect(pane.querySelector('tr[data-right-key="RIGHT:24"]')).toBeTruthy();
    expect(rowTop(50) - before).toBe(0);
  });

  it("the reader scrolling on right after a splice is not pulled back to the old line", async () => {
    await open(27, 50);
    await act(async () => {
      answerLines();
      await Promise.resolve();
    });
    // Right after the spliced rows commit: Query hands the data to React on a
    // later task, which on a slow machine can come after the next frame.
    const spliced = () => pane.querySelector('tr[data-right-key="RIGHT:24"]');
    for (let waited = 0; waited < 30 && !spliced(); waited++) await frame();
    expect(spliced(), "the spliced row RIGHT:24 never committed").toBeTruthy();
    // A wheel turn: the reader drives, and moves 100px on.
    fireEvent.wheel(pane, { deltaY: 100 });
    pane.scrollTop += 100;
    const scrolled = pane.scrollTop;
    fireEvent.scroll(pane);
    await frames(8);
    expect(pane.scrollTop).toBe(scrolled);
  });
});

describe("RowModelHold: a session only when the code-row model changes", () => {
  const hunks = (to: number): DiffHunk[] => [
    { header: "b()", oldStart: 30, newStart: 30, lines: range(30, to) },
  ];

  it("opens no session on the first rows, on a re-render, or on an equal model; one on a change", () => {
    let sessions = 0;
    const lookedAt: number[] = [];
    const seen: (RowNow | null | undefined)[] = [];
    const reader = {
      hold: () => {},
      extend: () => {},
      rowsChanged: () => {
        sessions += 1;
      },
      holdNearest: (_path: string, { hunks: model }: DrawnRows, rowNow?: RowsNow) => {
        lookedAt.push(model[0]!.lines.length);
        seen.push(rowNow && rowNow("RIGHT:30"));
        return null;
      },
    };
    const holding = (
      model: ReturnType<typeof hunks>,
      document = "head src/widget.ts",
      base = "base-blob",
      head = "head-blob",
    ): ReactElement => (
      <ReaderPlaceContext.Provider value={reader}>
        <RowModelHold
          document={document}
          path="src/widget.ts"
          base={base}
          head={head}
          hunks={model}
          onHeld={() => {}}
        />
      </ReaderPlaceContext.Provider>
    );
    const view = render(holding(hunks(129)));
    expect(sessions).toBe(0); // the document arriving: the restore's to position
    view.rerender(holding(hunks(129))); // a refresh with no new rows: an equal, new model
    view.rerender(holding(hunks(129)));
    expect(sessions).toBe(0);
    view.rerender(holding(hunks(135))); // rows spliced in
    expect(sessions).toBe(1);
    view.rerender(holding(hunks(135)));
    expect(sessions).toBe(1);
    // Another file (or scope) in the same body is navigation, not a row change.
    view.rerender(holding(hunks(140), "head src/other.ts"));
    expect(sessions).toBe(1);
    // Rows that are new to the reader, however they came, may lack those they were on.
    expect(lookedAt).toEqual([100, 106, 111]);
    // What they were on is known by the base's lines, so only against the same base.
    view.rerender(holding(hunks(141), "head src/other.ts"));
    view.rerender(holding(hunks(142), "head src/other.ts", "another-base"));
    const same = { key: "RIGHT:30", isSame: true };
    expect(seen).toEqual([undefined, same, undefined, same, null]);
    // A push whose rows measure the same: a line came in above and one as long went below.
    sessions = 0;
    view.rerender(holding(hunks(142), "head src/other.ts", "another-base", "pushed"));
    expect(sessions).toBe(1);
    expect(seen.at(-1)).toEqual(same);
  });
});
