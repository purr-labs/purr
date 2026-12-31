// Scroll preservation for collapse-all / expand-all (the collapsible-threads
// spec's scroll section): `commentsMode` is a display preference like `wrap`,
// so a bulk change holds the reader's place, whether that is the focused line,
// the first code row, or the thread card they are reading.
//
// jsdom has no layout, so every element's box comes from a small model of the
// rendered table: code rows are 20px, a comment row is as tall as its tallest
// half, and a card is 30px collapsed or 180px expanded. Positions are computed
// from the DOM on every read, minus `scrollTop`, so whatever the pane renders
// and scrolls is what the next measurement sees.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

import { diffKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { scrollMemory } from "../lib/panels.ts";
import {
  emptyNotes,
  fixtureRef,
  makeComment,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { setCommentsMode, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const PATH = "src/widget.ts";
const ROWS = 60;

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
      additions: ROWS,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: ROWS }, (_, i) => ({
            type: "add",
            oldNumber: null,
            newNumber: i + 1,
            text: `line ${i + 1}`,
          })),
        },
      ],
    },
  ],
};

const threadAt = (id: string, line: number): ReturnType<typeof makeThread> =>
  makeThread({
    id,
    side: "RIGHT",
    line,
    originalLine: line,
    comments: [makeComment({ id: `${id}-c`, body: `comment ${id}` })],
  });

const CODE_ROW = 20;
const CARD_COLLAPSED = 30;
let CARD_EXPANDED = 180;
const CELL_PADDING = 16;
const VIEWPORT = new DOMRect(0, 0, 800, 500);

const cardHeight = (card: Element): number =>
  card.querySelector("button[data-thread-summary]") ? CARD_COLLAPSED : CARD_EXPANDED;

const rowHeight = (row: HTMLTableRowElement): number => {
  if (!row.classList.contains("comment-row")) return CODE_ROW;
  let tallest = 0;
  for (const cell of row.cells) {
    let sum = 0;
    for (const card of cell.querySelectorAll("[data-thread-id]")) sum += cardHeight(card);
    tallest = Math.max(tallest, sum);
  }
  return CELL_PADDING + tallest;
};

/** A folder section's header, above its table. */
const SECTION_HEADER = 30;

const tableHeight = (table: HTMLTableElement | null): number => {
  let height = 0;
  for (const row of table?.rows ?? []) height += rowHeight(row);
  return height;
};

const sectionHeight = (section: Element): number =>
  SECTION_HEADER + tableHeight(section.querySelector("table"));

/** Document-space top of a folder section: the sections above it, end to end. */
const sectionDocTop = (section: Element): number => {
  let top = 0;
  for (const other of document.querySelectorAll("[data-section-path]")) {
    if (other === section) return top;
    top += sectionHeight(other);
  }
  return top;
};

/** Document-space top of a row: its section's table start, plus the rows above it. */
const rowDocTop = (row: HTMLTableRowElement): number => {
  const section = row.closest("[data-section-path]");
  let top = section ? sectionDocTop(section) + SECTION_HEADER : 0;
  const rows = row.closest("table")?.rows ?? [];
  for (const other of rows) {
    if (other === row) return top;
    top += rowHeight(other);
  }
  return top;
};

let scroller: HTMLElement;

const installLayoutModel = (): void => {
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
    if (this === scroller) return VIEWPORT;
    const scrollTop = scroller?.scrollTop ?? 0;
    const card = this.closest("[data-thread-id]");
    if (card) {
      const row = card.closest("tr")!;
      let top = rowDocTop(row) + CELL_PADDING / 2;
      for (const sibling of card.parentElement!.children) {
        if (sibling === card) break;
        if (sibling.hasAttribute("data-thread-id")) top += cardHeight(sibling);
      }
      return new DOMRect(0, top - scrollTop, 400, cardHeight(card));
    }
    const row = this.closest("tr");
    if (row) return new DOMRect(0, rowDocTop(row) - scrollTop, 800, rowHeight(row));
    const section = this.closest("[data-section-path]");
    if (section) {
      const height = this === section ? sectionHeight(section) : SECTION_HEADER;
      return new DOMRect(0, sectionDocTop(section) - scrollTop, 800, height);
    }
    return new DOMRect(0, -scrollTop, 800, ROWS * CODE_ROW);
  });
  vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {});
};

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const renderPane = (threads: ReturnType<typeof makeThread>[], focusLine: string | null): void => {
  resetUi({
    scope: "head",
    path: PATH,
    hideWhitespace: true,
    booted: true,
    view: "split",
    focusLine,
  });
  queryClient.setQueryData(sessionKey(fixtureRef), makeSession());
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, true), DIFF);
  render(<DiffPane />, { wrapper });
  scroller = document.querySelector<HTMLElement>(".diff")!;
};

/** Scrolls as a reader would: the write, then the scroll event the pane listens to. */
const scrollTo = (top: number): void => {
  act(() => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
  });
};

/** Lets the correction's animation frames run. */
const settle = async (): Promise<void> => {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
};

const topOf = (selector: string): number =>
  document.querySelector(selector)!.getBoundingClientRect().top;

/** Where an element sits in the document, independent of the scroll. */
const docTopOf = (selector: string): number => topOf(selector) + scroller.scrollTop;

/** These wait on real animation frames and a lapsing session, so they need longer than 5s under load. */
const SCROLL_TEST_TIMEOUT_MS = 20_000;

describe(
  "collapse-all / expand-all hold the reader's place",
  { timeout: SCROLL_TEST_TIMEOUT_MS },
  () => {
    beforeEach(() => installLayoutModel());

    afterEach(() => {
      cleanup();
      scrollMemory.clear();
      vi.restoreAllMocks();
      queryClient.clear();
    });

    it("holds the focused line while the threads above it collapse and expand", async () => {
      renderPane([threadAt("T10", 10), threadAt("T20", 20)], "RIGHT:40");
      await vi.waitFor(() => expect(document.querySelectorAll("[data-thread-id]").length).toBe(2));
      scrollTo(docTopOf('tr[data-right-key="RIGHT:40"]') - 250);
      const before = topOf('tr[data-right-key="RIGHT:40"]');
      expect(before).toBeGreaterThan(0);
      expect(before).toBeLessThan(500);

      act(() => setCommentsMode("collapsed"));
      await settle();
      expect(document.querySelectorAll("button[data-thread-summary]").length).toBe(2);
      expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);

      act(() => setCommentsMode("open"));
      await settle();
      expect(topOf('tr[data-right-key="RIGHT:40"]')).toBe(before);
    });

    it("with no focused line, holds the first code row in view", async () => {
      renderPane([threadAt("T10", 10), threadAt("T20", 20)], null);
      await vi.waitFor(() => expect(document.querySelectorAll("[data-thread-id]").length).toBe(2));
      // Past both threads: the first row in view is a code row.
      scrollTo(docTopOf('tr[data-right-key="RIGHT:36"]'));
      const before = topOf('tr[data-right-key="RIGHT:36"]');
      act(() => setCommentsMode("collapsed"));
      await settle();
      expect(topOf('tr[data-right-key="RIGHT:36"]')).toBe(before);
    });

    it("holds the card the reader is inside at its exact offset while it still reaches the viewport", async () => {
      renderPane([threadAt("T10", 10)], null);
      await vi.waitFor(() => expect(document.querySelector("[data-thread-id]")).toBeTruthy());
      // The card's top 5px above the viewport: the collapsed card (30px) still
      // reaches out from under the hunk header (20px), so the offset is held exactly.
      scrollTo(docTopOf('[data-thread-id="T10"]') + 5);
      expect(topOf('[data-thread-id="T10"]')).toBe(-5);
      act(() => setCommentsMode("collapsed"));
      await settle();
      expect(topOf('[data-thread-id="T10"]')).toBe(-5);
    });

    it("puts the card right below the hunk header when holding its offset would leave its summary above it", async () => {
      renderPane([threadAt("T10", 10)], null);
      await vi.waitFor(() => expect(document.querySelector("[data-thread-id]")).toBeTruthy());
      // 120px into the expanded card; collapsed it is 30px tall, so held at -120
      // it would be entirely above the viewport. The top 20px are the hunk header's.
      scrollTo(docTopOf('[data-thread-id="T10"]') + 120);
      expect(topOf('[data-thread-id="T10"]')).toBe(-120);
      act(() => setCommentsMode("collapsed"));
      await settle();
      expect(topOf('[data-thread-id="T10"]')).toBe(CODE_ROW);
    });

    it("a thread card first in view is held instead of the code row below it", async () => {
      renderPane([threadAt("T10", 10)], null);
      await vi.waitFor(() => expect(document.querySelector("[data-thread-id]")).toBeTruthy());
      // Row 10 straddles the top; the card is the first thing fully in view.
      scrollTo(docTopOf('tr[data-right-key="RIGHT:10"]') + 5);
      const before = topOf('[data-thread-id="T10"]');
      expect(before).toBeGreaterThan(0);
      act(() => setCommentsMode("collapsed"));
      await settle();
      expect(topOf('[data-thread-id="T10"]')).toBe(before);
      expect(useUi.getState().commentsMode).toBe("collapsed");
    });
  },
);

/* ------------------------------------------------------------ folder view */

const FILE_A = "src/a.ts";
const FILE_B = "src/b.ts";

const diffFor = (path: string) => ({
  ...DIFF,
  files: [{ ...DIFF.files[0]!, oldPath: path, path, displayPath: path }],
});

const threadIn = (id: string, path: string, line: number): ReturnType<typeof makeThread> =>
  makeThread({ ...threadAt(id, line), path });

const renderFolder = (threads: ReturnType<typeof makeThread>[]): void => {
  resetUi({
    scope: "head",
    path: FILE_A,
    dir: "",
    hideWhitespace: true,
    booted: true,
    view: "split",
    focusLine: null,
  });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    makeSession({
      headFiles: [
        makeFile(FILE_A, { additions: ROWS, deletions: 0 }),
        makeFile(FILE_B, { additions: ROWS, deletions: 0 }),
      ],
    }),
  );
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  for (const path of [FILE_A, FILE_B]) {
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", path, 3, true), diffFor(path));
  }
  render(<DiffPane />, { wrapper });
  scroller = document.querySelector<HTMLElement>(".diff")!;
};

const rowIn = (path: string, key: string): string =>
  `[data-section-path="${path}"] tr[data-right-key="${key}"]`;

describe(
  "folder view: each change holds where the reader is now",
  { timeout: SCROLL_TEST_TIMEOUT_MS },
  () => {
    beforeEach(() => installLayoutModel());

    afterEach(() => {
      cleanup();
      scrollMemory.clear();
      vi.restoreAllMocks();
      queryClient.clear();
    });

    it("a change after a lapsed session anchors to the new scroll position, not the previous change's", async () => {
      renderFolder([threadIn("TA", FILE_A, 10), threadIn("TB", FILE_B, 10)]);
      await vi.waitFor(() => expect(document.querySelectorAll("[data-thread-id]").length).toBe(2));

      // A first change, in file A.
      scrollTo(docTopOf(rowIn(FILE_A, "RIGHT:30")));
      act(() => setCommentsMode("collapsed"));
      await settle();
      // Its correction session lapses (LAYOUT_CORRECTION_MS is 600ms).
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 700));
      });

      // The reader moves on without a wheel, touch or pointer gesture (the
      // keyboard, say): only a scroll event says so.
      // Row 40 is the first whole one below the file's header and the hunk's.
      scrollTo(docTopOf(rowIn(FILE_B, "RIGHT:40")) - SECTION_HEADER - CODE_ROW);
      const before = topOf(rowIn(FILE_B, "RIGHT:40"));
      act(() => setCommentsMode("open"));
      await settle();
      expect(topOf(rowIn(FILE_B, "RIGHT:40"))).toBe(before);
    });
  },
);

describe("repeated changes do not accumulate rounding", { timeout: SCROLL_TEST_TIMEOUT_MS }, () => {
  beforeEach(() => {
    installLayoutModel();
    // A half-pixel card height: every correction then asks for a fractional
    // scroll, which the browser rounds to a whole pixel.
    CARD_EXPANDED = 180.5;
  });

  afterEach(() => {
    CARD_EXPANDED = 180;
    cleanup();
    scrollMemory.clear();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  it("toggling collapse-all back and forth keeps returning the row to the same offset", async () => {
    // One card above the row, so each change moves it by a half-pixel amount.
    renderPane([threadAt("T10", 10)], null);
    await vi.waitFor(() => expect(document.querySelector("[data-thread-id]")).toBeTruthy());
    // `scrollTop` rounds like a browser's: whole pixels only.
    let stored = 0;
    Object.defineProperty(scroller, "scrollTop", {
      configurable: true,
      get: () => stored,
      set: (value: number) => {
        stored = Math.round(value);
      },
    });
    scrollTo(docTopOf('tr[data-right-key="RIGHT:36"]') - 7);
    const before = topOf('tr[data-right-key="RIGHT:36"]');
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      act(() => setCommentsMode(i % 2 === 0 ? "collapsed" : "open"));
      await settle();
      seen.push(topOf('tr[data-right-key="RIGHT:36"]'));
    }
    // Each change can be off by the half pixel it could not scroll; none may
    // add to the last one's error.
    for (const top of seen) expect(Math.abs(top - before)).toBeLessThanOrEqual(0.5);
    expect(seen.at(-1)).toBe(before);
  });
});
