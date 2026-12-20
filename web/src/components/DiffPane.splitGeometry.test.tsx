import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type { CodeMove, DiffFile, DiffLine, MovesResponse } from "@purr/api-types";
import {
  diffKey,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { PLACEHOLDER_ATTRIBUTE } from "../lib/placeKeeper.ts";
import { useUi } from "../store.ts";
import {
  diffAt,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import {
  DiffPane,
  GUTTER_WIDTH,
  MOVE_LANE_WIDTH,
  SplitColgroup,
  UnifiedColgroup,
  openComposer,
  splitColumnLayout,
  splitGeometry,
} from "./DiffPane.tsx";

const colWidthsIn = (root: ParentNode): string[] =>
  [...root.querySelectorAll<HTMLElement>("colgroup > col")].map((col) => col.style.width);

describe("split geometry", () => {
  it.each([800, 1600])(
    "split geometry: fixed columns, the lane and both code columns sum to the table width (%ipx)",
    (width) => {
      for (const blameOpen of [false, true]) {
        const { fixed, left, right } = splitGeometry(width, 30, blameOpen);
        expect(MOVE_LANE_WIDTH).toBe(16);
        expect(fixed).toBe(GUTTER_WIDTH + (blameOpen ? 200 : 0));
        expect(2 * fixed + MOVE_LANE_WIDTH + left + right).toBe(width);
        expect(left / (left + right)).toBeCloseTo(0.3, 10);
      }
    },
  );

  it("split colgroup renders a 16px lane column after the left code column", () => {
    const { container } = render(
      <table>
        <SplitColgroup ratio={50} tableWidthPx={1000} blameOpen={false} />
      </table>,
    );
    // 1000 - 2 × 56 - 16 = 872 of code, 436 a side.
    expect(colWidthsIn(container)).toEqual(["56px", "436px", "16px", "56px", "436px"]);
    expect(splitColumnLayout(false).left).toEqual(["gutter", "code", "lane"]);
    expect(splitColumnLayout(true).left).toEqual(["blame", "gutter", "code", "lane"]);
    expect(splitColumnLayout(true).right).toEqual(["blame", "gutter", "code"]);
  });
});

describe("unified colgroup", () => {
  it("unified colgroup renders a lane column for a two-sided file and none for a one-sided file", () => {
    const twoSided = render(
      <table>
        <UnifiedColgroup blameOpen={false} oneSided={null} />
      </table>,
    );
    const widths = colWidthsIn(twoSided.container);
    expect(widths.slice(0, 3)).toEqual(["56px", "56px", "16px"]);
    expect(widths).toHaveLength(4);
    // The code column takes what the gutters and the lane leave.
    expect(widths[3]).toContain(`${2 * GUTTER_WIDTH + MOVE_LANE_WIDTH}px`);
    cleanup();

    const oneSided = render(
      <table>
        <UnifiedColgroup blameOpen={false} oneSided="added" />
      </table>,
    );
    const oneSidedWidths = colWidthsIn(oneSided.container);
    expect(oneSidedWidths).toHaveLength(2);
    expect(oneSidedWidths).not.toContain("16px");
    expect(oneSidedWidths[1]).toContain(`${GUTTER_WIDTH}px`);
  });
});

class InertObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

/**
 * Moves arrive after the diff has painted (the move index is its own query). The
 * lane they draw in must already be there: a column appearing, or any width
 * changing, would move every row's wrap and shift the reader's place.
 */
describe("moves arriving late", () => {
  const PATH = "src/widget.ts";
  const line = (
    type: DiffLine["type"],
    oldNumber: number | null,
    newNumber: number | null,
    text: string,
  ): DiffLine => ({ type, oldNumber, newNumber, text });

  // One long hunk: a moved block near the top, its target near the bottom and
  // enough context between them that the middle chunks start as placeholders.
  const lines: DiffLine[] = [
    line("del", 1, null, "function moved() {"),
    line("del", 2, null, "  return 1;"),
    line("del", 3, null, "}"),
    ...Array.from({ length: 400 }, (_, i) => line("context", 4 + i, 1 + i, `keep(${i});`)),
    line("add", null, 401, "function moved() {"),
    line("add", null, 402, "  return 1;"),
    line("add", null, 403, "}"),
  ];
  const file: DiffFile = {
    oldPath: PATH,
    oldBlob: null,
    newBlob: null,
    path: PATH,
    displayPath: PATH,
    status: "modified",
    binary: false,
    additions: 3,
    deletions: 3,
    hunks: [{ header: "@@ -1,403 +1,403 @@", oldStart: 1, newStart: 1, lines }],
  };
  const move: CodeMove = {
    id: "m-late",
    kind: "exact",
    source: { path: PATH, startLine: 1, endLine: 3 },
    target: { path: PATH, startLine: 401, endLine: 403 },
  };

  beforeEach(() => {
    resetDismissStackForTests();
    vi.stubGlobal("IntersectionObserver", InertObserver);
  });
  afterEach(() => {
    cleanup();
    resetDismissStackForTests();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  const movesPayload = (moves: CodeMove[]): MovesResponse => {
    const session = makeSession();
    return {
      base: session.base,
      head: session.head,
      moves,
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    };
  };

  /** Every `<col>` width, and every placeholder chunk's estimated height. */
  const geometry = (): { cols: string[]; estimates: string[] } => ({
    cols: colWidthsIn(document.querySelector("table.diff-table")!),
    estimates: [
      ...document.querySelectorAll<HTMLElement>(`tbody > tr[${PLACEHOLDER_ATTRIBUTE}]`),
    ].map((row) => row.style.height),
  });

  it.each(["split", "unified"] as const)(
    "moves arriving late change no column width and no row height (%s)",
    async (view) => {
      resetUi({ scope: "head", path: PATH, hideWhitespace: false, booted: true, view });
      const session = makeSession();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      for (const c of [client, queryClient]) {
        c.setQueryData(sessionKey(fixtureRef), session);
        c.setQueryData(reviewKey(fixtureRef), emptyReview);
        c.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
      }
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), movesPayload([]));
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [],
        pending: false,
        incomplete: false,
      });
      client.setQueryData(
        diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", PATH, 3, false),
        diffAt(client, "head", {
          files: [file],
          revs: { left: "base-sha", right: "head-sha" },
          whitespaceOnly: false,
        }),
      );
      const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
      render(<DiffPane />, { wrapper });

      const before = geometry();
      expect(before.estimates.length, "some chunks start as placeholders").toBeGreaterThan(0);
      expect(before.cols, "the lane is there before any move").toContain(`${MOVE_LANE_WIDTH}px`);
      expect(document.querySelector("[data-move-key]")).toBeNull();

      act(() => {
        client.setQueryData(movesKey(fixtureRef, "unbound", "head"), movesPayload([move]));
      });

      await waitFor(() =>
        expect(document.querySelector("[data-move-key]"), "the move arrived").not.toBeNull(),
      );
      expect(geometry()).toEqual(before);
    },
  );

  it.each([
    ["split", false],
    ["split", true],
    ["unified", false],
    ["unified", true],
  ] as const)(
    "every row spans exactly the colgroup's columns, spanning rows included (%s, blame %s)",
    (view, blameGutterOpen) => {
      resetUi({ scope: "head", path: PATH, hideWhitespace: false, booted: true, view });
      useUi.setState({ blameGutterOpen });
      const session = makeSession();
      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
      });
      for (const c of [client, queryClient]) {
        c.setQueryData(sessionKey(fixtureRef), session);
        c.setQueryData(reviewKey(fixtureRef), emptyReview);
        c.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
      }
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), movesPayload([move]));
      client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
        moves: [],
        pending: false,
        incomplete: false,
      });
      client.setQueryData(
        diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", PATH, 3, false),
        diffAt(client, "head", {
          files: [file],
          revs: { left: "base-sha", right: "head-sha" },
          whitespaceOnly: false,
        }),
      );
      const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );
      render(<DiffPane />, { wrapper });
      act(() => openComposer("LEFT", 2, PATH));

      const table = document.querySelector("table.diff-table")!;
      const columns = table.querySelectorAll("colgroup > col").length;
      const rows = [...table.querySelectorAll<HTMLTableRowElement>("tbody > tr")];
      // The kinds of row this pins: moved-block banners, the hunk header and an
      // open composer, beside ordinary line rows.
      expect(table.querySelector("tr[data-move-marker-row]")).not.toBeNull();
      expect(table.querySelector("tr.hunk-head"), "the hunk header").not.toBeNull();
      expect(table.querySelector("tr textarea"), "the composer is open").not.toBeNull();
      for (const row of rows) {
        const spanned = [...row.cells].reduce((sum, cell) => sum + cell.colSpan, 0);
        expect(spanned, row.outerHTML.slice(0, 160)).toBe(columns);
      }
    },
  );
});
