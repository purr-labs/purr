import { afterEach, describe, expect, it, vi } from "vitest";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  DiffLine,
  DiffResponse,
  MarksPayload,
  ReviewThreadPayload,
  SessionPayload,
} from "@purr/api-types";

import { diffKey, marksKey, marksPrefix, notesKey, reviewKey, sessionKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import {
  emptyNotes,
  fixtureRef,
  makeFile,
  makeMarks,
  makeReview,
  makeSession,
  resetUi,
} from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { chunkId, createBlockHeights, prefsKey, withWidth } from "../lib/blockHeights.ts";
import { DiffPane, openComposer, splitColumnLayout, wrapCharsFor } from "./DiffPane.tsx";

const PATH = "src/widget.ts";

const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
  <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
);

const makeDiff = (
  lines: DiffLine[],
  options: { status?: "added" | "removed" | "modified"; binary?: boolean } = {},
): DiffResponse => ({
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: options.status === "added" ? null : PATH,
      path: options.status === "removed" ? null : PATH,
      displayPath: PATH,
      status: options.status ?? "modified",
      binary: options.binary ?? false,
      additions: lines.filter((l) => l.type === "add").length,
      deletions: lines.filter((l) => l.type === "del").length,
      oldBlob: options.status === "added" ? null : "old-blob",
      newBlob: options.status === "removed" ? null : "new-blob",
      hunks: [
        {
          header: "@@ -0,0 +1,3 @@",
          oldStart: options.status === "added" ? 0 : 1,
          newStart: options.status === "removed" ? 0 : 1,
          lines,
        },
      ],
    },
  ],
});

const renderPane = (
  diffData: DiffResponse,
  options: {
    view?: "split" | "unified";
    threads?: ReviewThreadPayload[];
    marks?: MarksPayload["coverage"];
    session?: SessionPayload;
  } = {},
): void => {
  const scope = "head";
  const view = options.view ?? "split";
  resetUi({ scope, path: PATH, hideWhitespace: true, booted: true, view });
  queryClient.setQueryData(
    sessionKey(fixtureRef),
    options.session ??
      makeSession({
        headFiles: [
          makeFile(PATH, {
            status: diffData.files[0]?.status,
            additions: diffData.files[0]?.additions,
            deletions: diffData.files[0]?.deletions,
          }),
        ],
      }),
  );
  queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: options.threads ?? [] }));
  queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
  const marksPayload: MarksPayload = makeMarks(options.marks ?? {}, {
    base: "base-sha",
    head: "head-sha",
  });
  queryClient.setQueryData(marksKey(fixtureRef, "unbound", scope, "hidden"), marksPayload);
  queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, marksPayload);
  queryClient.setQueryData(diffKey(fixtureRef, "unbound", scope, PATH, 3, true), diffData);
  render(<DiffPane />, { wrapper });
};

describe("DiffPane split view one-sided files", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    queryClient.clear();
  });

  it("added file in split → single column, one gutter, no divider", () => {
    const lines: DiffLine[] = [
      { type: "add", oldNumber: null, newNumber: 1, text: "const first = 1;" },
      { type: "add", oldNumber: null, newNumber: 2, text: "const second = 2;" },
      { type: "add", oldNumber: null, newNumber: 3, text: "const third = 3;" },
    ];
    const diff = makeDiff(lines, { status: "added" });
    renderPane(diff, { view: "split" });

    const table = document.querySelector("table.diff-table")!;
    expect(table).toBeTruthy();
    // Table should render without .split class
    expect(table.classList.contains("split")).toBe(false);
    expect(table.getAttribute("data-one-sided")).toBe("added");

    // Only one gutter column: new numbers (RIGHT), no empty old numbers gutter (LEFT)
    const rightGutters = table.querySelectorAll('td.num[data-side="RIGHT"]');
    const leftGutters = table.querySelectorAll('td.num[data-side="LEFT"]');
    expect(rightGutters).toHaveLength(3);
    expect(leftGutters).toHaveLength(0);
    expect(rightGutters[0]!.textContent).toContain("1");
    expect(rightGutters[1]!.textContent).toContain("2");
    expect(rightGutters[2]!.textContent).toContain("3");

    // Single code column per row
    const codeCells = table.querySelectorAll("td.code");
    expect(codeCells).toHaveLength(3);

    // Colgroup has only 2 columns: 1 gutter + 1 code (no second gutter or second code column)
    const cols = table.querySelectorAll("colgroup col");
    expect(cols).toHaveLength(2);

    // Split resize handle / divider must be hidden
    expect(document.querySelector(".split-resize-handle, [data-split-handle]")).toBeNull();

    // Split scrollbars must not be rendered
    expect(document.querySelector('[data-testid="split-scrollbars"]')).toBeNull();
  });

  it("removed file likewise with LEFT anchoring", () => {
    const lines: DiffLine[] = [
      { type: "del", oldNumber: 1, newNumber: null, text: "const old1 = 1;" },
      { type: "del", oldNumber: 2, newNumber: null, text: "const old2 = 2;" },
    ];
    const diff = makeDiff(lines, { status: "removed" });
    renderPane(diff, { view: "split" });

    const table = document.querySelector("table.diff-table")!;
    expect(table).toBeTruthy();
    expect(table.classList.contains("split")).toBe(false);
    expect(table.getAttribute("data-one-sided")).toBe("removed");

    // Only one gutter column: old numbers (LEFT), no new numbers gutter (RIGHT)
    const leftGutters = table.querySelectorAll('td.num[data-side="LEFT"]');
    const rightGutters = table.querySelectorAll('td.num[data-side="RIGHT"]');
    expect(leftGutters).toHaveLength(2);
    expect(rightGutters).toHaveLength(0);
    expect(leftGutters[0]!.textContent).toContain("1");
    expect(leftGutters[1]!.textContent).toContain("2");
    expect(leftGutters[0]!.getAttribute("data-line-key")).toBe("LEFT:1");
    expect(leftGutters[0]!.getAttribute("data-action-side")).toBe("LEFT");

    // Single code column per row
    const codeCells = table.querySelectorAll("td.code");
    expect(codeCells).toHaveLength(2);

    // No split divider
    expect(document.querySelector(".split-resize-handle, [data-split-handle]")).toBeNull();
  });

  it("a file that's added at PR level but two-sided in the shown range stays two columns", () => {
    // In a commit range or "since review", a file the PR added may have changes on both sides
    const lines: DiffLine[] = [
      { type: "context", oldNumber: 1, newNumber: 1, text: "const keep = 1;" },
      { type: "del", oldNumber: 2, newNumber: null, text: "const removed = 2;" },
      { type: "add", oldNumber: null, newNumber: 2, text: "const added = 2;" },
    ];
    const diff = makeDiff(lines, { status: "added" });
    renderPane(diff, { view: "split" });

    const table = document.querySelector("table.diff-table")!;
    expect(table).toBeTruthy();
    // Two-sided diff stays in split view with two columns
    expect(table.classList.contains("split")).toBe(true);

    // Two gutters, two code columns and the move lane between the sides
    const layout = splitColumnLayout(false);
    expect([...layout.left, ...layout.right].filter((c) => c === "code")).toHaveLength(2);
    const cols = table.querySelectorAll("colgroup col");
    expect(cols).toHaveLength(layout.left.length + layout.right.length);

    // Both LEFT and RIGHT gutters exist
    const leftGutters = table.querySelectorAll('td.num[data-side="LEFT"]');
    const rightGutters = table.querySelectorAll('td.num[data-side="RIGHT"]');
    expect(leftGutters.length).toBeGreaterThan(0);
    expect(rightGutters.length).toBeGreaterThan(0);

    // Split resize handle is rendered
    expect(document.querySelector(".split-resize-handle, [data-split-handle]")).toBeTruthy();
  });

  it("comment composer on an added file in split view anchors RIGHT", async () => {
    const lines: DiffLine[] = [
      { type: "add", oldNumber: null, newNumber: 1, text: "const first = 1;" },
      { type: "add", oldNumber: null, newNumber: 2, text: "const second = 2;" },
    ];
    const diff = makeDiff(lines, { status: "added" });
    renderPane(diff, { view: "split" });

    // Open composer on line 2
    act(() => {
      openComposer("RIGHT", 2, PATH);
    });

    expect(useUi.getState().composer).toMatchObject({
      side: "RIGHT",
      line: 2,
      path: PATH,
    });

    const composerRow = document.querySelector("tr.comment-row.composer");
    expect(composerRow).toBeTruthy();
  });

  it("comment composer on a removed file in split view anchors LEFT", async () => {
    const lines: DiffLine[] = [
      { type: "del", oldNumber: 1, newNumber: null, text: "const old1 = 1;" },
      { type: "del", oldNumber: 2, newNumber: null, text: "const old2 = 2;" },
    ];
    const diff = makeDiff(lines, { status: "removed" });
    renderPane(diff, { view: "split" });

    // Open composer on line 2
    act(() => {
      openComposer("LEFT", 2, PATH);
    });

    expect(useUi.getState().composer).toMatchObject({
      side: "LEFT",
      line: 2,
      path: PATH,
    });

    const composerRow = document.querySelector("tr.comment-row.composer");
    expect(composerRow).toBeTruthy();
  });

  it("shows reviewed ✓ cue on a one-sided removed file in split view", () => {
    const lines: DiffLine[] = [
      { type: "del", oldNumber: 1, newNumber: null, text: "const old1 = 1;" },
      { type: "del", oldNumber: 2, newNumber: null, text: "const old2 = 2;" },
    ];
    const diff = makeDiff(lines, { status: "removed" });
    renderPane(diff, {
      view: "split",
      marks: { [PATH]: { newLines: [], oldLines: [1] } },
    });

    const table = document.querySelector("table.diff-table")!;
    const reviewedGutter = table.querySelector('td.num[data-side="LEFT"][data-reviewed="true"]');
    expect(reviewedGutter).toBeTruthy();
    expect(reviewedGutter!.textContent).toContain("1");

    const line2Row = table.querySelectorAll("tr.del")[1];
    const row2Gutter = line2Row?.querySelector('td.num[data-side="LEFT"]');
    expect(row2Gutter?.getAttribute("data-reviewed")).toBeNull();
  });

  it("shows reviewed ✓ cue on a one-sided added file in split view", () => {
    const lines: DiffLine[] = [
      { type: "add", oldNumber: null, newNumber: 1, text: "const first = 1;" },
      { type: "add", oldNumber: null, newNumber: 2, text: "const second = 2;" },
    ];
    const diff = makeDiff(lines, { status: "added" });
    renderPane(diff, {
      view: "split",
      marks: { [PATH]: { newLines: [1], oldLines: [] } },
    });

    const table = document.querySelector("table.diff-table")!;
    const reviewedGutter = table.querySelector('td.num[data-side="RIGHT"][data-reviewed="true"]');
    expect(reviewedGutter).toBeTruthy();
    expect(reviewedGutter!.textContent).toContain("1");

    const line2Row = table.querySelectorAll("tr.add")[1];
    const row2Gutter = line2Row?.querySelector('td.num[data-side="RIGHT"]');
    expect(row2Gutter?.getAttribute("data-reviewed")).toBeNull();
  });

  it("data-one-sided attribute is present in split view but absent in unified view", () => {
    const lines: DiffLine[] = [
      { type: "add", oldNumber: null, newNumber: 1, text: "const first = 1;" },
    ];
    const diff = makeDiff(lines, { status: "added" });
    renderPane(diff, { view: "split" });
    const tableSplit = document.querySelector("table.diff-table")!;
    expect(tableSplit.getAttribute("data-one-sided")).toBe("added");

    act(() => {
      useUi.setState({ view: "unified" });
    });
    const tableUnified = document.querySelector("table.diff-table")!;
    expect(tableUnified.getAttribute("data-one-sided")).toBeNull();
  });

  it("wrap-on toggle: layout keys differ and no stale height is reused across split and unified", () => {
    const lines: DiffLine[] = [
      { type: "add", oldNumber: null, newNumber: 1, text: "const first = 1;" },
    ];
    const diff = makeDiff(lines, { status: "added" });
    renderPane(diff, { view: "split" });
    const basePrefs = {
      context: 3,
      hideWhitespace: true,
      wrap: true,
      commentsMode: "open" as const,
      showCiAnnotations: false,
      showDependencyInsights: false,
      markdownDiffMode: "rendered" as const,
      svgDiffMode: "rendered" as const,
      mermaidDiffMode: "rendered" as const,
      imageZoom: "fit" as const,
      blameGutterOpen: false,
      splitRatio: 0,
    };
    const oneColumnKey = withWidth(prefsKey({ ...basePrefs, view: "one-column" }), 800);
    const unifiedKey = withWidth(prefsKey({ ...basePrefs, view: "unified" }), 800);
    expect(oneColumnKey).not.toBe(unifiedKey);

    const heights = createBlockHeights();
    const id = chunkId("head", PATH, "c1");
    heights.set(id, oneColumnKey, 150);
    expect(heights.get(id, oneColumnKey)).toBe(150);
    expect(heights.get(id, unifiedKey)).toBeUndefined();
  });

  it("wrapCharsFor computes unified chars from two gutters by default, or one gutter when gutters: 1", () => {
    const twoGutters = wrapCharsFor({
      tableWidthPx: 800,
      blameOpen: false,
      splitRatio: 50,
      charPx: 8,
      gutters: 2,
    });
    const oneGutter = wrapCharsFor({
      tableWidthPx: 800,
      blameOpen: false,
      splitRatio: 50,
      charPx: 8,
      gutters: 1,
    });
    expect(oneGutter.unified).toBeGreaterThan(twoGutters.unified);
    expect(oneGutter.unified).toBe(90);
    // A two-sided diff also has the move lane: (800 - 2 × 56 - 16 - 22 padding) / 8.
    expect(twoGutters.unified).toBe(81);
    expect(
      wrapCharsFor({
        tableWidthPx: 800,
        blameOpen: false,
        splitRatio: 50,
        charPx: 8,
      }).unified,
    ).toBe(81);
    // A one-sided file in unified view keeps both gutters but has no lane.
    expect(
      wrapCharsFor({
        tableWidthPx: 800,
        blameOpen: false,
        splitRatio: 50,
        charPx: 8,
        gutters: 2,
        moveLane: false,
      }).unified,
    ).toBe(83);
  });

  it("split↔unified toggle on a one-sided file keeps the same rows/anchor keys", () => {
    const lines: DiffLine[] = [
      { type: "add", oldNumber: null, newNumber: 1, text: "const a = 1;" },
      { type: "add", oldNumber: null, newNumber: 2, text: "const b = 2;" },
    ];
    const diff = makeDiff(lines, { status: "added" });
    renderPane(diff, { view: "split" });

    const row1Split = document.querySelector('tr[data-right-key="RIGHT:1"]')!;
    const row2Split = document.querySelector('tr[data-right-key="RIGHT:2"]')!;
    expect(row1Split).toBeTruthy();
    expect(row2Split).toBeTruthy();
    expect(
      row1Split.querySelector('td.num[data-side="RIGHT"]')?.getAttribute("data-line-key"),
    ).toBe("RIGHT:1");

    act(() => {
      useUi.setState({ view: "unified" });
    });

    const row1Unified = document.querySelector('tr[data-right-key="RIGHT:1"]')!;
    const row2Unified = document.querySelector('tr[data-right-key="RIGHT:2"]')!;
    expect(row1Unified).toBeTruthy();
    expect(row2Unified).toBeTruthy();
    expect(
      row1Unified.querySelector('td.num[data-side="RIGHT"]')?.getAttribute("data-line-key"),
    ).toBe("RIGHT:1");

    act(() => {
      useUi.setState({ view: "split" });
    });

    expect(document.querySelector('tr[data-right-key="RIGHT:1"]')).toBeTruthy();
    expect(document.querySelector('tr[data-right-key="RIGHT:2"]')).toBeTruthy();
  });

  it("folder view with mixed one-sided and two-sided files in split view renders one-sided as single column and two-sided as split", async () => {
    const addedPath = "src/added.ts";
    const modPath = "src/modified.ts";
    const addedLines: DiffLine[] = [
      { type: "add", oldNumber: null, newNumber: 1, text: "const added = 1;" },
    ];
    const modLines: DiffLine[] = [
      { type: "context", oldNumber: 1, newNumber: 1, text: "const ctx = 1;" },
      { type: "del", oldNumber: 2, newNumber: null, text: "const del = 2;" },
      { type: "add", oldNumber: null, newNumber: 2, text: "const add = 2;" },
    ];

    const addedDiff: DiffResponse = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: null,
          path: addedPath,
          displayPath: addedPath,
          status: "added",
          binary: false,
          additions: 1,
          deletions: 0,
          oldBlob: null,
          newBlob: "blob-added",
          hunks: [{ header: "", oldStart: 0, newStart: 1, lines: addedLines }],
        },
      ],
    };

    const modDiff: DiffResponse = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: modPath,
          path: modPath,
          displayPath: modPath,
          status: "modified",
          binary: false,
          additions: 1,
          deletions: 1,
          oldBlob: "blob-mod-old",
          newBlob: "blob-mod-new",
          hunks: [{ header: "", oldStart: 1, newStart: 1, lines: modLines }],
        },
      ],
    };

    const session = makeSession({
      headFiles: [
        makeFile(addedPath, { status: "added", additions: 1, deletions: 0 }),
        makeFile(modPath, { status: "modified", additions: 1, deletions: 1 }),
      ],
    });

    resetUi({
      scope: "head",
      path: addedPath,
      dir: "src",
      hideWhitespace: true,
      booted: true,
      view: "split",
    });
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(reviewKey(fixtureRef), makeReview({ threads: [] }));
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);
    queryClient.setQueriesData({ queryKey: marksPrefix(fixtureRef) }, makeMarks());
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", addedPath, 3, true), addedDiff);
    queryClient.setQueryData(diffKey(fixtureRef, "unbound", "head", modPath, 3, true), modDiff);

    render(<DiffPane />, { wrapper });

    // Section 1 (added): one-sided single column
    const addedSection = document.querySelector(`[data-section-path="${addedPath}"]`);
    expect(addedSection).toBeTruthy();
    const addedTable = addedSection!.querySelector("table.diff-table")!;
    expect(addedTable.classList.contains("split")).toBe(false);
    expect(addedTable.getAttribute("data-one-sided")).toBe("added");
    expect(addedTable.querySelectorAll("colgroup col")).toHaveLength(2);
    expect(addedTable.querySelectorAll('td.num[data-side="RIGHT"]')).toHaveLength(1);
    expect(addedTable.querySelectorAll('td.num[data-side="LEFT"]')).toHaveLength(0);

    // Section 2 (modified): two-sided split
    const modSection = document.querySelector(`[data-section-path="${modPath}"]`);
    expect(modSection).toBeTruthy();
    const modTable = modSection!.querySelector("table.diff-table")!;
    expect(modTable.classList.contains("split")).toBe(true);
    expect(modTable.getAttribute("data-one-sided")).toBeNull();
    const layout = splitColumnLayout(false);
    expect(modTable.querySelectorAll("colgroup col")).toHaveLength(
      layout.left.length + layout.right.length,
    );
    expect(modTable.querySelectorAll('td.num[data-side="LEFT"]').length).toBeGreaterThan(0);
    expect(modTable.querySelectorAll('td.num[data-side="RIGHT"]').length).toBeGreaterThan(0);
  });
});
