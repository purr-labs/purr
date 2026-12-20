import { configure } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  CodeMove,
  DiffFile,
  FileSymbolsPayload,
  MarksPayload,
  MoveComparisonResponse,
  MovesResponse,
  SessionPayload,
} from "@purr/api-types";
import {
  blobLinesQuery,
  diffKey,
  marksKey,
  marksPrefix,
  moveComparisonKey,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
  symbolsKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import * as actions from "../actions.ts";
import { beginLineSelection, useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { isGestureActive } from "../lib/gesture.ts";
import { COALESCE_WINDOW_MS } from "../lib/events.ts";
import { tagMovesResponse } from "../lib/moveContext.ts";

const testMarksKey = (scope: string) => marksKey(fixtureRef, "unbound", scope, "shown");
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeMarks,
  makeSession,
  resetUi,
  diffAt,
} from "../test/fixtures.tsx";

/** The document's move-marker rows. */
const markers = (): Element[] => [...document.querySelectorAll("[data-move-marker-row]")];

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
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    if (initialMarks) {
      client.setQueryData(testMarksKey("head"), initialMarks);
      client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, initialMarks);
      queryClient.setQueryData(testMarksKey("head"), initialMarks);
      queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, initialMarks);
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
    client.setQueryData(movesKey(fixtureRef, "unbound", "head"), movesPayload);
    client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
      moves: [],
      pending: false,
      incomplete: false,
    });
    client.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", "src/widget.ts", 3, false),
      diffAt(client, "head", {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    const result = render(<DiffPane />, { wrapper });
    return Object.assign(client, { rerender: result.rerender });
  };

  // A baseline can move under an unchanged head (a merge scope's left
  // replayed): moves detected against the other baseline number the left
  // side's lines of another blob, so they must not decorate these rows.
  it("draws no markers from moves detected against another baseline, same head", () => {
    const session = makeSession();
    renderDiffPaneWithMoves({
      base: "other-base",
      head: session.head,
      moves: [exactMove, editedMove],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    });
    expect(screen.queryByText(/Moved to src\/other\.ts:10–11/)).toBeNull();
    expect(screen.queryByText(/Moved from src\/prev\.ts:20–22/)).toBeNull();
  });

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

    const rows = document.querySelectorAll("tr[data-move-marker-row]");
    expect(rows.length).toBe(1);
    // A place-keeper block of its own (lib/placeKeeper.ts's `PlaceRow`).
    expect(rows[0]!.hasAttribute("data-place-block")).toBe(true);
    const cells = Array.from(
      rows[0]!.querySelectorAll<HTMLTableCellElement>(":scope > td:not([data-move-lane])"),
    );
    expect(cells.map((c) => [c.dataset.moveId, c.dataset.moveRole, c.colSpan])).toEqual([
      ["m-exact", "source", 2],
      ["m-edited", "target", 2],
    ]);
  });

  it("in split view with the blame gutter open, each half spans its own and the halves add up to a line row", () => {
    renderDiffPaneWithMoves([exactMove, editedMove], "split");
    act(() => {
      useUi.setState({ blameGutterOpen: true });
    });

    const markerRow = document.querySelector("tr[data-move-marker-row]")!;
    const spans = Array.from(
      markerRow.querySelectorAll<HTMLTableCellElement>(":scope > td:not([data-move-lane])"),
    ).map((c) => c.colSpan);
    expect(spans).toEqual([3, 3]);
    const lineRow = document.querySelector("tr[data-left-key][data-right-key]")!;
    expect(spans[0]! + spans[1]!).toBe(
      lineRow.querySelectorAll(":scope > td:not([data-move-lane])").length,
    );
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
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
      base: session.base,
      head: session.head,
      moves: [],
      limited: true,
      skippedFiles: 5,
      skippedPaths: ["src/a.ts", "src/b.ts"],
    });
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false),
      diffAt(client, "head", {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );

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
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    // Stale response that returned an older head commit
    client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
      base: session.base,
      head: "older-stale-head-oid",
      moves: [exactMove],
      limited: false,
      skippedFiles: 0,
      skippedPaths: [],
    });
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false),
      diffAt(client, "head", {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );

    const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    );
    render(<DiffPane />, { wrapper });

    // The stale moves must NOT decorate rows
    expect(screen.queryByText(/Moved to src\/other\.ts/)).toBeNull();
  });

  it("closes active comparison dialog once the rows move to the refreshed head", async () => {
    const client = renderDiffPaneWithMoves();

    const compareButtons = screen.getAllByRole("button", { name: /compare/i });
    fireEvent.click(compareButtons[0]!);

    expect(screen.getByRole("dialog")).toBeTruthy();

    // The session refreshes with a new head first: the rows on screen are
    // still the old diff's, and so is the comparison of their moves.
    const freshSession = makeSession({ head: "new-head-oid-after-refresh" });
    act(() => {
      client.setQueryData(sessionKey(fixtureRef), freshSession);
    });
    expect(screen.getByRole("dialog")).toBeTruthy();

    // Then the file's diff refetches at the new head: its rows are new, and
    // the old moves' comparison no longer describes them.
    const key = diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false);
    act(() => {
      client.setQueryData(key, diffAt(client, "head", client.getQueryData(key)));
    });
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
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    const movesPayload: MovesResponse = {
      base: session.base,
      head: session.head,
      moves: [exactMove, editedMove],
      limited: false,
      complete: true,
      skippedFiles: 0,
      skippedPaths: [],
    };
    client.setQueryData(movesKey(fixtureRef, "unbound", "head"), movesPayload);
    client.setQueryData(testMarksKey("head"), {
      base: session.base,
      head: session.head,
      coverage: {
        "src/widget.ts": {
          newLines: [5],
          oldLines: [2],
        },
      },
    });
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false),
      diffAt(client, "head", {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );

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
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    client.setQueryData(movedSinceReviewKey(fixtureRef, "unbound"), {
      moves: [],
      pending: false,
      incomplete: false,
    });
    client.setQueryData(
      diffKey(fixtureRef, session.snapshotId ?? "unbound", "head", "src/widget.ts", 3, false),
      diffAt(client, "head", {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );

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
        if (fetchCount <= 4) {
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
    expect(fetchCount).toBe(4);

    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(fetchCount).toBe(5);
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

    const emptyMarks: MarksPayload = makeMarks(
      {},
      {
        base: session.base,
        head: session.head,
      },
    );

    const client = renderDiffPaneWithMoves([exactMove], "unified", session, emptyMarks);

    const row = document.querySelector('tr[data-move-marker-row][data-move-id="m-exact"]');
    expect(row).toBeTruthy();
    // A place-keeper block of its own (lib/placeKeeper.ts's `PlaceRow`).
    expect(row?.hasAttribute("data-place-block")).toBe(true);
    // Initially no coverage -> no chip
    expect(row?.querySelector("[data-move-review-chip]")).toBeNull();

    // Cause a state update while marks are unchanged, populating the cache
    act(() => {
      useUi.setState({ focusLine: "RIGHT:1" });
    });

    // Now update marks payload so the move is fully covered on both sides
    const updatedMarks: MarksPayload = makeMarks(
      {
        "src/widget.ts": { oldLines: [2, 3], newLines: [] },
        "src/other.ts": { oldLines: [], newLines: [10, 11] },
      },
      {
        base: session.base,
        head: session.head,
      },
    );

    act(() => {
      client.setQueryData(testMarksKey("head"), updatedMarks);
    });

    // In the committed render pass from the marks update, the chip must show "Reviewed"
    await waitFor(() => {
      const updatedRow = document.querySelector('tr[data-move-marker-row][data-move-id="m-exact"]');
      const chip = updatedRow?.querySelector("[data-move-review-chip]");
      expect(chip).toBeTruthy();
      expect(chip?.querySelector("[data-move-review-chip-text]")?.textContent).toBe("Reviewed");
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
      moveComparisonKey(fixtureRef, "unbound", exactMove.id, "head", session.base, session.head),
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
    const dialogRow = document.querySelector("[data-move-comparison-dialog] tr[data-move-row]")!;
    expect(dialogRow).toBeTruthy();
    fireEvent.mouseOver(dialogRow);
    fireEvent.mouseEnter(dialogRow, { buttons: 1 });

    // 4. The underlying diff pane's selection must remain untouched
    expect(useUi.getState().lineSelection?.head).toBe(1);
    expect(useUi.getState().lineSelection?.path).toBe("src/widget.ts");
  });

  // The pane's place keeper (lib/placeKeeper.ts) holds the reader as marker
  // rows land: each is a block of its own, so markers arriving above the
  // reader's row, even inside the chunk that straddles the viewport top, are
  // corrected by their height. Driven here through a stand-in ResizeObserver
  // and stubbed geometry: the viewport top at 200, the chunk straddling it,
  // and every marker row landing above it.
  it("repeated applications while scrolled mid-file each produce 0px measured drift — assert the number, across at least two successive applications", async () => {
    const observers: {
      callback: ResizeObserverCallback;
      targets: Set<Element>;
      self: ResizeObserver;
    }[] = [];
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
      disconnect(): void {}
    }
    vi.stubGlobal("ResizeObserver", WatchingObserver);
    const session = makeSession();
    const client = renderDiffPaneWithMoves([], "unified", session);
    const scroller = document.querySelector<HTMLElement>(".diff")!;
    Object.defineProperty(scroller, "clientHeight", { configurable: true, value: 400 });
    const chunk = document.querySelector("tbody[data-place-block]")!;
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (
      this: Element,
    ) {
      if (this === scroller) return new DOMRect(0, 200, 800, 400);
      if (this === chunk) return new DOMRect(0, 100, 800, 300 + markers().length * 32);
      if (this.hasAttribute("data-move-marker-row")) return new DOMRect(0, 150, 800, 32);
      return new DOMRect(0, 1000, 800, 0);
    });
    const report = (...targets: Element[]): void => {
      const keeper = observers.find(({ targets: watched }) => watched.has(chunk))!;
      const entries = targets.map((target): ResizeObserverEntry => {
        const height = target.getBoundingClientRect().height;
        const size = [{ blockSize: height, inlineSize: 800 }];
        return {
          target,
          borderBoxSize: size,
          contentBoxSize: size,
          devicePixelContentBoxSize: size,
          contentRect: new DOMRect(0, 0, 800, height),
        };
      });
      act(() => keeper.callback(entries, keeper.self));
    };
    report(chunk); // the chunk's baseline
    const start = scroller.scrollTop;

    // --- Application 1: one move lands, its marker above the reader ---
    act(() => {
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
        base: session.base,
        head: session.head,
        moves: [exactMove],
        limited: false,
        complete: false,
        skippedFiles: 0,
        skippedPaths: [],
      });
    });
    await waitFor(() => expect(markers()).toHaveLength(1));
    report(...markers(), chunk);
    expect(scroller.scrollTop - start).toBe(32);

    // --- Application 2: a second move lands, one more marker above ---
    await new Promise((resolve) => setTimeout(resolve, 50)); // past the frame of the first
    act(() => {
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), {
        base: session.base,
        head: session.head,
        moves: [exactMove, editedMove],
        limited: false,
        complete: true,
        skippedFiles: 0,
        skippedPaths: [],
      });
    });
    await waitFor(() => expect(markers()).toHaveLength(2));
    report(markers()[1]!, chunk);
    expect(scroller.scrollTop - start).toBe(64);
    vi.unstubAllGlobals();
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
    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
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
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), olderMovesPayload);
      queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), olderMovesPayload);
      await new Promise((r) => setTimeout(r, COALESCE_WINDOW_MS + 20));
    });

    // Older response must be ignored: only newerMove displayed, exactMove not resurrected
    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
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
    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(2);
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
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), completePayload);
      queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), completePayload);
      await new Promise((r) => setTimeout(r, COALESCE_WINDOW_MS + 20));
    });

    // Newer response replaces wholesale: orphan exactMove is dropped, only editedMove remains
    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);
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
    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(1);

    // Switch scope to a specific commit
    resetUi({ scope: commitOid, path: "src/widget.ts", hideWhitespace: false, booted: true });

    // Seed diff and empty moves for the new scope (seq 1, lower than scope 1's seq 5)
    client.setQueryData(
      diffKey(fixtureRef, "unbound", commitOid, "src/widget.ts", 3, false),
      diffAt(client, commitOid, {
        files: [diffFile],
        revs: { left: "base-sha", right: "head-sha" },
        whitespaceOnly: false,
      }),
    );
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
    client.setQueryData(movesKey(fixtureRef, "unbound", commitOid), commitScopeMoves);
    queryClient.setQueryData(movesKey(fixtureRef, "unbound", commitOid), commitScopeMoves);

    // Re-render under new scope
    client.rerender(<DiffPane />);

    await waitFor(() => {
      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(0);
    });
  });

  it("three checkpoint events in rapid succession produce ONE application, not three", async () => {
    const session = makeSession();
    const client = renderDiffPaneWithMoves([], "unified", session);
    const scroller = document.querySelector<HTMLElement>(".diff")!;
    // On screen and scrolled mid-file: late results coalesce rather than apply at once.
    vi.spyOn(scroller, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 200, 800, 400));
    // Every marker count the document shows on its way: one application goes 0 → 2.
    const counts: number[] = [0];
    const watch = new MutationObserver(() => {
      const count = document.querySelectorAll("[data-move-marker-row]").length;
      if (counts.at(-1) !== count) counts.push(count);
    });
    watch.observe(scroller, { subtree: true, childList: true });

    const checkpoint = (moves: CodeMove[], complete: boolean): MovesResponse => ({
      base: session.base,
      head: session.head,
      moves,
      limited: false,
      complete,
      skippedFiles: 0,
      skippedPaths: [],
    });
    await act(async () => {
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), checkpoint([exactMove], false));
      await new Promise((r) => setTimeout(r, 10));
      client.setQueryData(
        movesKey(fixtureRef, "unbound", "head"),
        checkpoint([exactMove, editedMove], false),
      );
      await new Promise((r) => setTimeout(r, 10));
      client.setQueryData(
        movesKey(fixtureRef, "unbound", "head"),
        checkpoint([exactMove, editedMove], true),
      );
    });

    await waitFor(() => {
      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(2);
    });
    watch.disconnect();
    // The burst coalesced: the document never showed the first checkpoint's one marker.
    expect(counts).toEqual([0, 2]);
  });

  it("events arriving during a gesture are deferred and applied once, after it ends", async () => {
    const session = makeSession();
    const client = renderDiffPaneWithMoves([], "unified", session);

    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(0);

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
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), cp1);
      queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), cp1);
      client.setQueryData(movesKey(fixtureRef, "unbound", "head"), cp2);
      queryClient.setQueryData(movesKey(fixtureRef, "unbound", "head"), cp2);
    });

    // Wait past the coalesce window — gesture must still prevent any application
    await act(async () => {
      await new Promise((r) => setTimeout(r, COALESCE_WINDOW_MS + 20));
    });

    // 3. New markers must NOT be applied while gesture is in flight
    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(0);

    // 4. End the gesture
    act(() => {
      fireEvent(document, new PointerEvent("pointerup", { pointerId: 1, bubbles: true }));
    });
    expect(isGestureActive()).toBe(false);

    // 5. Markers are applied once after gesture ends
    await waitFor(() => {
      expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(2);
      expect(screen.getByText(/Moved to src\/other\.ts:10–11/)).toBeTruthy();
      expect(screen.getByText(/Moved from src\/prev\.ts:20–22/)).toBeTruthy();
    });
  });

  it("renders symbol move markers with 'was'/'now' only when renamed, short location for same-file moves, yellow badge in both marker and Compare dialog, and keeps lines unreviewed", () => {
    const symbolSourceRenamed: CodeMove = {
      id: "m-sym-src",
      kind: "edited",
      source: { path: "src/widget.ts", startLine: 2, endLine: 3 },
      target: { path: "src/review/retry.ts", startLine: 2, endLine: 6 },
      symbol: {
        kind: "function",
        oldName: "ReviewScheduler.backoff",
        newName: "backoffDelay",
        changes: ["renamed", "signature"],
      },
    };

    const symbolTargetSameFileNotRenamed: CodeMove = {
      id: "m-sym-tgt",
      kind: "exact",
      source: { path: "src/widget.ts", startLine: 20, endLine: 22 },
      target: { path: "src/widget.ts", startLine: 5, endLine: 7 },
      symbol: {
        kind: "function",
        oldName: "newHelper",
        newName: "newHelper",
        changes: ["body"],
      },
    };

    renderDiffPaneWithMoves([symbolSourceRenamed, symbolTargetSameFileNotRenamed], "unified");

    const markerRows = markers();
    expect(markerRows.length).toBe(2);

    // 1. Renamed source marker includes ", now backoffDelay"
    const srcTextEl = markerRows[0]!.querySelector("[data-move-marker-text]")!;
    expect(srcTextEl.textContent).toBe("Moved to src/review/retry.ts:2–6, now backoffDelay");
    expect(srcTextEl.querySelector("code[data-move-marker-symbol]")?.textContent).toBe(
      "backoffDelay",
    );

    const srcBadges = markerRows[0]!.querySelectorAll("[data-move-badge]");
    expect(srcBadges.length).toBe(1);
    expect(srcBadges[0]!.getAttribute("data-move-badge")).toBe("edited");
    expect(srcBadges[0]!.textContent).toBe("Renamed, signature changed");

    // 2. Non-renamed same-file destination marker omits "was ..." and uses short "lines 20–22"
    const tgtTextEl = markerRows[1]!.querySelector("[data-move-marker-text]")!;
    expect(tgtTextEl.textContent).toBe("Moved from lines 20–22");
    expect(tgtTextEl.querySelector("code[data-move-marker-symbol]")).toBeNull();

    const tgtBadges = markerRows[1]!.querySelectorAll("[data-move-badge]");
    expect(tgtBadges.length).toBe(1);
    expect(tgtBadges[0]!.getAttribute("data-move-badge")).toBe("edited");
    expect(tgtBadges[0]!.textContent).toBe("Body changed");

    // 3. Compare dialog header badge matches the symbol marker (yellow, never green or "unchanged")
    const compareButtons = screen.getAllByRole("button", { name: /compare/i });
    fireEvent.click(compareButtons[1]!);
    const dialog = screen.getByRole("dialog");
    const dialogBadge = dialog.querySelector(
      "[data-move-comparison-title-group] [data-move-badge]",
    )!;
    expect(dialogBadge.getAttribute("data-move-badge")).toBe("edited");
    expect(dialogBadge.textContent).toBe("Body changed");
    fireEvent.keyDown(document, { key: "Escape" });

    // 4. Moved lines still read unreviewed
    const changedRows = document.querySelectorAll("tr.add, tr.del");
    expect(changedRows.length).toBeGreaterThan(0);
    for (const row of changedRows) {
      expect(row.getAttribute("data-reviewed")).not.toBe("true");
    }
  });

  it("anchors symbol move banners on the first removed/added row when the move range starts on a context row, and safely ignores moves outside rendered rows", () => {
    // In diffFile, line 1 (oldNumber: 1, newNumber: 1) is a context row ("import { a } from 'b';"),
    // lines 2–3 are del rows, and lines 5–7 are add rows.
    const symbolSourceStartingOnContext: CodeMove = {
      id: "m-ctx-src",
      kind: "edited",
      source: { path: "src/widget.ts", startLine: 1, endLine: 3 },
      target: { path: "src/other.ts", startLine: 10, endLine: 12 },
      symbol: {
        kind: "function",
        oldName: "oldHelper",
        newName: "oldHelper",
        changes: ["body"],
      },
    };

    const symbolTargetStartingOnContext: CodeMove = {
      id: "m-ctx-tgt",
      kind: "edited",
      source: { path: "src/prev.ts", startLine: 20, endLine: 24 },
      target: { path: "src/widget.ts", startLine: 1, endLine: 7 },
      symbol: {
        kind: "function",
        oldName: "newHelper",
        newName: "newHelper",
        changes: ["body"],
      },
    };

    const moveOutsideRenderedRows: CodeMove = {
      id: "m-outside",
      kind: "exact",
      source: { path: "src/widget.ts", startLine: 80, endLine: 90 },
      target: { path: "src/widget.ts", startLine: 120, endLine: 130 },
    };

    // 1. Unified view: banners anchor immediately before old:2 (del) and new:5 (add)
    renderDiffPaneWithMoves(
      [symbolSourceStartingOnContext, symbolTargetStartingOnContext, moveOutsideRenderedRows],
      "unified",
    );

    const unifiedSrcMarker = document.querySelector(
      'tr[data-move-marker-row][data-move-id="m-ctx-src"]',
    );
    const unifiedTgtMarker = document.querySelector(
      'tr[data-move-marker-row][data-move-id="m-ctx-tgt"]',
    );
    expect(unifiedSrcMarker).toBeTruthy();
    expect(unifiedTgtMarker).toBeTruthy();
    expect(document.querySelector('tr[data-move-marker-row][data-move-id="m-outside"]')).toBeNull();

    const firstDelRow = document.querySelector('tr[data-left-key="LEFT:2"]');
    const firstAddRow = document.querySelector('tr[data-right-key="RIGHT:5"]');
    expect(unifiedSrcMarker?.nextElementSibling).toBe(firstDelRow);
    expect(unifiedTgtMarker?.nextElementSibling).toBe(firstAddRow);

    cleanup();

    // 2. Split view: both banners anchor on the split row pairing LEFT:2 and RIGHT:5
    renderDiffPaneWithMoves(
      [symbolSourceStartingOnContext, symbolTargetStartingOnContext, moveOutsideRenderedRows],
      "split",
    );

    const splitMarkerRows = document.querySelectorAll("tr[data-move-marker-row]");
    expect(splitMarkerRows.length).toBe(1);
    const splitCells = Array.from(
      splitMarkerRows[0]!.querySelectorAll<HTMLTableCellElement>(
        ":scope > td:not([data-move-lane])",
      ),
    );
    expect(splitCells.map((c) => [c.dataset.moveId, c.dataset.moveRole])).toEqual([
      ["m-ctx-src", "source"],
      ["m-ctx-tgt", "target"],
    ]);
    const splitChangedRow = document.querySelector(
      'tr[data-left-key="LEFT:2"][data-right-key="RIGHT:5"]',
    );
    expect(splitMarkerRows[0]?.nextElementSibling).toBe(splitChangedRow);
  });

  it("renders neither move tint nor move banner when a move's range covers only context rows", () => {
    const contextOnlyMove: CodeMove = {
      id: "m-context-only",
      kind: "exact",
      source: { path: "src/widget.ts", startLine: 1, endLine: 1 },
      target: { path: "src/widget.ts", startLine: 1, endLine: 1 },
    };

    renderDiffPaneWithMoves([contextOnlyMove], "unified");
    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(0);
    expect(document.querySelectorAll(".moved-code-source-line").length).toBe(0);
    expect(document.querySelectorAll(".moved-code-target-line").length).toBe(0);

    cleanup();

    renderDiffPaneWithMoves([contextOnlyMove], "split");
    expect(document.querySelectorAll("[data-move-marker-row]").length).toBe(0);
    expect(document.querySelectorAll(".moved-code-source-line").length).toBe(0);
    expect(document.querySelectorAll(".moved-code-target-line").length).toBe(0);
  });

  it("keeps the move banner rendered once at the first changed row after expand-to-symbol splices context into the moved range", async () => {
    const symbolMoveWithLeadingContext: CodeMove = {
      id: "m-expand-sym",
      kind: "edited",
      source: { path: "src/prev.ts", startLine: 10, endLine: 18 },
      target: { path: "src/widget.ts", startLine: 2, endLine: 8 },
      symbol: {
        kind: "class",
        oldName: "WidgetHelper",
        newName: "WidgetHelper",
        changes: ["body"],
      },
    };

    const client = renderDiffPaneWithMoves([symbolMoveWithLeadingContext], "unified");

    // Seed symbol outline and blob lines for lines 2..4 and 8 so expanding WidgetHelper
    // splices context rows 2..4 (including foldable unchanged member `init` on 2..4) and 8
    // directly into the moved target range [2, 8].
    const symbolsPayload: FileSymbolsPayload = {
      oldOutline: null,
      newOutline: {
        blob: "new-blob",
        language: "typescript",
        symbols: [
          {
            id: "2:class:WidgetHelper",
            kind: "class",
            name: "WidgetHelper",
            startLine: 2,
            endLine: 8,
            headerEndLine: 2,
            children: [
              {
                id: "3:method:init",
                kind: "method",
                name: "init",
                startLine: 3,
                endLine: 4,
                headerEndLine: 3,
                children: [],
              },
              {
                id: "5:method:newHelper",
                kind: "method",
                name: "newHelper",
                startLine: 5,
                endLine: 7,
                headerEndLine: 5,
                children: [],
              },
            ],
          },
        ],
      },
      changed: [],
      formattingOnlyRuns: [],
    };
    const symKey = symbolsKey(fixtureRef, "unbound", "head", "src/widget.ts", "shown");
    client.setQueryData(symKey, symbolsPayload);
    queryClient.setQueryData(symKey, symbolsPayload);

    const lines2to8 = blobLinesQuery(fixtureRef, "unbound", "head-sha", "src/widget.ts", 2, 8);
    const lines2to8Payload = {
      rev: "head-sha",
      path: "src/widget.ts",
      from: 2,
      to: 8,
      lines: [
        "export class WidgetHelper {",
        "  init() {",
        "  }",
        "  function newHelper() {",
        "    return 42;",
        "  }",
        "}",
      ],
    };
    client.setQueryData(lines2to8.queryKey, lines2to8Payload);
    queryClient.setQueryData(lines2to8.queryKey, lines2to8Payload);

    act(() => {
      useUi.setState({
        symbolView: {
          "src/widget.ts": {
            expanded: ["2:class:WidgetHelper"],
            unfolded: [],
          },
        },
      });
    });

    await waitFor(() => {
      expect(document.querySelector('tr[data-right-key="RIGHT:2"]')).toBeTruthy();
      expect(document.querySelector('tr[data-right-key="RIGHT:8"]')).toBeTruthy();
    });

    // The move banner still renders exactly once, anchored on the first added row (RIGHT:5)
    const moveBanners = document.querySelectorAll(
      'tr[data-move-marker-row][data-move-id="m-expand-sym"]',
    );
    expect(moveBanners.length).toBe(1);
    const firstAddRow = document.querySelector('tr[data-right-key="RIGHT:5"]');
    expect(moveBanners[0]?.nextElementSibling).toBe(firstAddRow);
  });

  it("switches rendered move banners when hideWhitespace flips the hunk backbone between wrapped blocks and hoisted declarations", async () => {
    const wrappedMoveShown: CodeMove = {
      id: "m-wrapped-shown",
      kind: "edited",
      source: { path: "src/widget.ts", startLine: 2, endLine: 4 },
      target: { path: "src/widget.ts", startLine: 9, endLine: 11 },
    };
    const hoistedMoveHidden: CodeMove = {
      id: "m-hoisted-hidden",
      kind: "exact",
      source: { path: "src/widget.ts", startLine: 5, endLine: 7 },
      target: { path: "src/widget.ts", startLine: 2, endLine: 4 },
    };

    const session = makeSession();
    const client = renderDiffPaneWithMoves([wrappedMoveShown], "unified", session);

    // Override shown diff (hideWhitespace: false) where lines 5..7 == 2..4 are context and 2..4 -> 9..11 changed
    const shownDiffFile: DiffFile = {
      path: "src/widget.ts",
      oldPath: null,
      oldBlob: "old-blob",
      newBlob: "new-blob",
      displayPath: "src/widget.ts",
      status: "modified",
      binary: false,
      additions: 5,
      deletions: 3,
      hunks: [
        {
          header: "@@ -1,7 +1,12 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "function run() {" },
            { type: "del", oldNumber: 2, newNumber: null, text: "  if (ready) {" },
            { type: "del", oldNumber: 3, newNumber: null, text: "    work();" },
            { type: "del", oldNumber: 4, newNumber: null, text: "  }" },
            { type: "context", oldNumber: 5, newNumber: 2, text: "  const a = 1;" },
            { type: "context", oldNumber: 6, newNumber: 3, text: "  const b = 2;" },
            { type: "context", oldNumber: 7, newNumber: 4, text: "  const c = 3;" },
            { type: "add", oldNumber: null, newNumber: 8, text: "  try {" },
            { type: "add", oldNumber: null, newNumber: 9, text: "    if (ready) {" },
            { type: "add", oldNumber: null, newNumber: 10, text: "      work();" },
            { type: "add", oldNumber: null, newNumber: 11, text: "    }" },
            { type: "add", oldNumber: null, newNumber: 12, text: "  } catch {}" },
          ],
        },
      ],
    };

    // Hidden diff (hideWhitespace: true) flips backbone: 2..4 == 9..11 become context and 5..7 -> 2..4 become del/add
    const hiddenDiffFile: DiffFile = {
      ...shownDiffFile,
      whitespace: "hidden",
      additions: 5,
      deletions: 3,
      hunks: [
        {
          header: "@@ -1,7 +1,12 @@",
          oldStart: 1,
          newStart: 1,
          lines: [
            { type: "context", oldNumber: 1, newNumber: 1, text: "function run() {" },
            { type: "add", oldNumber: null, newNumber: 2, text: "  const a = 1;" },
            { type: "add", oldNumber: null, newNumber: 3, text: "  const b = 2;" },
            { type: "add", oldNumber: null, newNumber: 4, text: "  const c = 3;" },
            { type: "add", oldNumber: null, newNumber: 8, text: "  try {" },
            { type: "context", oldNumber: 2, newNumber: 9, text: "    if (ready) {" },
            { type: "context", oldNumber: 3, newNumber: 10, text: "      work();" },
            { type: "context", oldNumber: 4, newNumber: 11, text: "    }" },
            { type: "del", oldNumber: 5, newNumber: null, text: "  const a = 1;" },
            { type: "del", oldNumber: 6, newNumber: null, text: "  const b = 2;" },
            { type: "del", oldNumber: 7, newNumber: null, text: "  const c = 3;" },
            { type: "add", oldNumber: null, newNumber: 12, text: "  } catch {}" },
          ],
        },
      ],
    };

    act(() => {
      client.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, false),
        diffAt(client, "head", {
          files: [shownDiffFile],
          revs: { left: session.base, right: session.head },
          whitespaceOnly: false,
        }),
      );
      client.setQueryData(
        diffKey(fixtureRef, "unbound", "head", "src/widget.ts", 3, true),
        diffAt(client, "head", {
          files: [hiddenDiffFile],
          revs: { left: session.base, right: session.head },
          whitespaceOnly: false,
        }),
      );
      client.setQueryData(
        movesKey(fixtureRef, "unbound", "head", "hidden"),
        tagMovesResponse(
          {
            base: session.base,
            head: session.head,
            moves: [hoistedMoveHidden],
            limited: false,
            complete: true,
            skippedFiles: 0,
            skippedPaths: [],
          },
          2,
        ),
      );
      client.setQueryData(
        marksKey(fixtureRef, "unbound", "head", "hidden"),
        makeMarks({}, { base: session.base, head: session.head }),
      );
    });

    // 1. With hideWhitespace: false, wrapped blocks show as "Moved with changes"
    await waitFor(() => {
      expect(
        document.querySelectorAll('tr[data-move-marker-row][data-move-id="m-wrapped-shown"]')
          .length,
      ).toBe(2);
    });
    expect(screen.getAllByText("Moved with changes").length).toBe(2);

    // 2. Toggle hideWhitespace: true -> hoisted const block shows as "Moved unchanged"
    act(() => {
      useUi.setState({ hideWhitespace: true });
    });

    await waitFor(() => {
      expect(
        document.querySelectorAll('tr[data-move-marker-row][data-move-id="m-hoisted-hidden"]')
          .length,
      ).toBe(2);
    });
    expect(
      document.querySelectorAll('tr[data-move-marker-row][data-move-id="m-wrapped-shown"]').length,
    ).toBe(0);
    expect(screen.getAllByText("Moved unchanged").length).toBe(2);
  });
});

// Transient query failures settle after the native quick retries.
configure({ asyncUtilTimeout: 9000 });
vi.setConfig({ testTimeout: 15000 });
