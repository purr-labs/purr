import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  CodeMove,
  DiffFile,
  MarksPayload,
  MoveComparisonResponse,
  MovesResponse,
  SessionPayload,
} from "@purr/api-types";
import { marksKey, movesKey, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import * as actions from "../actions.ts";
import { beginLineSelection, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { isGestureActive } from "../lib/gesture.ts";
import { COALESCE_WINDOW_MS } from "../lib/events.ts";
import { tagMovesResponse } from "../lib/moveContext.ts";
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";

const prKey = "octo/purr#7";

describe("DiffPane moved code markers & comparison integration", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: false, booted: true });
    resetDismissStackForTests();
  });

  afterEach(() => {
    cleanup();
    resetDismissStackForTests();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  const exactMove: CodeMove = {
    id: "m-exact",
    kind: "exact",
    source: { path: "src/widget.ts", startLine: 2, endLine: 3 },
    target: { path: "src/other.ts", startLine: 10, endLine: 11 },
  };

  const editedMove: CodeMove = {
    id: "m-edited",
    kind: "edited",
    source: { path: "src/prev.ts", startLine: 20, endLine: 22 },
    target: { path: "src/widget.ts", startLine: 5, endLine: 7 },
  };

  const diffFile: DiffFile = {
    oldPath: "src/widget.ts",
    oldBlob: null,
    newBlob: null,
    path: "src/widget.ts",
    displayPath: "src/widget.ts",
    status: "modified",
    binary: false,
    additions: 3,
    deletions: 2,
    hunks: [
      {
        header: "@@ -1,4 +1,5 @@",
        oldStart: 1,
        newStart: 1,
        lines: [
          { type: "context", oldNumber: 1, newNumber: 1, text: "import { a } from 'b';" },
          { type: "del", oldNumber: 2, newNumber: null, text: "function oldHelper() {" },
          { type: "del", oldNumber: 3, newNumber: null, text: "  return true;" },
          { type: "add", oldNumber: null, newNumber: 5, text: "function newHelper() {" },
          { type: "add", oldNumber: null, newNumber: 6, text: "  return 42;" },
          { type: "add", oldNumber: null, newNumber: 7, text: "}" },
        ],
      },
    ],
  };

  const renderDiffPaneWithMoves = (
    moves: CodeMove[] | MovesResponse = [exactMove, editedMove],
    view: "unified" | "split" = "unified",
    customSession?: SessionPayload,
    initialMarks?: MarksPayload,
  ): QueryClient & { rerender: (ui: ReactElement) => void } => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: false, booted: true, view });
    const session = customSession ?? makeSession();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef), emptyNotes);

    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef), emptyNotes);

    if (initialMarks) {
      client.setQueryData(marksKey(fixtureRef, "head"), initialMarks);
      client.setQueriesData({ queryKey: ["marks"] }, initialMarks);
      queryClient.setQueryData(marksKey(fixtureRef, "head"), initialMarks);
      queryClient.setQueriesData({ queryKey: ["marks"] }, initialMarks);
    }

    const movesPayload: MovesResponse = Array.isArray(moves)
      ? {
          base: session.base,
          head: session.head,
          moves,
          limited: false,
          complete: true,
          skippedFiles: 0,
          skippedPaths: [],
        }
      : moves;
    client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), movesPayload);
    client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, false], {
      files: [diffFile],
      whitespaceOnly: false,
    });

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const result = render(<DiffPane />, { wrapper });
    return Object.assign(client, { rerender: result.rerender });
  };

  it("renders source and target block markers in unified diff view", () => {
    renderDiffPaneWithMoves();

    // Source marker for exact move
    expect(screen.getByText(/Moved to src\/other\.ts:10–11/)).toBeTruthy();
    expect(screen.getByText(/Moved unchanged/)).toBeTruthy();

    // Target marker for edited move
    expect(screen.getByText(/Moved from src\/prev\.ts:20–22/)).toBeTruthy();
    expect(screen.getByText(/Moved with changes/)).toBeTruthy();
  });

  it("renders source and target block markers in split diff view", () => {
    renderDiffPaneWithMoves([exactMove, editedMove], "split");

    expect(screen.getByText(/Moved to src\/other\.ts:10–11/)).toBeTruthy();
    expect(screen.getByText(/Moved unchanged/)).toBeTruthy();
    expect(screen.getByText(/Moved from src\/prev\.ts:20–22/)).toBeTruthy();
    expect(screen.getByText(/Moved with changes/)).toBeTruthy();
  });

  it("in split view, places each marker on its own side and shares one row when both start on the same split row", () => {
    // The fixture pairs del old:2 with add new:5 on one split row — exactMove
    // leaves from the former, editedMove lands on the latter.
    renderDiffPaneWithMoves([exactMove, editedMove], "split");

    const rows = document.querySelectorAll("tr.move-marker-row");
    expect(rows.length).toBe(1);
    const cells = Array.from(rows[0]!.querySelectorAll<HTMLTableCellElement>(":scope > td"));
    expect(cells.map((c) => [c.dataset.moveId, c.dataset.moveRole, c.colSpan])).toEqual([
      ["m-exact", "source", 2],
      ["m-edited", "target", 2],
    ]);
  });

  it("in split view with the blame gutter open, the target half spans it and the halves add up to a line row", () => {
    renderDiffPaneWithMoves([exactMove, editedMove], "split");
    act(() => {
      useUi.setState({ blameGutterOpen: true });
    });

    const markerRow = document.querySelector("tr.move-marker-row")!;
    const spans = Array.from(markerRow.querySelectorAll<HTMLTableCellElement>(":scope > td")).map(
      (c) => c.colSpan,
    );
    expect(spans).toEqual([2, 3]);
    const lineRow = document.querySelector("tr[data-left-key][data-right-key]")!;
    expect(spans[0]! + spans[1]!).toBe(lineRow.querySelectorAll(":scope > td").length);
  });

  it("navigates to destination without changing scope when Go to destination is clicked", () => {
    const jumpSpy = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});
    renderDiffPaneWithMoves();

    const goToDestBtn = screen.getByRole("button", { name: /go to destination/i });
    fireEvent.click(goToDestBtn);

    expect(jumpSpy).toHaveBeenCalledWith(exactMove.target, "RIGHT");
  });

  it("navigates to source without changing scope when Go to source is clicked", () => {
    const jumpSpy = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});
    renderDiffPaneWithMoves();

    const goToSrcBtn = screen.getByRole("button", { name: /go to source/i });
    fireEvent.click(goToSrcBtn);

    expect(jumpSpy).toHaveBeenCalledWith(editedMove.source, "LEFT");
  });

  it("opens Compare modal when Compare button is clicked, and closes on Escape", () => {
    renderDiffPaneWithMoves();

    const compareButtons = screen.getAllByRole("button", { name: /compare/i });
    expect(compareButtons.length).toBe(2);

    fireEvent.click(compareButtons[0]!);

    // Dialog should now be open
    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(screen.getByText("Code Move Comparison")).toBeTruthy();

    // Press Escape to dismiss
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows move detection limited status banner when limited or skipped files exist", () => {
    const session = makeSession();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef), emptyNotes);

    client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), {
      base: session.base,
      head: session.head,
      moves: [],
      limited: true,
      skippedFiles: 5,
      skippedPaths: ["src/a.ts", "src/b.ts"],
    });
    client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, false], {
      files: [diffFile],
      whitespaceOnly: false,
    });

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });

    expect(screen.getByText(/Move analysis stopped early/)).toBeTruthy();
    expect(screen.getByText(/and 3 more/)).toBeTruthy();
  });

  it("does not decorate rows with markers if moves response revisions are stale relative to session", () => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: false, booted: true });
    const session = makeSession({ head: "head-fresh-oid", base: "base-fresh-oid" });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef), emptyNotes);

    // Stale response that returned an older head commit
    client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), {
      base: session.base,
      head: "older-stale-head-oid",
      moves: [exactMove],
      limited: false,
      skippedFiles: 0,
      skippedPaths: [],
    });
    client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, false], {
      files: [diffFile],
      whitespaceOnly: false,
    });

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });

    // The stale moves must NOT decorate rows
    expect(screen.queryByText(/Moved to src\/other\.ts/)).toBeNull();
  });

  it("closes active comparison dialog when PR session revisions refresh", async () => {
    const client = renderDiffPaneWithMoves();

    const compareButtons = screen.getAllByRole("button", { name: /compare/i });
    fireEvent.click(compareButtons[0]!);

    expect(screen.getByRole("dialog")).toBeTruthy();

    // Session refreshes with new head oid
    const freshSession = makeSession({ head: "new-head-oid-after-refresh" });
    act(() => {
      client.setQueryData(sessionKey(fixtureRef), freshSession);
    });

    // Comparison dialog should be closed automatically
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
    });
  });

  it("jumpToMoveLocation side-aware lookup resolves renamed source and avoids recreated file collision", () => {
    resetUi({ scope: "head", pr: fixtureRef, booted: true });
    const session = makeSession({
      headFiles: [
        {
          path: "orders.ts",
          oldPath: "orders.ts",
          status: "added",
          blob: "b-new",
          reviewed: false,
          additions: 10,
          deletions: 0,
          generated: false,
        },
        {
          path: "fulfillment/orders.ts",
          oldPath: "orders.ts",
          status: "renamed",
          blob: "b-renamed",
          reviewed: false,
          additions: 5,
          deletions: 5,
          generated: false,
        },
      ],
    });
    queryClient.setQueryData(sessionKey(fixtureRef), session);

    // Jumping to source of a move out of orders.ts should navigate to fulfillment/orders.ts
    actions.jumpToMoveLocation({ path: "orders.ts", startLine: 10, endLine: 20 }, "LEFT");
    expect(useUi.getState().path).toBe("fulfillment/orders.ts");

    // Jumping to destination of a move into orders.ts should navigate to orders.ts
    actions.jumpToMoveLocation({ path: "orders.ts", startLine: 1, endLine: 5 }, "RIGHT");
    expect(useUi.getState().path).toBe("orders.ts");
  });

  it("applies move tint classes to split cells in split diff view", () => {
    renderDiffPaneWithMoves([exactMove, editedMove], "split");

    const sourceCells = document.querySelectorAll(".moved-code-source-line");
    expect(sourceCells.length).toBeGreaterThan(0);

    const targetCells = document.querySelectorAll(".moved-code-target-line");
    expect(targetCells.length).toBeGreaterThan(0);
  });

  it("preserves move classes alongside data-reviewed attribute on split and unified rows", () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: false,
      booted: true,
      view: "split",
    });
    const session = makeSession();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef), emptyNotes);

    const movesPayload: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove, editedMove],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    };
    client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), movesPayload);
    client.setQueryData(marksKey(fixtureRef, "head"), {
      base: session.base,
      head: session.head,
      coverage: {
        "src/widget.ts": {
          newLines: [5],
          oldLines: [2],
        },
      },
      staleCount: 0,
    });
    client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, false], {
      files: [diffFile],
      whitespaceOnly: false,
    });

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });

    const leftCell = document.querySelector('tr[data-left-key="LEFT:2"] td.code[data-side="LEFT"]');
    expect(leftCell?.classList.contains("moved-code-source-line")).toBe(true);
    expect(leftCell?.getAttribute("data-reviewed")).toBe("true");

    const rightCell = document.querySelector(
      'tr[data-right-key="RIGHT:5"] td.code[data-side="RIGHT"]',
    );
    expect(rightCell?.classList.contains("moved-code-target-line")).toBe(true);
    expect(rightCell?.getAttribute("data-reviewed")).toBe("true");
  });

  it("renders error banner with actionable details and recovers on retry", async () => {
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: false,
      booted: true,
      view: "unified",
    });
    const session = makeSession();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), emptyReview);
    client.setQueryData(notesKey(fixtureRef), emptyNotes);
    client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, false], {
      files: [diffFile],
      whitespaceOnly: false,
    });

    const movesPayload: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    };

    let fetchCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/moves")) {
        fetchCount++;
        if (fetchCount === 1) {
          return new Response(JSON.stringify({ error: "worker thread allocation failed" }), {
            status: 500,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify(movesPayload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    });

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });

    await waitFor(() => {
      const status = screen.getByRole("status");
      expect(status.textContent).toContain(
        "Moved code detection unavailable: worker thread allocation failed",
      );
    });
    expect(fetchCount).toBe(1);

    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(fetchCount).toBe(2);
    });

    await waitFor(() => {
      expect(screen.queryByText(/Moved code detection unavailable/)).toBeNull();
      expect(screen.getByText(/Moved to src\/other\.ts:10–11/)).toBeTruthy();
    });

    fetchSpy.mockRestore();
  });

  it("updates reviewed-state chip immediately in the same committed render when marks change", async () => {
    const session = makeSession({
      headFiles: [
        makeFile("src/widget.ts", { reviewed: false }),
        makeFile("src/other.ts", { reviewed: false }),
      ],
    });

    const emptyMarks: MarksPayload = {
      base: session.base,
      head: session.head,
      coverage: {},
      staleCount: 0,
    };

    const client = renderDiffPaneWithMoves([exactMove], "unified", session, emptyMarks);

    const row = document.querySelector('tr.move-marker-row[data-move-id="m-exact"]');
    expect(row).toBeTruthy();
    // Initially no coverage -> no chip
    expect(row?.querySelector(".move-review-chip")).toBeNull();

    // Cause a state update while marks are unchanged, populating the cache
    act(() => {
      useUi.setState({ focusLine: "RIGHT:1" });
    });

    // Now update marks payload so the move is fully covered on both sides
    const updatedMarks: MarksPayload = {
      base: session.base,
      head: session.head,
      coverage: {
        "src/widget.ts": { oldLines: [2, 3], newLines: [] },
        "src/other.ts": { oldLines: [], newLines: [10, 11] },
      },
      staleCount: 0,
    };

    act(() => {
      client.setQueryData(marksKey(fixtureRef, "head"), updatedMarks);
    });

    // In the committed render pass from the marks update, the chip must show "Reviewed"
    await waitFor(() => {
      const updatedRow = document.querySelector('tr.move-marker-row[data-move-id="m-exact"]');
      const chip = updatedRow?.querySelector(".move-review-chip");
      expect(chip).toBeTruthy();
      expect(chip?.querySelector(".move-review-chip-text")?.textContent).toBe("Reviewed");
    });
  });

  it("with the comparison dialog open, hovering a row inside the dialog does not extend a gutter selection in the diff pane underneath", () => {
    const session = makeSession();
    const client = renderDiffPaneWithMoves([exactMove]);

    const comparePayload: MoveComparisonResponse = {
      base: session.base,
      head: session.head,
      move: exactMove,
      sourceLines: ["function oldHelper() {", "  return true;"],
      targetLines: ["function oldHelper() {", "  return true;"],
    };
    client.setQueryData(
      ["move-compare", "octo/purr#7", exactMove.id, "head", session.base, session.head],
      comparePayload,
    );

    // 1. Establish an active line selection in the underlying diff pane on line 1
    act(() => {
      beginLineSelection("src/widget.ts", "RIGHT", 1, false);
    });
    expect(useUi.getState().lineSelection?.head).toBe(1);

    // 2. Open the comparison dialog
    const compareBtn = screen.getByRole("button", { name: /compare/i });
    fireEvent.click(compareBtn);
    expect(screen.getByRole("dialog")).toBeTruthy();

    // 3. Hover over a row inside the modal dialog with mouse button pressed
    const dialogRow = document.querySelector(".move-comparison-dialog tr.move-compare-row")!;
    expect(dialogRow).toBeTruthy();
    fireEvent.mouseOver(dialogRow);
    fireEvent.mouseEnter(dialogRow, { buttons: 1 });

    // 4. The underlying diff pane's selection must remain untouched
    expect(useUi.getState().lineSelection?.head).toBe(1);
    expect(useUi.getState().lineSelection?.path).toBe("src/widget.ts");
  });

  it("repeated applications while scrolled mid-file each produce 0px measured drift — assert the number, across at least two successive applications", async () => {
    const session = makeSession();
    const client = renderDiffPaneWithMoves([], "unified", session);

    const scroller = document.querySelector<HTMLElement>(".diff");
    expect(scroller).toBeTruthy();
    if (!scroller) return;

    Object.defineProperty(scroller, "scrollTop", {
      writable: true,
      configurable: true,
      value: 100,
    });

    const scrollerSpy = vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      top: 200,
      bottom: 600,
      left: 0,
      right: 800,
      width: 800,
      height: 400,
      x: 0,
      y: 200,
      toJSON: () => {},
    });

    const targetRow = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:5"]');
    expect(targetRow).toBeTruthy();
    if (!targetRow) return;

    const initialRows = scroller.querySelectorAll<HTMLElement>(
      "tr[data-left-key], tr[data-right-key]",
    );
    initialRows.forEach((tr, i) => {
      vi.spyOn(tr, "getBoundingClientRect").mockImplementation(() => {
        const markerCount = document.querySelectorAll(".move-marker-row").length;
        const targetTop = 250 + markerCount * 32;
        // Rows before targetRow are above the viewport (< 200)
        const top = tr === targetRow ? targetTop : 100 + i * 25;
        return {
          top,
          bottom: top + 20,
          left: 0,
          right: 800,
          width: 800,
          height: 20,
          x: 0,
          y: top,
          toJSON: () => {},
        };
      });
    });

    const beforeOffset =
      targetRow.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
    expect(beforeOffset).toBe(50);

    // --- Application 1: Checkpoint 1 arrives with 1 move ---
    const checkpoint1: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove],
      limited: false,
      complete: false,
      skippedFiles: 0,
      skippedPaths: [],
    };

    await act(async () => {
      client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), checkpoint1);
      queryClient.setQueryData(
        movesKey(fixtureRef, "head", session.base, session.head),
        checkpoint1,
      );
    });

    await waitFor(() => {
      expect(scroller.scrollTop).toBe(132);
    });

    // Assert measured drift for application 1 is exactly 0px
    const scrollDelta1 = scroller.scrollTop - 100;
    const offsetAfter1 =
      targetRow.getBoundingClientRect().top - scrollDelta1 - scroller.getBoundingClientRect().top;
    const drift1 = offsetAfter1 - beforeOffset;
    expect(drift1).toBe(0);

    // --- Application 2: Checkpoint 2 arrives with 2 moves ---
    const checkpoint2: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove, editedMove],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    };

    await act(async () => {
      client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), checkpoint2);
      queryClient.setQueryData(
        movesKey(fixtureRef, "head", session.base, session.head),
        checkpoint2,
      );
    });

    await waitFor(() => {
      expect(scroller.scrollTop).toBe(164);
    });

    // Assert measured drift for application 2 is also exactly 0px
    const scrollDelta2 = scroller.scrollTop - 100;
    const offsetAfter2 =
      targetRow.getBoundingClientRect().top - scrollDelta2 - scroller.getBoundingClientRect().top;
    const drift2 = offsetAfter2 - beforeOffset;
    expect(drift2).toBe(0);

    scrollerSpy.mockRestore();
  });

  it("an older response resolving after a newer one is ignored", async () => {
    const session = makeSession();
    // Render initially with newer response (seq 2) holding editedMove
    const newerMovesPayload = tagMovesResponse(
      {
        base: session.base,
        head: session.head,
        moves: [editedMove],
        limited: false,
        complete: true,
        skippedFiles: 0,
        skippedPaths: [],
      },
      2,
    );

    const client = renderDiffPaneWithMoves(newerMovesPayload, "unified", session);
    expect(document.querySelectorAll(".move-marker-row").length).toBe(1);
    expect(screen.getByText(/Moved from src\/prev\.ts:20–22/)).toBeTruthy();

    // Stale/older response (seq 1) with exactMove resolves late
    const olderMovesPayload = tagMovesResponse(
      {
        base: session.base,
        head: session.head,
        moves: [exactMove, editedMove],
        limited: false,
        complete: false,
        skippedFiles: 0,
        skippedPaths: [],
      },
      1,
    );

    await act(async () => {
      client.setQueryData(
        movesKey(fixtureRef, "head", session.base, session.head),
        olderMovesPayload,
      );
      queryClient.setQueryData(
        movesKey(fixtureRef, "head", session.base, session.head),
        olderMovesPayload,
      );
      await new Promise((r) => setTimeout(r, COALESCE_WINDOW_MS + 20));
    });

    // Older response must be ignored: only newerMove displayed, exactMove not resurrected
    expect(document.querySelectorAll(".move-marker-row").length).toBe(1);
    expect(screen.getByText(/Moved from src\/prev\.ts:20–22/)).toBeTruthy();
    expect(screen.queryByText(/Moved to src\/other\.ts:10–11/)).toBeNull();
  });

  it("a newer response REPLACES the displayed set, including when it contains fewer moves and drops an orphan", async () => {
    const session = makeSession();
    // Curtailed run (seq 1): found orphan move (exactMove) + editedMove
    const curtailedPayload = tagMovesResponse(
      {
        base: session.base,
        head: session.head,
        moves: [exactMove, editedMove],
        limited: false,
        complete: false,
        skippedFiles: 0,
        skippedPaths: [],
      },
      1,
    );

    const client = renderDiffPaneWithMoves(curtailedPayload, "unified", session);
    expect(document.querySelectorAll(".move-marker-row").length).toBe(2);
    expect(screen.getByText(/Moved to src\/other\.ts:10–11/)).toBeTruthy();
    expect(screen.getByText(/Moved from src\/prev\.ts:20–22/)).toBeTruthy();

    // Complete run (seq 2): tighter budget orphan (exactMove) is dropped; only editedMove remains
    const completePayload = tagMovesResponse(
      {
        base: session.base,
        head: session.head,
        moves: [editedMove],
        limited: false,
        complete: true,
        skippedFiles: 0,
        skippedPaths: [],
      },
      2,
    );

    await act(async () => {
      client.setQueryData(
        movesKey(fixtureRef, "head", session.base, session.head),
        completePayload,
      );
      queryClient.setQueryData(
        movesKey(fixtureRef, "head", session.base, session.head),
        completePayload,
      );
      await new Promise((r) => setTimeout(r, COALESCE_WINDOW_MS + 20));
    });

    // Newer response replaces wholesale: orphan exactMove is dropped, only editedMove remains
    expect(document.querySelectorAll(".move-marker-row").length).toBe(1);
    expect(screen.queryByText(/Moved to src\/other\.ts:10–11/)).toBeNull();
    expect(screen.getByText(/Moved from src\/prev\.ts:20–22/)).toBeTruthy();
  });

  it("switching scope still starts clean", async () => {
    const session = makeSession();
    const commitOid = session.commits[0]!.oid;
    const scope1Moves = tagMovesResponse(
      {
        base: session.base,
        head: session.head,
        moves: [exactMove],
        limited: false,
        complete: true,
        skippedFiles: 0,
        skippedPaths: [],
      },
      5,
    );
    const client = renderDiffPaneWithMoves(scope1Moves, "unified", session);
    expect(document.querySelectorAll(".move-marker-row").length).toBe(1);

    // Switch scope to a specific commit
    resetUi({ scope: commitOid, path: "src/widget.ts", hideWhitespace: false, booted: true });

    // Seed diff and empty moves for the new scope (seq 1, lower than scope 1's seq 5)
    client.setQueryData(["diff", prKey, commitOid, "src/widget.ts", 3, false], {
      files: [diffFile],
      whitespaceOnly: false,
    });
    const commitScopeMoves = tagMovesResponse(
      {
        base: `${commitOid}^`,
        head: commitOid,
        moves: [],
        limited: false,
        complete: true,
        skippedFiles: 0,
        skippedPaths: [],
      },
      1,
    );
    client.setQueryData(
      movesKey(fixtureRef, commitOid, `${commitOid}^`, commitOid),
      commitScopeMoves,
    );
    queryClient.setQueryData(
      movesKey(fixtureRef, commitOid, `${commitOid}^`, commitOid),
      commitScopeMoves,
    );

    // Re-render under new scope
    client.rerender(<DiffPane />);

    await waitFor(() => {
      expect(document.querySelectorAll(".move-marker-row").length).toBe(0);
    });
  });

  it("three checkpoint events in rapid succession produce ONE application, not three", async () => {
    const session = makeSession();
    const client = renderDiffPaneWithMoves([], "unified", session);

    const scroller = document.querySelector<HTMLElement>(".diff");
    expect(scroller).toBeTruthy();
    if (!scroller) return;

    let scrollTopAdjustments = 0;
    let currentScrollTop = 100;
    Object.defineProperty(scroller, "scrollTop", {
      get: () => currentScrollTop,
      set: (val: number) => {
        if (val !== currentScrollTop) {
          scrollTopAdjustments++;
          currentScrollTop = val;
        }
      },
    });

    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue({
      top: 200,
      bottom: 600,
      left: 0,
      right: 800,
      width: 800,
      height: 400,
      x: 0,
      y: 200,
      toJSON: () => {},
    });

    const targetRow = document.querySelector<HTMLElement>('tr[data-right-key="RIGHT:5"]');
    expect(targetRow).toBeTruthy();
    if (!targetRow) return;

    const initialRows = scroller.querySelectorAll<HTMLElement>(
      "tr[data-left-key], tr[data-right-key]",
    );
    initialRows.forEach((tr, i) => {
      vi.spyOn(tr, "getBoundingClientRect").mockImplementation(() => {
        const markerCount = document.querySelectorAll(".move-marker-row").length;
        const targetTop = 250 + markerCount * 32;
        const top = tr === targetRow ? targetTop : 100 + i * 25;
        return {
          top,
          bottom: top + 20,
          left: 0,
          right: 800,
          width: 800,
          height: 20,
          x: 0,
          y: top,
          toJSON: () => {},
        };
      });
    });

    const cp1: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove],
      limited: false,
      complete: false,
      skippedFiles: 0,
      skippedPaths: [],
    };
    const cp2: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove, editedMove],
      limited: false,
      complete: false,
      skippedFiles: 0,
      skippedPaths: [],
    };
    const cp3: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove, editedMove],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    };

    await act(async () => {
      client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), cp1);
      await new Promise((r) => setTimeout(r, 10));
      client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), cp2);
      await new Promise((r) => setTimeout(r, 10));
      client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), cp3);
    });

    await waitFor(() => {
      expect(document.querySelectorAll(".move-marker-row").length).toBe(2);
    });

    // Exactly one anchor restoration cycle occurred (burst coalesced)
    expect(scrollTopAdjustments).toBe(1);
    expect(scroller.scrollTop).toBe(164);
  });

  it("events arriving during a gesture are deferred and applied once, after it ends", async () => {
    const session = makeSession();
    const client = renderDiffPaneWithMoves([], "unified", session);

    expect(document.querySelectorAll(".move-marker-row").length).toBe(0);

    // 1. Begin a drag gesture
    fireEvent(document, new PointerEvent("pointerdown", { pointerId: 1, bubbles: true }));
    expect(isGestureActive()).toBe(true);

    // 2. Late checkpoint results arrive while gesture is in flight
    const cp1: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove],
      limited: false,
      complete: false,
      skippedFiles: 0,
      skippedPaths: [],
    };
    const cp2: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove, editedMove],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    };

    await act(async () => {
      client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), cp1);
      queryClient.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), cp1);
      client.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), cp2);
      queryClient.setQueryData(movesKey(fixtureRef, "head", session.base, session.head), cp2);
    });

    // Wait past the coalesce window — gesture must still prevent any application
    await act(async () => {
      await new Promise((r) => setTimeout(r, COALESCE_WINDOW_MS + 20));
    });

    // 3. New markers must NOT be applied while gesture is in flight
    expect(document.querySelectorAll(".move-marker-row").length).toBe(0);

    // 4. End the gesture
    act(() => {
      fireEvent(document, new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));
    });
    expect(isGestureActive()).toBe(false);

    // 5. Markers are applied once after gesture ends
    await waitFor(() => {
      expect(document.querySelectorAll(".move-marker-row").length).toBe(2);
      expect(screen.getByText(/Moved to src\/other\.ts:10–11/)).toBeTruthy();
      expect(screen.getByText(/Moved from src\/prev\.ts:20–22/)).toBeTruthy();
    });
  });
});
