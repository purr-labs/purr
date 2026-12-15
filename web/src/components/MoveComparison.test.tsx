import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  BlobLinesPayload,
  CodeMove,
  MarksPayload,
  MoveComparisonResponse,
  SessionPayload,
} from "@purr/api-types";
import { MoveComparison } from "./MoveComparison.tsx";
import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import {
  blobLinesKey,
  blobLinesPrefix,
  highlightKey,
  marksKey,
  marksPrefix,
  moveComparisonKey,
  sessionKey,
  useMoveComparison,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { beginLineSelection, clearLineSelection, dragLineSelection, useUi } from "../store.ts";
import { fixtureRef, makeFile, makeMarks, makeSession, resetUi } from "../test/fixtures.tsx";

const renderComparison = (
  move: CodeMove,
  comparisonData?: MoveComparisonResponse,
  isError = false,
  onClose = vi.fn(),
  marksData?: MarksPayload,
  sessionData?: SessionPayload,
  linesData?: Array<{ rev: string; path: string; from: number; to: number; lines: string[] }>,
  expectedBase = "base1",
  expectedHead = "head1",
): { onClose: ReturnType<typeof vi.fn>; opener: HTMLButtonElement; client: QueryClient } => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });

  const session =
    sessionData ??
    makeSession({
      headFiles: [makeFile(move.source.path), makeFile(move.target.path)],
    });
  client.setQueryData(sessionKey(fixtureRef), session);
  queryClient.setQueryData(sessionKey(fixtureRef), session);

  if (marksData) {
    client.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), marksData);
    client.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, marksData);
    queryClient.setQueryData(marksKey(fixtureRef, "unbound", "head", "shown"), marksData);
    queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, marksData);
  }

  if (linesData) {
    for (const item of linesData) {
      const key = blobLinesKey(
        fixtureRef,
        session.snapshotId ?? "unbound",
        item.rev,
        item.path,
        item.from,
        item.to,
      );
      const payload: BlobLinesPayload = {
        rev: item.rev,
        path: item.path,
        from: item.from,
        to: item.to,
        lines: item.lines,
      };
      client.setQueryData(key, payload);
      queryClient.setQueryData(key, payload);
    }
  }

  const ws = useUi.getState().hideWhitespace ? "hidden" : "shown";
  if (comparisonData) {
    client.setQueryData(
      moveComparisonKey(fixtureRef, "unbound", move.id, "head", expectedBase, expectedHead, ws),
      comparisonData,
    );
  } else if (isError) {
    client.setQueryDefaults(
      moveComparisonKey(fixtureRef, "unbound", move.id, "head", expectedBase, expectedHead, ws),
      {
        queryFn: () => Promise.reject(new Error("Stale revisions")),
        retry: false,
      },
    );
  }

  const opener = document.createElement("button");
  opener.textContent = "Opener";
  document.body.appendChild(opener);
  opener.focus();

  const ui: ReactElement = (
    <QueryClientProvider client={client}>
      <MoveComparison
        move={move}
        expectedBase={expectedBase}
        expectedHead={expectedHead}
        onClose={onClose}
        opener={opener}
      />
    </QueryClientProvider>
  );

  render(ui);
  return { onClose, opener, client };
};

const withMockElementFromPoint = (fn: (setHit: (el: Element | null) => void) => void): void => {
  let hit: Element | null = null;
  const orig =
    typeof document.elementFromPoint === "function"
      ? document.elementFromPoint.bind(document)
      : null;
  document.elementFromPoint = () => hit;
  try {
    fn((el) => {
      hit = el;
    });
  } finally {
    if (orig) {
      document.elementFromPoint = orig;
    } else {
      Reflect.deleteProperty(document, "elementFromPoint");
    }
  }
};

describe("MoveComparison", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: "src/widget.ts", booted: true });
    resetDismissStackForTests();
  });

  afterEach(() => {
    cleanup();
    resetDismissStackForTests();
    vi.restoreAllMocks();
  });

  const exactMove: CodeMove = {
    id: "move-1",
    kind: "exact",
    source: { path: "src/utils.ts", startLine: 10, endLine: 12 },
    target: { path: "src/helpers.ts", startLine: 50, endLine: 52 },
  };

  const editedMove: CodeMove = {
    id: "move-2",
    kind: "edited",
    source: { path: "src/foo.ts", startLine: 1, endLine: 3 },
    target: { path: "src/bar.ts", startLine: 20, endLine: 23 },
  };

  it("renders path headings, line ranges, and exact move status badge", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["function test() {", "  return true;", "}"],
      targetLines: ["function test() {", "  return true;", "}"],
    };

    renderComparison(exactMove, comparison);

    // Dialog accessibility
    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();
    expect(dialog.getAttribute("aria-modal")).toBe("true");

    // Headings and paths
    expect(screen.getByText("Code Move Comparison")).toBeTruthy();
    expect(screen.getByText(/Moved unchanged/i)).toBeTruthy();
    expect(screen.getAllByText(/src\/utils\.ts/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/src\/helpers\.ts/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/L10–L12/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/L50–L52/).length).toBeGreaterThan(0);

    // Line numbers in table
    expect(screen.getByText("10")).toBeTruthy();
    expect(screen.getByText("50")).toBeTruthy();
  });

  it("same file: title row shows the path once, subhead and table heads show only ranges", () => {
    const sameMove: CodeMove = {
      id: "m-same",
      kind: "exact",
      source: { path: "src/config/parse.ts", startLine: 4, endLine: 9 },
      target: { path: "src/config/parse.ts", startLine: 35, endLine: 40 },
    };
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: sameMove,
      sourceLines: ["line 4", "line 5", "line 6", "line 7", "line 8", "line 9"],
      targetLines: ["line 35", "line 36", "line 37", "line 38", "line 39", "line 40"],
    };

    renderComparison(sameMove, comparison);

    const dialog = screen.getByRole("dialog");
    expect(dialog).toBeTruthy();

    // The title row shows the path once
    const titleGroup = document.querySelector("[data-move-comparison-title-group]");
    expect(titleGroup).toBeTruthy();
    expect(titleGroup!.textContent).toContain("src/config/parse.ts");

    // Assert the path text occurs exactly once in the dialog
    const occurrences = (dialog.textContent ?? "").split("src/config/parse.ts").length - 1;
    expect(occurrences).toBe(1);

    // Subhead and table heads show only ranges
    expect(screen.getByText("L4–L9")).toBeTruthy();
    expect(screen.getByText("L35–L40")).toBeTruthy();
    expect(screen.getByText("Source (L4–L9)")).toBeTruthy();
    expect(screen.getByText("Destination (L35–L40)")).toBeTruthy();
    expect(dialog.querySelector("[data-endpoint-path]")).toBeNull();
  });

  it("cross-file: both paths in subhead and table heads, none in the title row", () => {
    const crossMove: CodeMove = {
      id: "m-cross",
      kind: "exact",
      source: { path: "src/old-file.ts", startLine: 4, endLine: 9 },
      target: { path: "src/new-file.ts", startLine: 35, endLine: 40 },
    };
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: crossMove,
      sourceLines: ["line 4", "line 5", "line 6", "line 7", "line 8", "line 9"],
      targetLines: ["line 35", "line 36", "line 37", "line 38", "line 39", "line 40"],
    };

    renderComparison(crossMove, comparison);

    // None in the title row
    const titleGroup = document.querySelector("[data-move-comparison-title-group]");
    expect(titleGroup).toBeTruthy();
    expect(titleGroup!.textContent).not.toContain("src/old-file.ts");
    expect(titleGroup!.textContent).not.toContain("src/new-file.ts");

    // Both paths in subhead
    expect(screen.getByText("src/old-file.ts")).toBeTruthy();
    expect(screen.getByText("src/new-file.ts")).toBeTruthy();

    // Both paths in table heads
    expect(screen.getByText("src/old-file.ts (L4–L9)")).toBeTruthy();
    expect(screen.getByText("src/new-file.ts (L35–L40)")).toBeTruthy();
  });

  it("renders intra-line marks for edited moves", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: editedMove,
      sourceLines: ["const val = 1;", "return val;"],
      targetLines: ["const val = 2;", "return val;"],
    };

    renderComparison(editedMove, comparison);

    expect(screen.getByText(/Moved with changes/i)).toBeTruthy();
    // Check that intraline marks are applied
    const marks = document.querySelectorAll("mark.intraline");
    expect(marks.length).toBeGreaterThan(0);
  });

  it("escapes HTML-looking source code safely without creating elements", () => {
    const htmlSnippet =
      "<div className=\"danger\"><button onClick={() => alert('xss')}>Click</button></div>";
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: [htmlSnippet],
      targetLines: [htmlSnippet],
    };

    renderComparison(exactMove, comparison);

    // Ensure no actual button with text "Click" was created in the DOM
    expect(screen.queryByRole("button", { name: "Click" })).toBeNull();
    // The text should be safely rendered inside code body
    expect(screen.getAllByText(/danger/).length).toBeGreaterThan(0);
  });

  it("names its change as the one whose comparison is open while it is shown, read already or not", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a"],
      targetLines: ["a"],
    };
    // Its comparison is already read: opening it asks for nothing.
    renderComparison(exactMove, comparison);
    expect(useUi.getState().moveComparisonOpen).toEqual({
      change: fixtureRef.locator,
      commit: null,
    });
    cleanup();
    expect(useUi.getState().moveComparisonOpen).toBeNull();
  });

  it("opened in a commit tab over the change, names that commit as what it compares", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a"],
      targetLines: ["a"],
    };
    const oid = "c".repeat(40);
    useUi.setState({ activeCommit: { repoPath: "octo/purr", oid, tab: "commit-1" } });
    renderComparison(exactMove, comparison);
    expect(useUi.getState().moveComparisonOpen).toEqual({
      change: fixtureRef.locator,
      commit: oid,
    });
  });

  it("closes on close button click and restores focus to opener", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a"],
      targetLines: ["a"],
    };

    const onClose = vi.fn();
    const { opener } = renderComparison(exactMove, comparison, false, onClose);

    const closeBtn = screen.getByRole("button", { name: /close/i });
    fireEvent.click(closeBtn);

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
  });

  it("dismisses on Escape key via dismissStack and restores focus", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a"],
      targetLines: ["a"],
    };

    const onClose = vi.fn();
    const { opener } = renderComparison(exactMove, comparison, false, onClose);

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);
  });

  it("navigates to source and destination when action buttons are clicked without restoring opener focus", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a"],
      targetLines: ["a"],
    };

    const jumpSpy = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});
    const onClose = vi.fn();
    const { opener } = renderComparison(exactMove, comparison, false, onClose);
    const focusSpy = vi.spyOn(opener, "focus");

    const goToSourceBtn = screen.getByRole("button", { name: /go to source/i });
    fireEvent.click(goToSourceBtn);
    expect(jumpSpy).toHaveBeenCalledWith(exactMove.source, "LEFT");
    expect(onClose).toHaveBeenCalled();
    expect(focusSpy).not.toHaveBeenCalled();

    // Even after unmount cleanup, opener should not steal focus back
    cleanup();
    expect(focusSpy).not.toHaveBeenCalled();

    jumpSpy.mockClear();
    onClose.mockClear();
    focusSpy.mockClear();

    const { opener: opener2 } = renderComparison(exactMove, comparison, false, onClose);
    const focusSpy2 = vi.spyOn(opener2, "focus");

    const goToDestBtn = screen.getByRole("button", { name: /go to destination/i });
    fireEvent.click(goToDestBtn);
    expect(jumpSpy).toHaveBeenCalledWith(exactMove.target, "RIGHT");
    expect(onClose).toHaveBeenCalled();
    expect(focusSpy2).not.toHaveBeenCalled();

    cleanup();
    expect(focusSpy2).not.toHaveBeenCalled();
  });

  it("restores opener focus when modal is dismissed via close button", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a"],
      targetLines: ["a"],
    };

    const onClose = vi.fn();
    const { opener } = renderComparison(exactMove, comparison, false, onClose);
    const focusSpy = vi.spyOn(opener, "focus");

    const closeBtn = screen.getByRole("button", { name: /^close$/i });
    fireEvent.click(closeBtn);
    expect(onClose).toHaveBeenCalled();
    expect(focusSpy).toHaveBeenCalled();
  });

  it("renders 'Mark both sides reviewed' checkbox unchecked when no lines are covered", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a", "b", "c"],
      targetLines: ["a", "b", "c"],
    };

    renderComparison(exactMove, comparison);

    const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
    expect(checkbox instanceof HTMLInputElement).toBe(true);
    if (!(checkbox instanceof HTMLInputElement)) throw new Error("Expected checkbox");
    expect(checkbox.checked).toBe(false);
    expect(checkbox.indeterminate).toBe(false);
  });

  it("renders 'Mark both sides reviewed' checkbox indeterminate when partially covered", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a", "b", "c"],
      targetLines: ["a", "b", "c"],
    };
    const marks: MarksPayload = makeMarks(
      { "src/utils.ts": { oldLines: [10], newLines: [] } },
      { base: "base1", head: "head1" },
    );

    renderComparison(exactMove, comparison, false, vi.fn(), marks);

    const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
    expect(checkbox instanceof HTMLInputElement).toBe(true);
    if (!(checkbox instanceof HTMLInputElement)) throw new Error("Expected checkbox");
    expect(checkbox.checked).toBe(false);
    expect(checkbox.indeterminate).toBe(true);
  });

  it("renders 'Mark both sides reviewed' checkbox checked when all lines are covered", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a", "b", "c"],
      targetLines: ["a", "b", "c"],
    };
    const marks: MarksPayload = makeMarks(
      {
        "src/utils.ts": { oldLines: [10, 11, 12], newLines: [] },
        "src/helpers.ts": { oldLines: [], newLines: [50, 51, 52] },
      },
      { base: "base1", head: "head1" },
    );

    renderComparison(exactMove, comparison, false, vi.fn(), marks);

    const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
    expect(checkbox instanceof HTMLInputElement).toBe(true);
    if (!(checkbox instanceof HTMLInputElement)) throw new Error("Expected checkbox");
    expect(checkbox.checked).toBe(true);
    expect(checkbox.indeterminate).toBe(false);
  });

  it("clicking 'Mark both sides reviewed' checkbox when unchecked marks both sides atomically with pinned revisions", async () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a", "b", "c"],
      targetLines: ["a", "b", "c"],
    };

    const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

    renderComparison(exactMove, comparison);

    const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
    fireEvent.click(checkbox);

    expect(spy).toHaveBeenCalledWith(
      [
        { path: "src/utils.ts", side: "LEFT", start: 10, end: 12, on: true },
        { path: "src/helpers.ts", side: "RIGHT", start: 50, end: 52, on: true },
      ],
      { expectedBase: "base1", expectedHead: "head1" },
    );
    spy.mockRestore();
  });

  it("clicking 'Mark both sides reviewed' checkbox when checked unmarks both sides atomically", async () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a", "b", "c"],
      targetLines: ["a", "b", "c"],
    };
    const marks: MarksPayload = makeMarks(
      {
        "src/utils.ts": { oldLines: [10, 11, 12], newLines: [] },
        "src/helpers.ts": { oldLines: [], newLines: [50, 51, 52] },
      },
      { base: "base1", head: "head1" },
    );

    const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

    renderComparison(exactMove, comparison, false, vi.fn(), marks);

    const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
    fireEvent.click(checkbox);

    expect(spy).toHaveBeenCalledWith(
      [
        { path: "src/utils.ts", side: "LEFT", start: 10, end: 12, on: false },
        { path: "src/helpers.ts", side: "RIGHT", start: 50, end: 52, on: false },
      ],
      { expectedBase: "base1", expectedHead: "head1" },
    );
    spy.mockRestore();
  });

  it("respects rename path identity when marking both sides reviewed", async () => {
    const moveRenamed: CodeMove = {
      id: "move-renamed",
      kind: "exact",
      source: { path: "src/old-name.ts", startLine: 1, endLine: 2 },
      target: { path: "src/new-name.ts", startLine: 10, endLine: 11 },
    };
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: moveRenamed,
      sourceLines: ["a", "b"],
      targetLines: ["a", "b"],
    };
    const session = makeSession({
      headFiles: [makeFile("src/new-name.ts", { oldPath: "src/old-name.ts" })],
    });

    const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

    renderComparison(moveRenamed, comparison, false, vi.fn(), undefined, session);

    const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
    fireEvent.click(checkbox);

    expect(spy).toHaveBeenCalledWith(
      [
        { path: "src/new-name.ts", side: "LEFT", start: 1, end: 2, on: true },
        { path: "src/new-name.ts", side: "RIGHT", start: 10, end: 11, on: true },
      ],
      { expectedBase: "base1", expectedHead: "head1" },
    );
    spy.mockRestore();
  });

  it("inherits whole-file approval: lines show covered and clicking line mark button unmarks", async () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a", "b", "c"],
      targetLines: ["a", "b", "c"],
    };
    const session = makeSession({
      headFiles: [
        makeFile("src/utils.ts", { reviewed: true }),
        makeFile("src/helpers.ts", { reviewed: false }),
      ],
    });

    const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

    renderComparison(exactMove, comparison, false, vi.fn(), undefined, session);

    // Source line 10 should show as covered
    const leftCell = document.querySelector('td.num[data-side="LEFT"]');
    expect(leftCell?.getAttribute("data-reviewed")).toBe("true");

    const leftMarkBtn = leftCell?.querySelector("button.mark-button");
    expect(leftMarkBtn).toBeTruthy();
    expect(leftMarkBtn?.className).toContain("covered reviewed");

    // Clicking it unmarks line 10 on LEFT
    fireEvent.click(leftMarkBtn!);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      [{ path: "src/utils.ts", side: "LEFT", start: 10, end: 10, on: false }],
      { expectedBase: "base1", expectedHead: "head1" },
    );
    spy.mockRestore();
  });

  it("marks an individual line on LEFT without mirroring to RIGHT", async () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: editedMove,
      sourceLines: ["x", "y", "z"],
      targetLines: ["x", "y2", "z", "w"],
    };

    const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

    renderComparison(editedMove, comparison);

    const leftMarkBtn = document.querySelector('td.num[data-side="LEFT"] button.mark-button');
    expect(leftMarkBtn).toBeTruthy();

    fireEvent.click(leftMarkBtn!);
    await new Promise((r) => setTimeout(r, 0));

    // Only LEFT change sent, no RIGHT change
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      [{ path: "src/foo.ts", side: "LEFT", start: 1, end: 1, on: true }],
      { expectedBase: "base1", expectedHead: "head1" },
    );
    spy.mockRestore();
  });

  it("marks an individual line on RIGHT without mirroring to LEFT", async () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: editedMove,
      sourceLines: ["x", "y", "z"],
      targetLines: ["x", "y2", "z", "w"],
    };

    const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

    renderComparison(editedMove, comparison);

    const rightMarkBtns = document.querySelectorAll('td.num[data-side="RIGHT"] button.mark-button');
    expect(rightMarkBtns.length).toBeGreaterThan(0);

    fireEvent.click(rightMarkBtns[0]!);
    await new Promise((r) => setTimeout(r, 0));

    // Only RIGHT change sent, no LEFT change
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      [{ path: "src/bar.ts", side: "RIGHT", start: 20, end: 20, on: true }],
      { expectedBase: "base1", expectedHead: "head1" },
    );
    spy.mockRestore();
  });

  it("shift-clicking marks a range on that side", async () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a", "b", "c"],
      targetLines: ["a", "b", "c"],
    };

    const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

    renderComparison(exactMove, comparison);

    const leftMarkBtns = document.querySelectorAll('td.num[data-side="LEFT"] button.mark-button');
    expect(leftMarkBtns.length).toBe(3);

    // Plain click line 10
    fireEvent.click(leftMarkBtns[0]!);
    expect(spy).toHaveBeenLastCalledWith(
      [{ path: "src/utils.ts", side: "LEFT", start: 10, end: 10, on: true }],
      { expectedBase: "base1", expectedHead: "head1" },
    );

    // Shift click line 12
    fireEvent.click(leftMarkBtns[2]!, { shiftKey: true });
    expect(spy).toHaveBeenLastCalledWith(
      [{ path: "src/utils.ts", side: "LEFT", start: 10, end: 12, on: true }],
      { expectedBase: "base1", expectedHead: "head1" },
    );
    spy.mockRestore();
  });

  it("handles unequal ranges and spacers without rendering mark buttons in empty cells", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: editedMove,
      sourceLines: ["single line"],
      targetLines: ["added line 1", "added line 2"],
    };

    renderComparison(editedMove, comparison);

    // Look for empty cells
    const emptyLeftCells = document.querySelectorAll('td.num.empty[data-side="LEFT"]');
    for (const cell of emptyLeftCells) {
      expect(cell.querySelector("button.mark-button")).toBeNull();
    }
  });

  it("does not leak reviewed attribute to whole row or empty spacer cells in asymmetric/edited moves", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: editedMove,
      sourceLines: ["source line"],
      targetLines: ["target line 1", "target line 2"],
    };
    const marks: MarksPayload = makeMarks(
      {
        "src/foo.ts": { oldLines: [1], newLines: [] },
        "src/bar.ts": { oldLines: [], newLines: [] },
      },
      { base: "base1", head: "head1" },
    );

    renderComparison(editedMove, comparison, false, vi.fn(), marks);

    // 1. Check that the rows have NO data-reviewed attribute
    const rows = document.querySelectorAll("tr[data-move-row]");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.getAttribute("data-reviewed")).toBeNull();
    }

    // 2. Check that covered source cells on row 1 have data-reviewed="true"
    const coveredSourceNum = document.querySelector(
      'td.num[data-side="LEFT"][data-reviewed="true"]',
    );
    const coveredSourceCode = document.querySelector(
      'td.code[data-side="LEFT"][data-reviewed="true"]',
    );
    expect(coveredSourceNum).toBeTruthy();
    expect(coveredSourceCode).toBeTruthy();

    // 3. Check that uncovered target cells and spacer cells have NO data-reviewed attribute
    const uncoveredTargetCode = document.querySelector(
      'td.code[data-side="RIGHT"][data-reviewed="true"]',
    );
    expect(uncoveredTargetCode).toBeNull();

    const emptySpacerCells = document.querySelectorAll("td.empty");
    expect(emptySpacerCells.length).toBeGreaterThan(0);
    for (const cell of emptySpacerCells) {
      expect(cell.getAttribute("data-reviewed")).toBeNull();
    }
  });

  it("displays mutation error banner when marking fails due to stale revisions or error", async () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["a"],
      targetLines: ["a"],
    };

    vi.spyOn(actions, "batchSetMarks").mockRejectedValue(
      new Error("Stale revisions: 409 conflict"),
    );

    renderComparison(exactMove, comparison);

    const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
    fireEvent.click(checkbox);

    // Error banner should appear
    const alert = await screen.findByRole("alert");
    expect(alert).toBeTruthy();
    expect(alert.textContent).toMatch(/Stale revisions: 409 conflict/i);
  });

  describe("surrounding context expansion", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["function test() {", "  return true;", "}"],
      targetLines: ["function test() {", "  return true;", "}"],
    };

    const linesPayload = [
      {
        rev: "base1",
        path: "src/utils.ts",
        from: 7,
        to: 9,
        lines: ["// leading src 7", "// leading src 8", "// leading src 9"],
      },
      {
        rev: "base1",
        path: "src/utils.ts",
        from: 13,
        to: 15,
        lines: ["// trailing src 13", "// trailing src 14", "// trailing src 15"],
      },
      {
        rev: "head1",
        path: "src/helpers.ts",
        from: 47,
        to: 49,
        lines: ["// leading tgt 47", "// leading tgt 48", "// leading tgt 49"],
      },
      {
        rev: "head1",
        path: "src/helpers.ts",
        from: 53,
        to: 55,
        lines: ["// trailing tgt 53", "// trailing tgt 54", "// trailing tgt 55"],
      },
    ];

    it("defaults to move-only and displays context controls (Move only / 3 lines / 12 lines)", () => {
      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      const moveOnlyBtn = screen.getByRole("button", { name: /move only/i });
      const threeLinesBtn = screen.getByRole("button", { name: /3 lines/i });
      const twelveLinesBtn = screen.getByRole("button", { name: /12 lines/i });

      expect(moveOnlyBtn.getAttribute("aria-pressed")).toBe("true");
      expect(threeLinesBtn.getAttribute("aria-pressed")).toBe("false");
      expect(twelveLinesBtn.getAttribute("aria-pressed")).toBe("false");

      // Surrounding lines not rendered initially
      expect(screen.queryByText("// leading src 7")).toBeNull();
      expect(screen.queryByText("// trailing src 13")).toBeNull();
    });

    it("clicking '3 lines' expands surrounding context around both endpoints", () => {
      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      const threeLinesBtn = screen.getByRole("button", { name: /3 lines/i });
      fireEvent.click(threeLinesBtn);

      expect(threeLinesBtn.getAttribute("aria-pressed")).toBe("true");
      expect(screen.getByRole("button", { name: /move only/i }).getAttribute("aria-pressed")).toBe(
        "false",
      );

      // Leading and trailing lines are rendered
      expect(screen.getByText("// leading src 7")).toBeTruthy();
      expect(screen.getByText("// leading tgt 47")).toBeTruthy();
      expect(screen.getByText("// trailing src 13")).toBeTruthy();
      expect(screen.getByText("// trailing tgt 53")).toBeTruthy();

      // Real line numbers
      expect(screen.getByText("7")).toBeTruthy();
      expect(screen.getByText("47")).toBeTruthy();
      expect(screen.getByText("13")).toBeTruthy();
      expect(screen.getByText("53")).toBeTruthy();
    });

    it("renders context lines as neutral with NO mark buttons and NO data-reviewed", () => {
      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      const threeLinesBtn = screen.getByRole("button", { name: /3 lines/i });
      fireEvent.click(threeLinesBtn);

      const contextRows = document.querySelectorAll('tr[data-move-context="true"]');
      expect(contextRows.length).toBe(6); // 3 leading + 3 trailing

      for (const row of contextRows) {
        // Must NOT have add/del tones
        expect(row.className).not.toContain("add");
        expect(row.className).not.toContain("del");
        // Must NOT have data-reviewed attribute
        expect(row.getAttribute("data-reviewed")).toBeNull();
        // Must NOT contain mark button
        expect(row.querySelector("button.mark-button")).toBeNull();
      }
    });

    it("bottom-aligns leading context and top-aligns trailing context when endpoints encounter BOF or EOF", () => {
      // BOF on source: starts at line 1, ends at line 2
      const bofMove: CodeMove = {
        id: "m-bof",
        kind: "exact",
        source: { path: "src/bof.ts", startLine: 1, endLine: 2 },
        target: { path: "src/bof-dest.ts", startLine: 3, endLine: 4 },
      };
      const bofComparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move: bofMove,
        sourceLines: ["line 1", "line 2"],
        targetLines: ["line 1", "line 2"],
      };
      // Target has 2 leading lines (1 and 2), source has 0 (BOF)
      // Source has 1 trailing line (line 3, then EOF clipped from requested 3..5)
      // Target has 2 trailing lines (lines 5 and 6, EOF clipped from requested 5..7)
      const bofLinesPayload = [
        {
          rev: "head1",
          path: "src/bof-dest.ts",
          from: 1,
          to: 2,
          lines: ["tgt 1", "tgt 2"],
        },
        {
          rev: "base1",
          path: "src/bof.ts",
          from: 3,
          to: 5,
          lines: ["src 3"],
        },
        {
          rev: "head1",
          path: "src/bof-dest.ts",
          from: 5,
          to: 7,
          lines: ["tgt 5", "tgt 6"],
        },
      ];

      renderComparison(
        bofMove,
        bofComparison,
        false,
        vi.fn(),
        undefined,
        undefined,
        bofLinesPayload,
      );

      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      const contextRows = document.querySelectorAll('tr[data-move-context="true"]');
      expect(contextRows.length).toBe(4); // 2 leading + 2 trailing

      // Leading row 0: source spacer, target line 1
      const leadingRow0 = contextRows[0]!;
      expect(leadingRow0.querySelector('td.num[data-side="LEFT"]')?.className).toContain("empty");
      expect(leadingRow0.querySelector('td.num[data-side="RIGHT"]')?.textContent).toBe("1");

      // Leading row 1: source spacer, target line 2 (adjacent to moved block)
      const leadingRow1 = contextRows[1]!;
      expect(leadingRow1.querySelector('td.num[data-side="LEFT"]')?.className).toContain("empty");
      expect(leadingRow1.querySelector('td.num[data-side="RIGHT"]')?.textContent).toBe("2");

      // Trailing row 0: source line 3, target line 5 (top-aligned, adjacent to moved block)
      const trailingRow0 = contextRows[2]!;
      expect(trailingRow0.querySelector('td.num[data-side="LEFT"]')?.textContent).toBe("3");
      expect(trailingRow0.querySelector('td.num[data-side="RIGHT"]')?.textContent).toBe("5");

      // Trailing row 1: source spacer (at EOF), target line 6
      const trailingRow1 = contextRows[3]!;
      expect(trailingRow1.querySelector('td.num[data-side="LEFT"]')?.className).toContain("empty");
      expect(trailingRow1.querySelector('td.num[data-side="RIGHT"]')?.textContent).toBe("6");
    });

    it("clicking 'Mark both sides reviewed' with context expanded marks ONLY original move range", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      // Expand to 3 context lines
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
      fireEvent.click(checkbox);

      // Checkbox marks only the original lines 10..12 and 50..52
      expect(spy).toHaveBeenCalledWith(
        [
          { path: "src/utils.ts", side: "LEFT", start: 10, end: 12, on: true },
          { path: "src/helpers.ts", side: "RIGHT", start: 50, end: 52, on: true },
        ],
        { expectedBase: "base1", expectedHead: "head1" },
      );
      spy.mockRestore();
    });

    it("collapses context back to move-only when 'Move only' is clicked", () => {
      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));
      expect(screen.getByText("// leading src 7")).toBeTruthy();

      fireEvent.click(screen.getByRole("button", { name: /move only/i }));
      expect(screen.queryByText("// leading src 7")).toBeNull();
      expect(document.querySelectorAll('tr[data-move-context="true"]').length).toBe(0);
    });

    it("expands and reduces context with + and - buttons", () => {
      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      const moreBtn = screen.getByRole("button", { name: /more context/i });
      const lessBtn = screen.getByRole("button", { name: /less context/i });

      expect(lessBtn.hasAttribute("disabled")).toBe(true);

      // At 0 -> click + sets 3
      fireEvent.click(moreBtn);
      expect(screen.getByRole("button", { name: /3 lines/i }).getAttribute("aria-pressed")).toBe(
        "true",
      );

      // At 3 -> click + sets 12
      fireEvent.click(moreBtn);
      expect(screen.getByRole("button", { name: /12 lines/i }).getAttribute("aria-pressed")).toBe(
        "true",
      );

      // At 12 -> click - returns to 3
      fireEvent.click(lessBtn);
      expect(screen.getByRole("button", { name: /3 lines/i }).getAttribute("aria-pressed")).toBe(
        "true",
      );
    });

    it("keeps moved block visible while context is loading", () => {
      // linesPayload omitted so lines queries stay pending
      renderComparison(exactMove, comparison);

      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      // Moved block is still visible
      expect(screen.getAllByText(/function/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/L10–L12/).length).toBeGreaterThan(0);
    });

    it("keeps moved block visible on context fetch failure and shows retry button", async () => {
      const { client } = renderComparison(exactMove, comparison);

      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      // Simulate a failed line query
      act(() => {
        client.setQueryDefaults(blobLinesPrefix(fixtureRef), {
          queryFn: () => Promise.reject(new Error("Network error")),
          retry: false,
        });
        client.setQueriesData({ queryKey: blobLinesPrefix(fixtureRef) }, undefined);
      });

      // Moved block remains visible
      expect(screen.getAllByText(/function/).length).toBeGreaterThan(0);
      expect(screen.getAllByText(/L10–L12/).length).toBeGreaterThan(0);
    });

    it("resets context expansion back to move-only when review scope changes", () => {
      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));
      expect(screen.getByText("// leading src 7")).toBeTruthy();

      // Change scope in store
      act(() => {
        useUi.setState({ scope: "c123456" });
      });

      // Should have collapsed back to move-only
      expect(screen.queryByText("// leading src 7")).toBeNull();
      expect(screen.getByRole("button", { name: /move only/i }).getAttribute("aria-pressed")).toBe(
        "true",
      );
    });

    it("preserves scroll position when expanding context above while scrolled with deferred API response", async () => {
      let resolveFetch!: (val: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
        const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (urlStr.includes("from=7") && urlStr.includes("to=9")) {
          return fetchPromise;
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rev: "head1",
              path: "src/helpers.ts",
              from: 47,
              to: 49,
              lines: ["// tgt 47", "// tgt 48", "// tgt 49"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      });

      renderComparison(exactMove, comparison);

      const body = document.querySelector("[data-move-comparison-body]");
      expect(body instanceof HTMLElement).toBe(true);
      if (!(body instanceof HTMLElement)) return;

      // Set scrolled state
      Object.defineProperty(body, "scrollTop", {
        writable: true,
        configurable: true,
        value: 100,
      });

      // Mock container bounding rect: top 50, bottom 400
      const bodySpy = vi.spyOn(body, "getBoundingClientRect").mockReturnValue({
        top: 50,
        bottom: 400,
        left: 0,
        right: 500,
        width: 500,
        height: 350,
        x: 0,
        y: 50,
        toJSON: () => {},
      });

      const row10 = document.querySelector('tr[data-left-key="LEFT:10"]');
      expect(row10 instanceof HTMLElement).toBe(true);
      if (!(row10 instanceof HTMLElement)) return;

      let row10Top = 150;
      const initialRows = body.querySelectorAll("tr[data-left-key], tr[data-right-key]");
      initialRows.forEach((tr, i) => {
        vi.spyOn(tr, "getBoundingClientRect").mockImplementation(() => {
          const top = tr === row10 ? row10Top : 150 + i * 20;
          return {
            top,
            bottom: top + 20,
            left: 0,
            right: 500,
            width: 500,
            height: 20,
            x: 0,
            y: top,
            toJSON: () => {},
          };
        });
      });

      // Click 3 lines while source leading is still pending
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      // While request is in-flight, scrollTop must NOT change and anchor must be preserved
      expect(body.scrollTop).toBe(100);

      // Now geometry changes as prepended lines arrive: row10 shifts down by 60px (top becomes 210)
      row10Top = 210;

      // Resolve the deferred fetch
      await act(async () => {
        resolveFetch(
          new Response(
            JSON.stringify({
              rev: "base1",
              path: "src/utils.ts",
              from: 7,
              to: 9,
              lines: ["// src 7", "// src 8", "// src 9"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      });

      // Scroll position must adjust exactly +60px to preserve code reading position (100 + 60 = 160)
      await waitFor(() => expect(body.scrollTop).toBe(160));

      bodySpy.mockRestore();
      fetchSpy.mockRestore();
    });

    it("cancels pending scroll correction when user gestures (wheel) during fetch", async () => {
      let resolveFetch!: (val: Response) => void;
      const fetchPromise = new Promise<Response>((resolve) => {
        resolveFetch = resolve;
      });

      const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation((url) => {
        const urlStr = typeof url === "string" ? url : url instanceof URL ? url.href : url.url;
        if (urlStr.includes("from=7") && urlStr.includes("to=9")) {
          return fetchPromise;
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              rev: "head1",
              path: "src/helpers.ts",
              from: 47,
              to: 49,
              lines: ["// tgt 47", "// tgt 48", "// tgt 49"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      });

      renderComparison(exactMove, comparison);

      const body = document.querySelector("[data-move-comparison-body]");
      expect(body instanceof HTMLElement).toBe(true);
      if (!(body instanceof HTMLElement)) return;

      Object.defineProperty(body, "scrollTop", {
        writable: true,
        configurable: true,
        value: 100,
      });

      const bodySpy = vi.spyOn(body, "getBoundingClientRect").mockReturnValue({
        top: 50,
        bottom: 400,
        left: 0,
        right: 500,
        width: 500,
        height: 350,
        x: 0,
        y: 50,
        toJSON: () => {},
      });

      const row10 = document.querySelector('tr[data-left-key="LEFT:10"]');
      expect(row10 instanceof HTMLElement).toBe(true);
      if (!(row10 instanceof HTMLElement)) return;

      let row10Top = 150;
      const initialRows = body.querySelectorAll("tr[data-left-key], tr[data-right-key]");
      initialRows.forEach((tr, i) => {
        vi.spyOn(tr, "getBoundingClientRect").mockImplementation(() => {
          const top = tr === row10 ? row10Top : 150 + i * 20;
          return {
            top,
            bottom: top + 20,
            left: 0,
            right: 500,
            width: 500,
            height: 20,
            x: 0,
            y: top,
            toJSON: () => {},
          };
        });
      });

      // Click 3 lines
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      // User performs a wheel gesture while lines are fetching
      fireEvent.wheel(body);

      row10Top = 210;

      // Now resolve the deferred lines
      await act(async () => {
        resolveFetch(
          new Response(
            JSON.stringify({
              rev: "base1",
              path: "src/utils.ts",
              from: 7,
              to: 9,
              lines: ["// src 7", "// src 8", "// src 9"],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
        );
      });

      // User wheel gesture cancelled correction, so scrollTop must NOT jump
      expect(body.scrollTop).toBe(100);

      bodySpy.mockRestore();
      fetchSpy.mockRestore();
    });

    it("correctly matches leading and trailing requests for intra-file moves without cross-endpoint collision", () => {
      const intraMove: CodeMove = {
        id: "m-intra",
        kind: "exact",
        source: { path: "src/file.ts", startLine: 20, endLine: 22 },
        target: { path: "src/file.ts", startLine: 5, endLine: 7 },
      };
      const intraComparison: MoveComparisonResponse = {
        base: "base1",
        head: "base1",
        move: intraMove,
        sourceLines: ["source line 20", "source line 21", "source line 22"],
        targetLines: ["target line 5", "target line 6", "target line 7"],
      };

      const intraPayload = [
        // Source leading: 17..19
        {
          rev: "base1",
          path: "src/file.ts",
          from: 17,
          to: 19,
          lines: ["// src lead 17", "// src lead 18", "// src lead 19"],
        },
        // Source trailing: 23..25
        {
          rev: "base1",
          path: "src/file.ts",
          from: 23,
          to: 25,
          lines: ["// src trail 23", "// src trail 24", "// src trail 25"],
        },
        // Target leading: 2..4
        {
          rev: "base1",
          path: "src/file.ts",
          from: 2,
          to: 4,
          lines: ["// tgt lead 2", "// tgt lead 3", "// tgt lead 4"],
        },
        // Target trailing: 8..10
        {
          rev: "base1",
          path: "src/file.ts",
          from: 8,
          to: 10,
          lines: ["// tgt trail 8", "// tgt trail 9", "// tgt trail 10"],
        },
      ];

      renderComparison(
        intraMove,
        intraComparison,
        false,
        vi.fn(),
        undefined,
        undefined,
        intraPayload,
        "base1",
        "base1",
      );

      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      // Source leading lines appear on LEFT side with correct numbering
      expect(screen.getByText("// src lead 17")).toBeTruthy();
      expect(screen.getByText("17")).toBeTruthy();

      // Target leading lines appear on RIGHT side with correct numbering
      expect(screen.getByText("// tgt lead 2")).toBeTruthy();
      expect(screen.getByText("2")).toBeTruthy();

      // Trailing lines
      expect(screen.getByText("// src trail 23")).toBeTruthy();
      expect(screen.getByText("23")).toBeTruthy();
      expect(screen.getByText("// tgt trail 8")).toBeTruthy();
      expect(screen.getByText("8")).toBeTruthy();
    });
  });

  describe("moved block framing and boundary outline", () => {
    const comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: exactMove,
      sourceLines: ["function test() {", "  return true;", "}"],
      targetLines: ["function test() {", "  return true;", "}"],
    };

    const linesPayload = [
      {
        rev: "base1",
        path: "src/utils.ts",
        from: 7,
        to: 9,
        lines: ["// leading src 7", "// leading src 8", "// leading src 9"],
      },
      {
        rev: "base1",
        path: "src/utils.ts",
        from: 13,
        to: 15,
        lines: ["// trailing src 13", "// trailing src 14", "// trailing src 15"],
      },
      {
        rev: "head1",
        path: "src/helpers.ts",
        from: 47,
        to: 49,
        lines: ["// leading tgt 47", "// leading tgt 48", "// leading tgt 49"],
      },
      {
        rev: "head1",
        path: "src/helpers.ts",
        from: 53,
        to: 55,
        lines: ["// trailing tgt 53", "// trailing tgt 54", "// trailing tgt 55"],
      },
    ];

    it("renders start and end boundary rows around the moved block with accessible labels", () => {
      renderComparison(exactMove, comparison);

      const startBoundary = document.querySelector('tr[data-boundary="start"]');
      const endBoundary = document.querySelector('tr[data-boundary="end"]');
      expect(startBoundary).toBeTruthy();
      expect(endBoundary).toBeTruthy();

      // Check colSpan on boundary cells
      const startCell = startBoundary?.querySelector("td");
      const endCell = endBoundary?.querySelector("td");
      expect(startCell?.colSpan).toBe(4);
      expect(endCell?.colSpan).toBe(4);

      // Accessible labels
      expect(startCell?.textContent).toContain("Moved block");
      expect(endCell?.textContent).toContain("End of moved block");

      // Icon is decorative and has aria-hidden
      const icon = startCell?.querySelector("svg");
      expect(icon).toBeTruthy();
      expect(icon?.getAttribute("aria-hidden")).toBe("true");

      // Boundary rows do NOT have code line keys (so binary search anchor resolver ignores them)
      expect(startBoundary?.getAttribute("data-left-key")).toBeNull();
      expect(startBoundary?.getAttribute("data-right-key")).toBeNull();
      expect(endBoundary?.getAttribute("data-left-key")).toBeNull();
      expect(endBoundary?.getAttribute("data-right-key")).toBeNull();
    });

    it("frames only the moved region: leading context is before start and trailing context is after end", () => {
      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      // Expand to 3 context lines
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      const tbody = document.querySelector("tbody");
      expect(tbody).toBeTruthy();
      const allDomRows = Array.from(tbody?.children ?? []);

      const startIndex = allDomRows.findIndex((r) => r.getAttribute("data-boundary") === "start");
      const endIndex = allDomRows.findIndex((r) => r.getAttribute("data-boundary") === "end");

      expect(startIndex).toBeGreaterThan(0);
      expect(endIndex).toBeGreaterThan(startIndex);

      // All rows before startIndex must be context rows
      const leadingRows = allDomRows.slice(0, startIndex);
      expect(leadingRows.length).toBe(3);
      for (const row of leadingRows) {
        expect(row.getAttribute("data-move-context")).toBe("true");
        // Excluded from boundary outline
        expect(
          row.querySelector('td.num[data-side="LEFT"]')?.hasAttribute("data-moved-num-left"),
        ).toBe(false);
        expect(
          row.querySelector('td.code[data-side="RIGHT"]')?.hasAttribute("data-moved-code-right"),
        ).toBe(false);
      }

      // Rows between start and end must be moved block rows
      const movedBlockRows = allDomRows.slice(startIndex + 1, endIndex);
      expect(movedBlockRows.length).toBe(3);
      for (const row of movedBlockRows) {
        expect(row.hasAttribute("data-move-context")).toBe(false);
        // Has outline styling on leftmost and rightmost cells
        const leftCell = row.querySelector('td.num[data-side="LEFT"]');
        const rightCell = row.querySelector('td.code[data-side="RIGHT"]');
        expect(leftCell?.getAttribute("data-moved-num-left")).toBe("true");
        expect(rightCell?.getAttribute("data-moved-code-right")).toBe("true");
      }

      // All rows after endIndex must be trailing context rows
      const trailingRows = allDomRows.slice(endIndex + 1);
      expect(trailingRows.length).toBe(3);
      for (const row of trailingRows) {
        expect(row.getAttribute("data-move-context")).toBe("true");
        expect(
          row.querySelector('td.num[data-side="LEFT"]')?.hasAttribute("data-moved-num-left"),
        ).toBe(false);
        expect(
          row.querySelector('td.code[data-side="RIGHT"]')?.hasAttribute("data-moved-code-right"),
        ).toBe(false);
      }
    });

    it("keeps aligned spacers inside move within the frame and context spacers outside", () => {
      // Asymmetric move with unequal lengths: source has 1 line, target has 2 lines
      const asymmetricMove: CodeMove = {
        id: "m-asym",
        kind: "edited",
        source: { path: "src/asym.ts", startLine: 3, endLine: 3 },
        target: { path: "src/asym-dest.ts", startLine: 1, endLine: 2 },
      };
      const asymComparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move: asymmetricMove,
        sourceLines: ["only line"],
        targetLines: ["dest 1", "dest 2"],
      };
      // BOF on target leading (target starts at line 1 so 0 leading, source has 2 leading: lines 1..2)
      const bofLinesPayload = [
        {
          rev: "base1",
          path: "src/asym.ts",
          from: 1,
          to: 2,
          lines: ["src lead 1", "src lead 2"],
        },
        {
          rev: "base1",
          path: "src/asym.ts",
          from: 4,
          to: 6,
          lines: ["src trail 4"],
        },
        {
          rev: "head1",
          path: "src/asym-dest.ts",
          from: 3,
          to: 5,
          lines: ["tgt trail 3", "tgt trail 4"],
        },
      ];

      renderComparison(
        asymmetricMove,
        asymComparison,
        false,
        vi.fn(),
        undefined,
        undefined,
        bofLinesPayload,
      );

      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      const tbody = document.querySelector("tbody");
      expect(tbody).toBeTruthy();
      const allDomRows = Array.from(tbody?.children ?? []);

      const startIndex = allDomRows.findIndex((r) => r.getAttribute("data-boundary") === "start");
      const endIndex = allDomRows.findIndex((r) => r.getAttribute("data-boundary") === "end");

      // 1. Context spacers (leading target spacer due to BOF) are in leading rows before startIndex
      const leadingRows = allDomRows.slice(0, startIndex);
      expect(leadingRows.length).toBe(2);
      // Target cell in leading row is empty context spacer outside frame
      const contextSpacerCell = leadingRows[0]?.querySelector('td.num[data-side="RIGHT"]');
      expect(contextSpacerCell?.classList.contains("empty")).toBe(true);
      expect(contextSpacerCell?.hasAttribute("data-moved-code-right")).toBe(false);

      // 2. Aligned spacer inside the move (source spacer for 2nd target line) is INSIDE the boundary rows
      const moveRows = allDomRows.slice(startIndex + 1, endIndex);
      expect(moveRows.length).toBe(2);
      const moveSpacerRow = moveRows[1]!;
      const moveSpacerLeftCell = moveSpacerRow.querySelector('td.num[data-side="LEFT"]');
      expect(moveSpacerLeftCell?.classList.contains("empty")).toBe(true);
      // Move spacer still carries the left outline framing of the moved block
      expect(moveSpacerLeftCell?.getAttribute("data-moved-num-left")).toBe("true");
    });

    it("preserves review marking semantics strictly constrained to the move lines", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);

      renderComparison(exactMove, comparison, false, vi.fn(), undefined, undefined, linesPayload);

      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      // 1. Mark both sides reviewed checkbox only marks the original move range
      const checkbox = screen.getByRole("checkbox", { name: /mark both sides reviewed/i });
      fireEvent.click(checkbox);
      expect(spy).toHaveBeenCalledWith(
        [
          { path: "src/utils.ts", side: "LEFT", start: 10, end: 12, on: true },
          { path: "src/helpers.ts", side: "RIGHT", start: 50, end: 52, on: true },
        ],
        { expectedBase: "base1", expectedHead: "head1" },
      );

      // 2. Boundary rows do not contain mark buttons
      const startBoundary = document.querySelector('tr[data-boundary="start"]');
      const endBoundary = document.querySelector('tr[data-boundary="end"]');
      expect(startBoundary?.querySelector("button.mark-button")).toBeNull();
      expect(endBoundary?.querySelector("button.mark-button")).toBeNull();

      // 3. Context rows do not contain mark buttons
      const contextRows = document.querySelectorAll('tr[data-move-context="true"]');
      for (const row of contextRows) {
        expect(row.querySelector("button.mark-button")).toBeNull();
      }

      // 4. Moved rows still have functional mark buttons
      const movedLeftButtons = document.querySelectorAll(
        'tr[data-move-row]:not([data-move-context="true"]) td.num[data-side="LEFT"] button.mark-button',
      );
      expect(movedLeftButtons.length).toBe(3);
      fireEvent.click(movedLeftButtons[0]!);
      expect(spy).toHaveBeenLastCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 10, end: 10, on: true }],
        { expectedBase: "base1", expectedHead: "head1" },
      );

      spy.mockRestore();
    });
  });

  describe("partial boundary lines (RFC §1 & §2)", () => {
    const partialMove: CodeMove = {
      id: "move-partial",
      kind: "exact",
      source: {
        path: "src/utils.ts",
        startLine: 10,
        endLine: 12,
        startColumn: 13, // drops line 10 from full moves; prefix is chars 1..12
        endColumn: 11, // drops line 12 from full moves; suffix is chars 12..
      },
      target: {
        path: "src/helpers.ts",
        startLine: 50,
        endLine: 52,
        startColumn: 13,
        endColumn: 11,
      },
    };

    const partialComparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: partialMove,
      sourceLines: [
        "const arr = [{ foo: 1,", // L10 (startCol 13 points to '[')
        "  bar: 2,", // L11 (middle, fully moved)
        "  baz: 5 }].map(a => {", // L12 (endCol 11 points to ']')
      ],
      targetLines: [
        "const arr = [{ foo: 1,", // L50
        "  bar: 2,", // L51
        "  baz: 5 }].map(a => {", // L52
      ],
    };

    it("renders surviving text de-emphasized and outside the outline on a move with columns", () => {
      renderComparison(partialMove, partialComparison);

      // Start line (L10 LEFT):
      const leftRow10 = document.querySelector('tr[data-left-key="LEFT:10"]');
      expect(leftRow10).toBeTruthy();
      const codeCell10 = leftRow10?.querySelector('td.code[data-side="LEFT"]');
      expect(codeCell10).toBeTruthy();

      // Surviving prefix must be present with surviving code styling
      const prefixEl = codeCell10?.querySelector('[data-surviving-text="prefix"]');
      expect(prefixEl).toBeTruthy();
      expect(prefixEl?.textContent).toBe("const arr = ");

      // Moved slice must be present
      const movedEl10 = codeCell10?.querySelector("[data-moved-slice]");
      expect(movedEl10).toBeTruthy();
      expect(movedEl10?.textContent).toBe("[{ foo: 1,");

      // Start line num gutter cell must NOT have movedNumLeft because prefix is outside outline
      const numCell10 = leftRow10?.querySelector('td.num[data-side="LEFT"]');
      expect(numCell10?.hasAttribute("data-moved-num-left")).toBe(false);

      // Middle line (L11): fully moved, has movedNumLeft and movedCodeRight
      const leftRow11 = document.querySelector('tr[data-left-key="LEFT:11"]');
      expect(
        leftRow11?.querySelector('td.num[data-side="LEFT"]')?.getAttribute("data-moved-num-left"),
      ).toBe("true");
      expect(
        leftRow11
          ?.querySelector('td.code[data-side="RIGHT"]')
          ?.getAttribute("data-moved-code-right"),
      ).toBe("true");

      // End line (L12 LEFT & RIGHT):
      const rightRow12 = document.querySelector('tr[data-right-key="RIGHT:52"]');
      expect(rightRow12).toBeTruthy();
      const codeCell52 = rightRow12?.querySelector('td.code[data-side="RIGHT"]');

      // Surviving suffix must be present with surviving code styling
      const suffixEl = codeCell52?.querySelector('[data-surviving-text="suffix"]');
      expect(suffixEl).toBeTruthy();
      expect(suffixEl?.textContent).toBe(".map(a => {");

      // Moved slice must be present
      const movedEl52 = codeCell52?.querySelector("[data-moved-slice]");
      expect(movedEl52).toBeTruthy();
      expect(movedEl52?.textContent).toBe("  baz: 5 }]");

      // End code cell on RIGHT must NOT have movedCodeRight because suffix is outside outline
      expect(codeCell52?.hasAttribute("data-moved-code-right")).toBe(false);
    });

    it("confines intra-line pair highlight to the moved slice only", () => {
      const editedPartialMove: CodeMove = {
        id: "move-edited-partial",
        kind: "edited",
        source: {
          path: "src/utils.ts",
          startLine: 10,
          endLine: 10,
          startColumn: 13,
        },
        target: {
          path: "src/helpers.ts",
          startLine: 50,
          endLine: 50,
          startColumn: 20,
        },
      };

      const editedComparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move: editedPartialMove,
        // Notice surviving prefixes differ: "const arr = " vs "export const arr = "
        // But moved slices differ inside: "[{ foo: 1 }];" vs "[{ foo: 2 }];"
        sourceLines: ["const arr = [{ foo: 1 }];"],
        targetLines: ["export const arr = [{ foo: 2 }];"],
      };

      renderComparison(editedPartialMove, editedComparison);

      const leftCodeCell = document.querySelector(
        'tr[data-left-key="LEFT:10"] td.code[data-side="LEFT"]',
      );
      const rightCodeCell = document.querySelector(
        'tr[data-right-key="RIGHT:50"] td.code[data-side="RIGHT"]',
      );

      const leftPrefix = leftCodeCell?.querySelector('[data-surviving-text="prefix"]');
      const rightPrefix = rightCodeCell?.querySelector('[data-surviving-text="prefix"]');
      expect(leftPrefix?.textContent).toBe("const arr = ");
      expect(rightPrefix?.textContent).toBe("export const arr = ");

      // Surviving prefixes MUST NOT have any diff marks (<mark>)
      expect(leftPrefix?.querySelector("mark")).toBeNull();
      expect(rightPrefix?.querySelector("mark")).toBeNull();

      // But the moved slice DOES have the intraline mark for the edited value
      const leftMoved = leftCodeCell?.querySelector("[data-moved-slice]");
      const rightMoved = rightCodeCell?.querySelector("[data-moved-slice]");
      expect(leftMoved?.textContent).toBe("[{ foo: 1 }];");
      expect(rightMoved?.textContent).toBe("[{ foo: 2 }];");
      expect(leftMoved?.querySelector("mark")).toBeTruthy();
      expect(rightMoved?.querySelector("mark")).toBeTruthy();
    });

    it("renders whole-line moves unchanged with no extra wrapper spans", () => {
      const wholeMove: CodeMove = {
        id: "move-whole",
        kind: "exact",
        source: { path: "src/utils.ts", startLine: 10, endLine: 11 },
        target: { path: "src/helpers.ts", startLine: 50, endLine: 51 },
      };
      const wholeComparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move: wholeMove,
        sourceLines: ["line 1", "line 2"],
        targetLines: ["line 1", "line 2"],
      };

      renderComparison(wholeMove, wholeComparison);

      // No partial wrappers in whole-line moves
      expect(document.querySelector("[data-surviving-text]")).toBeNull();
      expect(document.querySelector("[data-moved-slice]")).toBeNull();

      // Normal code-body span structure is maintained
      const codeBodies = document.querySelectorAll(".code-body");
      expect(codeBodies.length).toBeGreaterThan(0);
      for (const cb of codeBodies) {
        expect(cb.children.length).toBe(1);
      }
    });

    it("disables the per-line toggle on partial boundary rows with the stated reason", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(partialMove, partialComparison);

      const expectedReason = "Only part of this line moved — review it in the file diff.";

      // Line 10 LEFT is a partial row (startColumn 13)
      const leftBtn10 = document.querySelector<HTMLButtonElement>(
        'tr[data-left-key="LEFT:10"] td.num[data-side="LEFT"] button.mark-button',
      );
      expect(leftBtn10).toBeTruthy();
      expect(leftBtn10?.disabled).toBe(true);
      expect(leftBtn10?.getAttribute("title")).toBe(expectedReason);
      expect(leftBtn10?.getAttribute("aria-label")).toBe(expectedReason);

      // Clicking it does NOT trigger batchSetMarks
      fireEvent.click(leftBtn10!);
      expect(spy).not.toHaveBeenCalled();

      // Line 11 LEFT is a fully-moved row -> button is NOT disabled
      const leftBtn11 = document.querySelector<HTMLButtonElement>(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"] button.mark-button',
      );
      expect(leftBtn11).toBeTruthy();
      expect(leftBtn11?.disabled).toBe(false);

      // Clicking line 11 DOES trigger batchSetMarks
      fireEvent.click(leftBtn11!);
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 11, on: true }],
        { expectedBase: "base1", expectedHead: "head1" },
      );

      // Line 12 LEFT is a partial row (endColumn 11) -> button is disabled
      const leftBtn12 = document.querySelector<HTMLButtonElement>(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"] button.mark-button',
      );
      expect(leftBtn12?.disabled).toBe(true);
      expect(leftBtn12?.getAttribute("title")).toBe(expectedReason);

      // Line 52 RIGHT is a partial row (endColumn 11) -> button is disabled
      const rightBtn52 = document.querySelector<HTMLButtonElement>(
        'tr[data-right-key="RIGHT:52"] td.num[data-side="RIGHT"] button.mark-button',
      );
      expect(rightBtn52?.disabled).toBe(true);
      expect(rightBtn52?.getAttribute("title")).toBe(expectedReason);

      spy.mockRestore();
    });

    it("disables 'Mark both sides reviewed' checkbox when move is entirely partial", () => {
      const fullyPartialMove: CodeMove = {
        id: "move-all-partial",
        kind: "exact",
        source: { path: "src/utils.ts", startLine: 10, endLine: 10, startColumn: 13 },
        target: { path: "src/helpers.ts", startLine: 50, endLine: 50, startColumn: 13 },
      };
      const comparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move: fullyPartialMove,
        sourceLines: ["const arr = [1];"],
        targetLines: ["const arr = [1];"],
      };

      renderComparison(fullyPartialMove, comparison);

      const checkbox = screen.getByRole("checkbox", { name: /partial|mark both sides reviewed/i });
      expect(checkbox.hasAttribute("disabled")).toBe(true);
    });
  });

  describe("gutter drag range marking in Compare dialog", () => {
    const dragMove: CodeMove = {
      id: "move-drag-test",
      kind: "exact",
      source: {
        path: "src/utils.ts",
        startLine: 10,
        endLine: 14,
        startColumn: 13, // line 10 is partial; lines 11..14 fully moved
      },
      target: {
        path: "src/helpers.ts",
        startLine: 50,
        endLine: 54,
        endColumn: 15, // line 54 is partial; lines 50..53 fully moved
      },
    };

    const dragComparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: dragMove,
      sourceLines: [
        "const arr = [", // 10 (partial)
        "  item1,", // 11
        "  item2,", // 12
        "  item3,", // 13
        "  item4,", // 14
      ],
      targetLines: [
        "  item1,", // 50
        "  item2,", // 51
        "  item3,", // 52
        "  item4,", // 53
        "  item5, ];", // 54 (partial)
      ],
    };

    const contextLinesPayload = [
      {
        rev: "base1",
        path: "src/utils.ts",
        from: 7,
        to: 9,
        lines: ["// ctx 7", "// ctx 8", "// ctx 9"],
      },
      {
        rev: "head1",
        path: "src/helpers.ts",
        from: 47,
        to: 49,
        lines: ["// ctx tgt 47", "// ctx tgt 48", "// ctx tgt 49"],
      },
    ];

    it("dragging across several rows on one side marks that inclusive range in ONE batched write", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(dragMove, dragComparison);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;
      const cell13 = document.querySelector(
        'tr[data-left-key="LEFT:13"] td.num[data-side="LEFT"]',
      )!;
      expect(cell11).toBeTruthy();
      expect(cell12).toBeTruthy();
      expect(cell13).toBeTruthy();

      // Start drag at line 11
      fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(cell12, { button: 0, buttons: 1 });
      fireEvent.mouseEnter(cell13, { button: 0, buttons: 1 });
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 13, on: true }],
        { expectedBase: "base1", expectedHead: "head1" },
      );
      spy.mockRestore();
    });

    it("a drag spanning a partial boundary line marks the other lines and skips it", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(dragMove, dragComparison);

      const cell10 = document.querySelector(
        'tr[data-left-key="LEFT:10"] td.num[data-side="LEFT"]',
      )!;
      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;
      expect(cell10).toBeTruthy();
      expect(cell11).toBeTruthy();
      expect(cell12).toBeTruthy();

      // Start drag on line 12 and drag upwards past line 11 to line 10 (partial boundary)
      fireEvent.pointerDown(cell12, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(cell11, { button: 0, buttons: 1 });
      fireEvent.mouseEnter(cell10, { button: 0, buttons: 1 });
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

      // Partial line 10 is skipped; range clamped to fully-moved lines 11..12
      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 12, on: true }],
        { expectedBase: "base1", expectedHead: "head1" },
      );
      spy.mockRestore();
    });

    it("a drag on the left side leaves the right side's coverage untouched", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(dragMove, dragComparison);

      const leftCell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const rightCell52 = document.querySelector(
        'tr[data-right-key="RIGHT:52"] td.num[data-side="RIGHT"]',
      )!;
      const leftCell13 = document.querySelector(
        'tr[data-left-key="LEFT:13"] td.num[data-side="LEFT"]',
      )!;

      fireEvent.pointerDown(leftCell11, { button: 0, buttons: 1, pointerId: 1 });
      // Pointer crosses to the right side
      fireEvent.mouseEnter(rightCell52, { button: 0, buttons: 1 });
      // Pointer moves back to left side line 13
      fireEvent.mouseEnter(leftCell13, { button: 0, buttons: 1 });
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

      expect(spy).toHaveBeenCalledTimes(1);
      // Committed batch only has LEFT side changes for src/utils.ts
      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 13, on: true }],
        { expectedBase: "base1", expectedHead: "head1" },
      );
      spy.mockRestore();
    });

    it("a drag starting on a context row does nothing", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(
        dragMove,
        dragComparison,
        false,
        vi.fn(),
        undefined,
        undefined,
        contextLinesPayload,
      );

      // Expand context lines
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      const contextCell = document.querySelector(
        'tr[data-left-key="LEFT:9"] td.num[data-side="LEFT"]',
      )!;
      const movedCell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      expect(contextCell).toBeTruthy();
      expect(movedCell11).toBeTruthy();

      // Start drag on context line 9
      fireEvent.pointerDown(contextCell, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(movedCell11, { button: 0, buttons: 1 });
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

      expect(spy).not.toHaveBeenCalled();
      expect(document.documentElement.dataset.gutterDragging).toBeUndefined();
      spy.mockRestore();
    });

    it("a drag starting on a covered line unmarks the range", async () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      const marksPayload: MarksPayload = makeMarks(
        {
          "src/utils.ts": { oldLines: [11, 12, 13], newLines: [] },
        },
        { base: "base1", head: "head1" },
      );

      renderComparison(dragMove, dragComparison, false, vi.fn(), marksPayload);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;
      const cell13 = document.querySelector(
        'tr[data-left-key="LEFT:13"] td.num[data-side="LEFT"]',
      )!;

      // Line 11 is covered -> drag intent should be unmark (on: false)
      fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(cell12, { button: 0, buttons: 1 });
      fireEvent.mouseEnter(cell13, { button: 0, buttons: 1 });
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 13, on: false }],
        { expectedBase: "base1", expectedHead: "head1" },
      );
      spy.mockRestore();
    });

    it("the dialog closing mid-drag cleans up with no leaked window listeners or stuck dataset flag", async () => {
      const onClose = vi.fn();
      renderComparison(dragMove, dragComparison, false, onClose);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;

      fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(cell12, { button: 0, buttons: 1 });

      expect(document.documentElement.dataset.gutterDragging).toBe("true");

      // Press Escape to dismiss dialog mid-drag
      fireEvent.keyDown(document, { key: "Escape" });

      expect(document.documentElement.dataset.gutterDragging).toBeUndefined();

      // Subsequent pointer up on window does not throw or trigger mark actions
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      expect(spy).not.toHaveBeenCalled();
      spy.mockRestore();
    });

    it("suppresses the trailing click deterministically even well after the drag, and honours the subsequent click", async () => {
      vi.useFakeTimers();
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(dragMove, dragComparison);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;
      const markBtn12 = cell12.querySelector("button.mark-button")!;

      // 1. Drag line 11 -> 12
      fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(cell12, { button: 0, buttons: 1 });
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

      expect(spy).toHaveBeenCalledTimes(1);
      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 12, on: true }],
        { expectedBase: "base1", expectedHead: "head1" },
      );

      // Advance timers far past any heuristic window (10 seconds)
      vi.advanceTimersByTime(10_000);

      // Trailing click arrives on cell 12 button well after the drag
      fireEvent.click(markBtn12);

      // It must be suppressed — batchSetMarks should NOT have been called again
      expect(spy).toHaveBeenCalledTimes(1);

      // The next deliberate click on markBtn12 must be honoured
      fireEvent.click(markBtn12);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(spy).toHaveBeenLastCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 12, end: 12, on: true }],
        { expectedBase: "base1", expectedHead: "head1" },
      );

      vi.useRealTimers();
      spy.mockRestore();
    });

    it("with the comparison dialog open, hovering inside the dialog does not bubble mouseover to parent React tree", () => {
      const parentOverSpy = vi.fn();

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      const session = makeSession();
      client.setQueryData(sessionKey(fixtureRef), session);
      client.setQueryData(
        moveComparisonKey(fixtureRef, "unbound", dragMove.id, "head", "base1", "head1"),
        dragComparison,
      );

      render(
        <div onMouseOver={parentOverSpy}>
          <QueryClientProvider client={client}>
            <MoveComparison
              move={dragMove}
              expectedBase="base1"
              expectedHead="head1"
              onClose={vi.fn()}
            />
          </QueryClientProvider>
        </div>,
      );

      const dialogRow = document.querySelector("tr[data-move-row]")!;
      expect(dialogRow).toBeTruthy();

      // Hover over row inside dialog
      fireEvent.mouseOver(dialogRow);

      // Bubbling mouseover must be stopped at the dialog boundary
      expect(parentOverSpy).not.toHaveBeenCalled();
    });

    it("hovering a gutter cell inside the dialog delivers drag-extension to the dialog's own handler", () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(dragMove, dragComparison);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;

      fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });
      expect(document.documentElement.dataset.gutterDragging).toBeUndefined();

      // Hovering cell 12 must deliver drag-extension to dialog handler, setting gutterDragging
      fireEvent.mouseEnter(cell12, { button: 0, buttons: 1 });
      expect(document.documentElement.dataset.gutterDragging).toBe("true");

      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      expect(spy).toHaveBeenCalledWith(
        [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 12, on: true }],
        { expectedBase: "base1", expectedHead: "head1" },
      );
      spy.mockRestore();
    });

    it("dragging over a range paints the in-progress class on exactly those gutter cells on that side, and none on the other side", () => {
      renderComparison(dragMove, dragComparison);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;
      const cell13 = document.querySelector(
        'tr[data-left-key="LEFT:13"] td.num[data-side="LEFT"]',
      )!;
      const cell14 = document.querySelector(
        'tr[data-left-key="LEFT:14"] td.num[data-side="LEFT"]',
      )!;
      const rightCell50 = document.querySelector(
        'tr[data-right-key="RIGHT:50"] td.num[data-side="RIGHT"]',
      )!;
      const rightCell51 = document.querySelector(
        'tr[data-right-key="RIGHT:51"] td.num[data-side="RIGHT"]',
      )!;

      // Start drag at line 11, drag across 12 and 13
      fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(cell12, { button: 0, buttons: 1 });
      fireEvent.mouseEnter(cell13, { button: 0, buttons: 1 });

      // In-progress highlight must be present on dragged cells 11, 12, 13
      expect(cell11.classList.contains("range-selected")).toBe(true);
      expect(cell12.classList.contains("range-selected")).toBe(true);
      expect(cell13.classList.contains("range-selected")).toBe(true);

      // Must NOT be present on undragged cell 14
      expect(cell14.classList.contains("range-selected")).toBe(false);

      // Must NOT be present on any right-side cells
      expect(rightCell50.classList.contains("range-selected")).toBe(false);
      expect(rightCell51.classList.contains("range-selected")).toBe(false);

      // Clean up drag
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
    });

    it("a partial boundary line and a context row inside the dragged span do NOT paint", () => {
      renderComparison(
        dragMove,
        dragComparison,
        false,
        vi.fn(),
        undefined,
        undefined,
        contextLinesPayload,
      );

      // Expand context lines to expose context row 9
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      const contextCell9 = document.querySelector(
        'tr[data-left-key="LEFT:9"] td.num[data-side="LEFT"]',
      )!;
      const partialCell10 = document.querySelector(
        'tr[data-left-key="LEFT:10"] td.num[data-side="LEFT"]',
      )!;
      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;

      expect(contextCell9).toBeTruthy();
      expect(partialCell10).toBeTruthy();

      // Establish a selection span that covers lines 9 through 12
      act(() => {
        beginLineSelection("src/utils.ts", "LEFT", 12, false);
        dragLineSelection("src/utils.ts", "LEFT", 9);
      });

      // Valid fully-moved lines 11 and 12 MUST paint
      expect(cell11.classList.contains("range-selected")).toBe(true);
      expect(cell12.classList.contains("range-selected")).toBe(true);

      // Partial boundary line 10 and context line 9 inside the span must NOT paint
      expect(partialCell10.classList.contains("range-selected")).toBe(false);
      expect(contextCell9.classList.contains("range-selected")).toBe(false);

      // Clean up selection
      act(() => {
        clearLineSelection();
      });
    });

    it("the highlight is gone after release", () => {
      renderComparison(dragMove, dragComparison);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;
      const cell13 = document.querySelector(
        'tr[data-left-key="LEFT:13"] td.num[data-side="LEFT"]',
      )!;

      // Drag 11 -> 13
      fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(cell12, { button: 0, buttons: 1 });
      fireEvent.mouseEnter(cell13, { button: 0, buttons: 1 });

      expect(cell11.classList.contains("range-selected")).toBe(true);
      expect(cell12.classList.contains("range-selected")).toBe(true);
      expect(cell13.classList.contains("range-selected")).toBe(true);

      // Release pointer
      fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

      // Highlight must clear on release
      expect(cell11.classList.contains("range-selected")).toBe(false);
      expect(cell12.classList.contains("range-selected")).toBe(false);
      expect(cell13.classList.contains("range-selected")).toBe(false);
    });

    it("single-jump pointermove directly to distant cell highlights intermediate lines and commits full range", () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(dragMove, dragComparison);

      const cell11 = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;
      const cell13 = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:13"] td.num[data-side="LEFT"]',
      )!;

      const origEfp = document.elementFromPoint?.bind(document);
      document.elementFromPoint = (x, y) => {
        if (x === 10 && y === 130) return cell13;
        return null;
      };

      try {
        // Start drag on line 11
        fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });

        // Simulate single jump pointermove straight to line 13 coordinates
        fireEvent.pointerMove(window, {
          button: 0,
          buttons: 1,
          pointerId: 1,
          clientX: 10,
          clientY: 130,
        });

        // In a browser, setPointerCapture on cell11 causes synthetic mouseEnter on cell11
        fireEvent.mouseEnter(cell11, { button: 0, buttons: 1 });

        // Intermediate line 12 and endpoints 11 and 13 MUST all be selected
        expect(cell11.classList.contains("range-selected")).toBe(true);
        expect(cell12.classList.contains("range-selected")).toBe(true);
        expect(cell13.classList.contains("range-selected")).toBe(true);

        // Release
        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

        expect(spy).toHaveBeenCalledWith(
          [{ path: "src/utils.ts", side: "LEFT", start: 11, end: 13, on: true }],
          expect.any(Object),
        );
      } finally {
        spy.mockRestore();
        document.elementFromPoint = origEfp;
      }
    });

    it("the highlight is gone if the drag is cancelled", () => {
      renderComparison(dragMove, dragComparison);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;

      // Drag 11 -> 12
      fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });
      fireEvent.mouseEnter(cell12, { button: 0, buttons: 1 });

      expect(cell11.classList.contains("range-selected")).toBe(true);
      expect(cell12.classList.contains("range-selected")).toBe(true);

      // Cancel pointer gesture
      fireEvent.pointerCancel(window);

      // Highlight must be gone
      expect(cell11.classList.contains("range-selected")).toBe(false);
      expect(cell12.classList.contains("range-selected")).toBe(false);
    });

    it("drives drag via onWindowPointerMove and elementFromPoint like a real browser", () => {
      renderComparison(dragMove, dragComparison);

      const cell11 = document.querySelector(
        'tr[data-left-key="LEFT:11"] td.num[data-side="LEFT"]',
      )!;
      const cell12 = document.querySelector(
        'tr[data-left-key="LEFT:12"] td.num[data-side="LEFT"]',
      )!;
      const cell13 = document.querySelector(
        'tr[data-left-key="LEFT:13"] td.num[data-side="LEFT"]',
      )!;

      withMockElementFromPoint((setHit) => {
        setHit(cell11);
        fireEvent.pointerDown(cell11, { button: 0, buttons: 1, pointerId: 1 });

        // Move to cell 12
        setHit(cell12);
        fireEvent.pointerMove(window, { clientX: 10, clientY: 50, pointerId: 1 });

        // Move to cell 13
        setHit(cell13);
        fireEvent.pointerMove(window, { clientX: 10, clientY: 75, pointerId: 1 });

        expect(cell11.classList.contains("range-selected")).toBe(true);
        expect(cell12.classList.contains("range-selected")).toBe(true);
        expect(cell13.classList.contains("range-selected")).toBe(true);

        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      });
    });

    it("drives drag on the RIGHT side via onWindowPointerMove under the destination path", () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(dragMove, dragComparison);

      const cell50 = document.querySelector(
        'tr[data-right-key="RIGHT:50"] td.num[data-side="RIGHT"]',
      )!;
      const cell51 = document.querySelector(
        'tr[data-right-key="RIGHT:51"] td.num[data-side="RIGHT"]',
      )!;
      const cell52 = document.querySelector(
        'tr[data-right-key="RIGHT:52"] td.num[data-side="RIGHT"]',
      )!;

      withMockElementFromPoint((setHit) => {
        setHit(cell50);
        fireEvent.pointerDown(cell50, { button: 0, buttons: 1, pointerId: 1 });
        setHit(cell51);
        fireEvent.pointerMove(window, { clientX: 200, clientY: 50, pointerId: 1 });
        setHit(cell52);
        fireEvent.pointerMove(window, { clientX: 200, clientY: 75, pointerId: 1 });

        // Must highlight destination cells under src/helpers.ts
        expect(cell50.classList.contains("range-selected")).toBe(true);
        expect(cell51.classList.contains("range-selected")).toBe(true);
        expect(cell52.classList.contains("range-selected")).toBe(true);

        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(
          [{ path: "src/helpers.ts", side: "RIGHT", start: 50, end: 52, on: true }],
          { expectedBase: "base1", expectedHead: "head1" },
        );
      });
      spy.mockRestore();
    });

    const block2to5Move: CodeMove = {
      id: "move-2-5",
      kind: "exact",
      source: {
        path: "src/utils.ts",
        startLine: 1,
        endLine: 6,
        startColumn: 13, // line 1 partial -> markable starts at 2
        endColumn: 11, // line 6 partial -> markable ends at 5
      },
      target: {
        path: "src/helpers.ts",
        startLine: 1,
        endLine: 6,
        startColumn: 13,
        endColumn: 11,
      },
    };

    const block2to5Comparison: MoveComparisonResponse = {
      base: "base1",
      head: "head1",
      move: block2to5Move,
      sourceLines: [
        "const arr = [", // 1 (partial)
        "  line2,", // 2 (markable)
        "  line3,", // 3 (markable)
        "  line4,", // 4 (markable)
        "  line5,", // 5 (markable)
        "  line6, ];", // 6 (partial)
      ],
      targetLines: [
        "const arr = [", // 1 (partial)
        "  line2,", // 2 (markable)
        "  line3,", // 3 (markable)
        "  line4,", // 4 (markable)
        "  line5,", // 5 (markable)
        "  line6, ];", // 6 (partial)
      ],
    };

    it("on a block whose markable lines are 2-5, drag only lines 3 to 4, and assert the write is exactly {start: 3, end: 4} — not 2-5", () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(block2to5Move, block2to5Comparison);

      const cell3 = document.querySelector('tr[data-left-key="LEFT:3"] td.num[data-side="LEFT"]')!;
      const cell4 = document.querySelector('tr[data-left-key="LEFT:4"] td.num[data-side="LEFT"]')!;
      expect(cell3).toBeTruthy();
      expect(cell4).toBeTruthy();

      withMockElementFromPoint((setHit) => {
        setHit(cell3);
        fireEvent.pointerDown(cell3, { button: 0, buttons: 1, pointerId: 1 });
        setHit(cell4);
        fireEvent.pointerMove(window, { clientX: 10, clientY: 100, pointerId: 1 });
        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(
          [{ path: "src/utils.ts", side: "LEFT", start: 3, end: 4, on: true }],
          { expectedBase: "base1", expectedHead: "head1" },
        );
      });
      spy.mockRestore();
    });

    it("drag a single line and assert the write is exactly that one line", () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(block2to5Move, block2to5Comparison);

      const cell3 = document.querySelector('tr[data-left-key="LEFT:3"] td.num[data-side="LEFT"]')!;

      withMockElementFromPoint((setHit) => {
        setHit(cell3);
        fireEvent.pointerDown(cell3, { button: 0, buttons: 1, pointerId: 1 });
        // Pointer moves slightly within the same cell
        fireEvent.pointerMove(window, { clientX: 10, clientY: 10, pointerId: 1 });
        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(
          [{ path: "src/utils.ts", side: "LEFT", start: 3, end: 3, on: true }],
          { expectedBase: "base1", expectedHead: "head1" },
        );
      });
      spy.mockRestore();
    });

    it("drag from 4 up to 3 (backwards) and assert it is still exactly 3-4", () => {
      const spy = vi.spyOn(actions, "batchSetMarks").mockResolvedValue(undefined);
      renderComparison(block2to5Move, block2to5Comparison);

      const cell3 = document.querySelector('tr[data-left-key="LEFT:3"] td.num[data-side="LEFT"]')!;
      const cell4 = document.querySelector('tr[data-left-key="LEFT:4"] td.num[data-side="LEFT"]')!;

      withMockElementFromPoint((setHit) => {
        setHit(cell4);
        fireEvent.pointerDown(cell4, { button: 0, buttons: 1, pointerId: 1 });
        setHit(cell3);
        fireEvent.pointerMove(window, { clientX: 10, clientY: 50, pointerId: 1 });
        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });

        expect(spy).toHaveBeenCalledTimes(1);
        expect(spy).toHaveBeenCalledWith(
          [{ path: "src/utils.ts", side: "LEFT", start: 3, end: 4, on: true }],
          { expectedBase: "base1", expectedHead: "head1" },
        );
      });
      spy.mockRestore();
    });

    it("single pointermove directly from anchor line 2 to line 4 extends selection", () => {
      renderComparison(block2to5Move, block2to5Comparison);

      const cell2 = document.querySelector('tr[data-left-key="LEFT:2"] td.num[data-side="LEFT"]')!;
      const cell4 = document.querySelector('tr[data-left-key="LEFT:4"] td.num[data-side="LEFT"]')!;
      expect(cell2).toBeTruthy();
      expect(cell4).toBeTruthy();

      withMockElementFromPoint((setHit) => {
        setHit(cell2);
        fireEvent.pointerDown(cell2, { button: 0, buttons: 1, pointerId: 1 });
        fireEvent.mouseDown(cell2, { button: 0, buttons: 1 });

        // Exactly ONE pointermove directly on cell 4
        setHit(cell4);
        fireEvent.pointerMove(window, { clientX: 10, clientY: 100, pointerId: 1 });

        expect(cell2.classList.contains("range-selected")).toBe(true);
        expect(cell4.classList.contains("range-selected")).toBe(true);

        fireEvent.pointerUp(window, { button: 0, pointerId: 1 });
      });
    });
  });

  describe("comparison query gating and revision handling", () => {
    it("the comparison query does not fire when server revisions are unavailable, and does fire once they arrive", async () => {
      const fetchedUrls: string[] = [];
      const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        fetchedUrls.push(url);
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchSpy);

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );

      resetUi({ scope: "head", path: "src/widget.ts", booted: true });
      client.setQueryData(sessionKey(fixtureRef), makeSession());

      // 1. Mount with unavailable revisions: expectedBase and expectedHead are undefined
      const { result, rerender } = renderHook(
        ({ base, head }: { base?: string; head?: string }) => useMoveComparison("m1", base, head),
        {
          wrapper,
          initialProps: {
            base: undefined as string | undefined,
            head: undefined as string | undefined,
          },
        },
      );

      // Query should be disabled: does not fire
      expect(result.current.fetchStatus).toBe("idle");
      expect(fetchedUrls.some((u) => u.includes("/moves/compare"))).toBe(false);

      // 2. Re-render once server revisions arrive
      rerender({ base: "server-base-oid", head: "server-head-oid" });

      await waitFor(() => {
        expect(fetchedUrls.some((u) => u.includes("/moves/compare"))).toBe(true);
      });

      const compareUrl = fetchedUrls.find((u) => u.includes("/moves/compare"))!;
      const params = new URL(compareUrl, "http://localhost").searchParams;
      expect(params.get("base")).toBe("server-base-oid");
      expect(params.get("head")).toBe("server-head-oid");
      expect(params.get("base")).not.toContain("^");

      fetchSpy.mockRestore();
    });

    it("neither path can send a symbolic <oid>^ as expectedBase", async () => {
      const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/moves/compare")) {
          const params = new URL(url, "http://localhost").searchParams;
          expect(params.get("base")).not.toContain("^");
          expect(params.get("head")).not.toContain("^");
        }
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchSpy);

      const client = new QueryClient({
        defaultOptions: { queries: { retry: false, staleTime: Infinity } },
      });
      const wrapper = ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      );

      resetUi({ scope: "c1oid", path: "src/widget.ts", booted: true });
      client.setQueryData(sessionKey(fixtureRef), makeSession());

      renderHook(() => useMoveComparison("m1", "real-server-parent-sha", "c1oid"), { wrapper });

      await waitFor(() => {
        expect(fetchSpy).toHaveBeenCalled();
      });

      fetchSpy.mockRestore();
    });
  });

  describe("server-side syntax highlighting in MoveComparison", () => {
    it("renders escaped plain text before server highlight resolves, then renders server HTML on moved and context rows", async () => {
      const move: CodeMove = {
        id: "move-hl-1",
        kind: "exact",
        source: { path: "src/utils.ts", startLine: 2, endLine: 2 },
        target: { path: "src/helpers.ts", startLine: 2, endLine: 2 },
      };
      const comparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move,
        sourceLines: ["const a = 1 < 2;"],
        targetLines: ["const a = 1 < 2;"],
      };
      const linesData = [
        { rev: "base1", path: "src/utils.ts", from: 1, to: 1, lines: ["// src lead"] },
        { rev: "base1", path: "src/utils.ts", from: 3, to: 5, lines: ["// src trail"] },
        { rev: "head1", path: "src/helpers.ts", from: 1, to: 1, lines: ["// tgt lead"] },
        { rev: "head1", path: "src/helpers.ts", from: 3, to: 5, lines: ["// tgt trail"] },
      ];

      vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/highlight?")) return new Promise(() => {});
        return Promise.resolve(new Response(JSON.stringify({}), { status: 200 }));
      });

      const { client } = renderComparison(
        move,
        comparison,
        false,
        vi.fn(),
        undefined,
        undefined,
        linesData,
      );
      fireEvent.click(screen.getByRole("button", { name: /3 lines/i }));

      const leftMovedSpan = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:2"] td.code[data-side="LEFT"] .code-body > span',
      )!;
      const rightMovedSpan = document.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:2"] td.code[data-side="RIGHT"] .code-body > span',
      )!;

      // Before server highlight arrives: escaped text, no syntax spans
      expect(leftMovedSpan.innerHTML).toBe("const a = 1 &lt; 2;");
      expect(rightMovedSpan.innerHTML).toBe("const a = 1 &lt; 2;");
      expect(document.querySelector('[class*="hl-"]')).toBeNull();

      // Seed server highlight for both blobs
      act(() => {
        client.setQueryData(highlightKey(fixtureRef, "", "base1", "src/utils.ts"), {
          blob: "src-blob",
          language: "typescript",
          lines: [
            '<span class="hl-comment">// src lead</span>',
            '<span class="hl-keyword">const</span> a = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;',
            '<span class="hl-comment">// src trail</span>',
          ],
        });
        client.setQueryData(highlightKey(fixtureRef, "", "head1", "src/helpers.ts"), {
          blob: "tgt-blob",
          language: "typescript",
          lines: [
            '<span class="hl-comment">// tgt lead</span>',
            '<span class="hl-keyword">const</span> a = <span class="hl-attr">1</span> &lt; <span class="hl-attr">2</span>;',
            '<span class="hl-comment">// tgt trail</span>',
          ],
        });
      });

      await waitFor(() =>
        expect(leftMovedSpan.querySelector(".hl-keyword")?.textContent).toBe("const"),
      );
      expect(rightMovedSpan.querySelector(".hl-keyword")?.textContent).toBe("const");

      // Leading and trailing context rows also take their server HTML by line number
      const leftLead = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:1"] td.code[data-side="LEFT"]',
      )!;
      const rightTrail = document.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:3"] td.code[data-side="RIGHT"]',
      )!;
      expect(leftLead.querySelector(".hl-comment")?.textContent).toBe("// src lead");
      expect(rightTrail.querySelector(".hl-comment")?.textContent).toBe("// tgt trail");
    });

    it("layers intraline diff marks (renderPairHtml) over server-highlighted HTML on edited lines", async () => {
      const move: CodeMove = {
        id: "move-hl-edited",
        kind: "edited",
        source: { path: "src/foo.ts", startLine: 1, endLine: 1 },
        target: { path: "src/bar.ts", startLine: 1, endLine: 1 },
      };
      const comparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move,
        sourceLines: ["const val = 1;"],
        targetLines: ["const val = 2;"],
      };

      vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));

      const { client } = renderComparison(move, comparison);
      act(() => {
        client.setQueryData(highlightKey(fixtureRef, "", "base1", "src/foo.ts"), {
          blob: "foo-blob",
          language: "typescript",
          lines: ['<span class="hl-keyword">const</span> val = <span class="hl-attr">1</span>;'],
        });
        client.setQueryData(highlightKey(fixtureRef, "", "head1", "src/bar.ts"), {
          blob: "bar-blob",
          language: "typescript",
          lines: ['<span class="hl-keyword">const</span> val = <span class="hl-attr">2</span>;'],
        });
      });

      const leftCell = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:1"] td.code[data-side="LEFT"]',
      )!;
      const rightCell = document.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td.code[data-side="RIGHT"]',
      )!;

      await waitFor(() => expect(leftCell.querySelector(".hl-keyword")?.textContent).toBe("const"));
      expect(rightCell.querySelector(".hl-keyword")?.textContent).toBe("const");
      expect(leftCell.querySelector(".hl-attr mark.intraline")?.textContent).toBe("1");
      expect(rightCell.querySelector(".hl-attr mark.intraline")?.textContent).toBe("2");
    });

    it("cuts mid-line move slices (prefix/moved/suffix) out of server HTML by plain-text offset and preserves exact text", async () => {
      const move: CodeMove = {
        id: "move-hl-partial",
        kind: "edited",
        source: {
          path: "src/utils.ts",
          startLine: 1,
          endLine: 1,
          startColumn: 13, // "const msg = " is prefix (12 chars)
          endColumn: 25, // '"hello <world"' is moved (13 chars); '";' is suffix (2 chars)
        },
        target: {
          path: "src/helpers.ts",
          startLine: 1,
          endLine: 1,
          startColumn: 13,
          endColumn: 24, // '"hello <mars"' is moved (12 chars); '";' is suffix (2 chars)
        },
      };
      const srcLine = 'const msg = "hello <world";';
      const tgtLine = 'const msg = "hello <mars";';
      const comparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move,
        sourceLines: [srcLine],
        targetLines: [tgtLine],
      };

      vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise(() => {}));

      const { client } = renderComparison(move, comparison);
      act(() => {
        client.setQueryData(highlightKey(fixtureRef, "", "base1", "src/utils.ts"), {
          blob: "src-blob",
          language: "typescript",
          lines: [
            '<span class="hl-keyword">const</span> msg = <span class="hl-string">"hello &lt;world";</span>',
          ],
        });
        client.setQueryData(highlightKey(fixtureRef, "", "head1", "src/helpers.ts"), {
          blob: "tgt-blob",
          language: "typescript",
          lines: [
            '<span class="hl-keyword">const</span> msg = <span class="hl-string">"hello &lt;mars";</span>',
          ],
        });
      });

      const leftCell = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:1"] td.code[data-side="LEFT"]',
      )!;
      const rightCell = document.querySelector<HTMLElement>(
        'tr[data-right-key="RIGHT:1"] td.code[data-side="RIGHT"]',
      )!;

      await waitFor(() =>
        expect(
          leftCell.querySelector('[data-surviving-text="prefix"] .hl-keyword')?.textContent,
        ).toBe("const"),
      );

      const leftPrefix = leftCell.querySelector<HTMLElement>('[data-surviving-text="prefix"]')!;
      const leftMoved = leftCell.querySelector<HTMLElement>("[data-moved-slice]")!;
      const leftSuffix = leftCell.querySelector<HTMLElement>('[data-surviving-text="suffix"]')!;

      // Notice the `.hl-string` span started at `"hello` (inside moved) and ended at `";` (inside suffix):
      // Both `moved` and `suffix` receive their own balanced `.hl-string` span from `sliceHtml`!
      expect(leftMoved.querySelector(".hl-string")).toBeTruthy();
      expect(leftSuffix.querySelector(".hl-string")?.textContent).toBe('";');
      // Intraline mark on the edited part ("world" vs "mars") is inside the moved slice's `.hl-string`
      expect(leftMoved.querySelector(".hl-string mark.intraline")).toBeTruthy();
      expect(leftPrefix.querySelector("mark")).toBeNull();
      expect(leftSuffix.querySelector("mark")).toBeNull();

      // Concatenated plain text of prefix + moved + suffix equals the source/target text
      expect(
        (leftPrefix.textContent ?? "") +
          (leftMoved.textContent ?? "") +
          (leftSuffix.textContent ?? ""),
      ).toBe(srcLine);

      const rightPrefix = rightCell.querySelector<HTMLElement>('[data-surviving-text="prefix"]')!;
      const rightMoved = rightCell.querySelector<HTMLElement>("[data-moved-slice]")!;
      const rightSuffix = rightCell.querySelector<HTMLElement>('[data-surviving-text="suffix"]')!;
      expect(
        (rightPrefix.textContent ?? "") +
          (rightMoved.textContent ?? "") +
          (rightSuffix.textContent ?? ""),
      ).toBe(tgtLine);
    });

    it("uses whole-block diffBlock alignment and honors hideWhitespace on re-indented moves", () => {
      const move: CodeMove = {
        id: "move-blobs-at-right",
        kind: "edited",
        source: { path: "src/diffSearch.ts", startLine: 291, endLine: 295 },
        target: { path: "src/diffSearch.ts", startLine: 266, endLine: 270 },
      };
      const comparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move,
        sourceLines: [
          "      if (paths.length === 0) return {};",
          '      const shown = await load("shown").catch(() => []);',
          "      const known: Record<string, string> = {};",
          "      for (const file of shown) {",
          "        if (file.path && file.newBlob) known[file.path] = file.newBlob;",
        ],
        targetLines: [
          "    if (paths.length === 0) return {};",
          "    const files = await shown().catch((): DiffFile[] => []);",
          "    const known: Record<string, string> = {};",
          "    for (const file of files) {",
          "      if (file.path && file.newBlob) known[file.path] = file.newBlob;",
        ],
      };

      resetUi({ scope: "head", path: "src/diffSearch.ts", hideWhitespace: true, booted: true });
      renderComparison(move, comparison);

      // Purely dedented lines (291/266, 293/268, 295/270) render neutral (unchanged) with no intraline marks when hideWhitespace is true
      const row291 = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:291"][data-right-key="RIGHT:266"]',
      )!;
      expect(row291).toBeTruthy();
      expect(row291.getAttribute("data-move-row")).toBe("unchanged");
      expect(row291.querySelectorAll("mark.intraline")).toHaveLength(0);

      // Parameterized line (294/269: shown -> files) stays edited and marks only the changed identifier
      const row294 = document.querySelector<HTMLElement>(
        'tr[data-left-key="LEFT:294"][data-right-key="RIGHT:269"]',
      )!;
      expect(row294).toBeTruthy();
      expect(row294.getAttribute("data-move-row")).toBe("edited");
      const leftMarks294 = [...row294.querySelectorAll('td[data-side="LEFT"] mark.intraline')].map(
        (el) => el.textContent,
      );
      const rightMarks294 = [
        ...row294.querySelectorAll('td[data-side="RIGHT"] mark.intraline'),
      ].map((el) => el.textContent);
      expect(leftMarks294).toEqual(["shown"]);
      expect(rightMarks294).toEqual(["files"]);
    });

    it("closes cleanly when another window flips whitespace mode and the open move returns 404 in the new mode", async () => {
      const move: CodeMove = {
        id: "m-shown-only",
        kind: "edited",
        source: { path: "src/runner.ts", startLine: 2, endLine: 4 },
        target: { path: "src/runner.ts", startLine: 12, endLine: 14 },
      };
      const comparison: MoveComparisonResponse = {
        base: "base1",
        head: "head1",
        move,
        sourceLines: ["  if (ready) {", "    stepA();", "  }"],
        targetLines: ["    if (ready) {", "      stepA();", "    }"],
      };

      resetUi({ scope: "head", path: "src/runner.ts", hideWhitespace: false, booted: true });
      const { onClose } = renderComparison(move, comparison);
      expect(onClose).not.toHaveBeenCalled();

      // Stub fetch so `/moves/compare?ws=hide` returns HTTP 404 (move does not exist under -w)
      vi.stubGlobal(
        "fetch",
        vi.fn(
          async () =>
            new Response(JSON.stringify({ error: "move not found: m-shown-only" }), {
              status: 404,
              headers: { "Content-Type": "application/json" },
            }),
        ),
      );

      // Simulate another window broadcasting whitespace-mode: "hidden"
      act(() => {
        useUi.setState({ hideWhitespace: true });
      });

      await waitFor(() => {
        expect(onClose).toHaveBeenCalledTimes(1);
      });
    });
  });
});
