// Expand to symbol and container folding in DiffPane (§3):
// - Clicking a RIGHT hunk-header segment (or pressing `X`) splices the symbol's
//   full RIGHT range through `spliceContext`, joins touching hunks, re-derives
//   labels, and shows "context expanded to <name>". Clicking again collapses.
// - Expanding a container folds unchanged member symbols (`headerEndLine+1..endLine`
//   hidden, `startLine..headerEndLine` kept, `{ ⋯ }  N unchanged lines` on
//   `headerEndLine`, `▸` in `.marker`); clicking unfolds.
// - B1: Folds never hide changed lines or pinned rows (placed threads, notes,
//   open composer/note form, CI annotations).
// - B2: Expansion state does not outlive its hunk on whitespace toggle or blob change.
// - B3: Unloaded container request does not un-expand an already-shown child symbol.
// - B4: A failed `GET .../lines` fetch does not claim success and offers Retry.
// - F6: 0px scroll drift when expanding, unfolding, collapsing, toggling wrap,
//   switching view, and resizing the pane with folds present.

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChromeClient } from "../../../.smoke/cdp.mjs";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  BlobLinesPayload,
  BlobOutline,
  CheckAnnotationsPayload,
  DiffHunk,
  DiffLine,
  FileSymbolsPayload,
  NotesPayload,
  OutlineSymbol,
  ReviewPayload,
} from "@purr/api-types";

import { toggleFocusedHunkSymbol, toggleView, toggleWrap } from "../actions.ts";
import { removedLineKey } from "../lib/removals.ts";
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
import { symbolsQuery } from "../queries/symbols.ts";
import { queryClient } from "../queryClient.ts";
import { toggleExpandedSymbol, useUi } from "../store.ts";
import {
  emptyAnnotations,
  emptyMarks,
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeComment,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import { DiffPane, PlacementsProvider } from "./DiffPane.tsx";

const PATH = "src/review/scheduler.ts";
const ROW = 20;
const PANE = { width: 900, height: 500 };

const sym = (
  kind: OutlineSymbol["kind"],
  name: string,
  startLine: number,
  endLine: number,
  children: OutlineSymbol[] = [],
  headerEndLine = startLine,
): OutlineSymbol => ({
  id: `${startLine}:${kind}:${name}`,
  kind,
  name,
  startLine,
  endLine,
  headerEndLine,
  children,
});

const makeOutline = (
  symbols: OutlineSymbol[],
  blob = "blob-at-head",
  language = "typescript",
): BlobOutline => ({
  blob,
  language,
  symbols,
});

const ctx = (oldNumber: number, newNumber: number, text = `  line(${newNumber});`): DiffLine => ({
  type: "context",
  oldNumber,
  newNumber,
  text,
});

const add = (newNumber: number, text = `  addedLine(${newNumber});`): DiffLine => ({
  type: "add",
  oldNumber: null,
  newNumber,
  text,
});

const del = (oldNumber: number, text = `  deletedLine(${oldNumber});`): DiffLine => ({
  type: "del",
  oldNumber,
  newNumber: null,
  text,
});

const LONG_LINE = `  const longStatement = "${"x".repeat(140)}";`;

const ctxRange = (from: number, to: number): DiffLine[] =>
  Array.from({ length: to - from + 1 }, (_, i) => {
    const n = from + i;
    return ctx(n, n, n >= 72 && n <= 82 ? LONG_LINE : `  line(${n});`);
  });

const constructorSym = sym("method", "constructor", 20, 23, [], 20);
const enqueueSym = sym("method", "enqueue", 24, 28, [], 24);
const pendingSym = sym("method", "pending", 29, 31, [], 29);
const pumpSym = sym("method", "pump", 33, 38, [], 33);
const runSym = sym("method", "run", 40, 50, [], 40);
const snapshotSym = sym("method", "snapshot", 70, 130, [], 70);

const schedulerClass = sym(
  "class",
  "ReviewScheduler",
  18,
  135,
  [constructorSym, enqueueSym, pendingSym, pumpSym, runSym, snapshotSym],
  18,
);

const SYMBOLS_PAYLOAD: FileSymbolsPayload = {
  oldOutline: makeOutline([schedulerClass], "blob-at-base"),
  newOutline: makeOutline([schedulerClass], "blob-at-head"),
  changed: [],
  formattingOnlyRuns: [],
};

const DIFF = {
  revs: { left: "base-sha", right: "head-sha" },
  whitespaceOnly: false,
  files: [
    {
      oldPath: PATH,
      path: PATH,
      displayPath: PATH,
      oldBlob: "blob-at-base",
      newBlob: "blob-at-head",
      status: "modified" as const,
      binary: false,
      additions: 3,
      deletions: 3,
      hunks: [
        {
          header: "export class ReviewScheduler {",
          oldStart: 33,
          newStart: 33,
          lines: [
            ctx(33, 33, "  private pump(): void {"),
            ctx(34, 34),
            del(35),
            add(35),
            ctx(36, 36),
            ctx(37, 37),
            ctx(38, 38, "  }"),
          ],
        },
        {
          header: "export class ReviewScheduler {",
          oldStart: 44,
          newStart: 44,
          lines: [
            ctx(44, 44),
            ctx(45, 45),
            del(46),
            add(46),
            ctx(47, 47),
            ctx(48, 48),
            ctx(49, 49),
            ctx(50, 50, "  }"),
          ],
        },
        {
          header: "export class ReviewScheduler {",
          oldStart: 70,
          newStart: 70,
          lines: [ctx(70, 70, "  snapshot() {"), del(71), add(71), ...ctxRange(72, 130)],
        },
      ] satisfies DiffHunk[],
    },
  ],
};

const session = makeSession({
  base: "base-sha",
  head: "head-sha",
  headFiles: [makeFile(PATH, { blob: "blob-at-head", additions: 3, deletions: 3 })],
});

type Observer = { callback: ResizeObserverCallback; targets: Set<Element>; self: ResizeObserver };
const observers: Observer[] = [];

let paneWidth = PANE.width;

/**
 * Row geometry model:
 * - Placeholder rows use their inline `style.height`.
 * - Fold rows (`tr.symbol-fold-row` or `td.symbol-fold-cell`) have `white-space: pre`
 *   and never wrap, so they are always `ROW` (20px) tall (F5).
 * - Other rows wrap when the table does not carry `.nowrap`, scaling height by
 *   `paneWidth` and split/unified column width so wrap toggles, view switches,
 *   and resizes genuinely alter document geometry above the reader (F6).
 */
const cellHasFoldNoWrap = (cell: Element, row: Element): boolean =>
  row.classList.contains("symbol-fold-row") || cell.classList.contains("symbol-fold-cell");

const rowsOf = (paneEl: Element): { row: Element; height: number }[] => {
  const table = paneEl.querySelector("table.diff-table");
  const nowrap = table?.classList.contains("nowrap") ?? false;
  const split = table?.classList.contains("split") ?? false;

  const colChars = Math.max(20, Math.floor((split ? paneWidth / 2 - 60 : paneWidth - 120) / 8));
  return [...paneEl.querySelectorAll("tr")].map((row) => {
    const style = (row as HTMLElement).style.height;
    if (style) return { row, height: Number.parseFloat(style) };
    if (nowrap || row.classList.contains("hunk-head")) {
      return { row, height: ROW };
    }
    const codeCells = row.querySelectorAll("td.code");
    if (codeCells.length === 0) return { row, height: ROW };
    let maxLines = 1;
    for (const cell of codeCells) {
      if (cellHasFoldNoWrap(cell, row)) continue;
      const textLen = cell.textContent?.length ?? 0;
      const wrappedLines = Math.max(1, Math.ceil(textLen / colChars));
      if (wrappedLines > maxLines) maxLines = wrappedLines;
    }
    return { row, height: maxLines * ROW };
  });
};

const geometry = (element: Element): DOMRect => {
  if (element.classList.contains("diff")) return new DOMRect(0, 0, paneWidth, PANE.height);
  const paneEl = element.closest<HTMLElement>(".diff");
  if (paneEl === null) return new DOMRect(0, 100_000, paneWidth, 0);
  if (element.classList.contains("diff-table-wrap")) {
    return new DOMRect(
      0,
      0,
      paneWidth,
      rowsOf(paneEl).reduce((s, r) => s + r.height, 0),
    );
  }
  let top = -paneEl.scrollTop;
  let first: number | null = null;
  let height = 0;
  for (const { row, height: each } of rowsOf(paneEl)) {
    if (element === row || element.contains(row)) {
      first ??= top;
      height += each;
    }
    top += each;
  }
  return first === null
    ? new DOMRect(0, 100_000, paneWidth, 0)
    : new DOMRect(0, first, paneWidth, height);
};

let pane: HTMLElement;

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
  for (let i = 0; i < count; i++) await frame();
};

const rowTop = (line: number): number =>
  pane.querySelector(`tr[data-right-key="RIGHT:${line}"]`)!.getBoundingClientRect().top;

const makeBlobLineText = (lineNum: number): string => {
  if (lineNum === 20) return "  constructor(private readonly options: SchedulerOptions) {";
  if (lineNum === 24) return "  enqueue(job: Job): void {";
  if (lineNum === 29) return "  get pending(): number {";
  if (lineNum >= 72 && lineNum <= 82) return LONG_LINE;
  return `  line(${lineNum});`;
};

const stubLines = (options?: {
  failRanges?: Set<string>;
  holdRanges?: Map<string, () => void>;
}): void => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (url.includes("/lines?")) {
        const params = new URL(url, "http://x").searchParams;
        const from = Number(params.get("from"));
        const to = Number(params.get("to"));
        const rangeKey = `${from}-${to}`;
        if (options?.failRanges?.has(rangeKey)) {
          return Promise.resolve({
            ok: false,
            status: 400,
            json: () => Promise.resolve({ error: "lines failed" }),
          });
        }
        const payload: BlobLinesPayload = {
          rev: params.get("rev") ?? "",
          path: params.get("path") ?? "",
          from,
          to,
          lines: Array.from({ length: to - from + 1 }, (_, i) => makeBlobLineText(from + i)),
        };
        const respond = () =>
          new Response(JSON.stringify(payload), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        if (options?.holdRanges && !options.holdRanges.has(rangeKey)) {
          // Only hold if caller registered a slot for this rangeKey
        }
        if (options?.holdRanges?.has(rangeKey)) {
          return new Promise<Response>((resolve) => {
            options.holdRanges!.set(rangeKey, () => resolve(respond()));
          });
        }
        return Promise.resolve(respond());
      }
      return new Promise(() => {});
    }),
  );
};

const openPane = async (opts?: {
  viewMode?: "unified" | "split";
  diff?: unknown;
  readingLine?: number;
  review?: ReviewPayload;
  notes?: NotesPayload;
  annotations?: CheckAnnotationsPayload;
}): Promise<QueryClient> => {
  const viewMode = opts?.viewMode ?? "unified";
  paneWidth = PANE.width;
  resetUi({
    pr: fixtureRef,
    scope: "head",
    path: PATH,
    hideWhitespace: true,
    booted: true,
    view: viewMode,
    wrap: true,
  });

  const client = queryClient;
  client.setQueryData(sessionKey(fixtureRef), session);
  client.setQueryData(reviewKey(fixtureRef), opts?.review ?? emptyReview);
  client.setQueryData(notesKey(fixtureRef, "unbound"), opts?.notes ?? emptyNotes);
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
  client.setQueryData(
    checkAnnotationsKey(fixtureRef, "unbound", "head"),
    opts?.annotations ?? emptyAnnotations,
  );
  for (const ws of [true, false]) {
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, ws), opts?.diff ?? DIFF);
  }
  for (const mode of ["shown", "hidden"] as const) {
    client.setQueryData(
      symbolsQuery(fixtureRef, "unbound", "head", PATH, mode).queryKey,
      SYMBOLS_PAYLOAD,
    );
  }

  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  render(<DiffPane />, { wrapper });
  pane = document.querySelector<HTMLElement>(".diff")!;
  Object.defineProperty(pane, "clientHeight", { configurable: true, value: PANE.height });
  Object.defineProperty(pane, "clientWidth", {
    configurable: true,
    get: () => paneWidth,
  });
  Object.defineProperty(pane, "scrollHeight", {
    configurable: true,
    get: () => rowsOf(pane).reduce((sum, { height }) => sum + height, 0),
  });
  await frames(3);

  if (opts?.readingLine !== undefined) {
    const top = rowTop(opts.readingLine);
    pane.scrollTop += top - 40;
    fireEvent.scroll(pane);
    await frames(3);
  }

  return client;
};

beforeEach(() => {
  observers.length = 0;
  scrollMemory.clear();
  queryClient.clear();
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
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("DiffPane symbol expansion and container folding (§3)", () => {
  it("clicking a segment (or pressing X) expands context to the symbol's full RIGHT range, and collapses on second click", async () => {
    await openPane({ viewMode: "unified" });

    expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(3);
    expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeNull();

    const runBtn = screen.getByRole("button", { name: "run" });
    fireEvent.click(runBtn);

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });
    expect(pane.querySelector('tr[data-right-key="RIGHT:39"]')).toBeNull();

    // Focus a line in hunk 2 and press X (`toggleFocusedHunkSymbol`) to collapse `run`:
    act(() => {
      useUi.setState({ focusLine: "RIGHT:46" });
      toggleFocusedHunkSymbol();
    });

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeNull();
    });

    // A removed line is in the hunk of the line it goes above.
    act(() => {
      useUi.setState({ focusLine: removedLineKey("r1", "RIGHT:46", 2) });
      toggleFocusedHunkSymbol();
    });
    expect(useUi.getState().symbolView[PATH]?.expanded).toEqual([runSym.id]);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });
  });

  it("a fully visible function segment is not a button and X does nothing, while a partially visible function stays a button", async () => {
    await openPane({ viewMode: "unified" });

    // Hunk 1 has `pump` (33..38), which is fully visible in hunk 1.
    // Therefore `pump` is NOT a button, but plain text span.
    expect(screen.queryByRole("button", { name: "pump" })).toBeNull();
    const pumpSpan = screen.getByText("pump");
    expect(pumpSpan.tagName).toBe("SPAN");
    expect(pumpSpan.hasAttribute("data-symbol-seg")).toBe(true);
    expect(pumpSpan.hasAttribute("data-symbol-clickable")).toBe(false);

    // Hunk 2 has `run` (40..50), which only has lines 44..50 in hunk 2 (partially visible).
    // Therefore `run` IS a button.
    const runBtn = screen.getByRole("button", { name: "run" });
    expect(runBtn.getAttribute("data-symbol-clickable")).toBe("true");

    // Now test a file where functions have no enclosing container and are fully visible
    const SETTINGS_PATH = "src/settings.ts";
    const retryPolicySym = sym("function", "retryPolicy", 10, 15);
    const settingsSymbols: FileSymbolsPayload = {
      oldOutline: makeOutline([retryPolicySym], "b-settings-base"),
      newOutline: makeOutline([retryPolicySym], "b-settings-head"),
      changed: [],
      formattingOnlyRuns: [],
    };
    const settingsDiff = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: SETTINGS_PATH,
          path: SETTINGS_PATH,
          displayPath: SETTINGS_PATH,
          oldBlob: "b-settings-base",
          newBlob: "b-settings-head",
          status: "modified" as const,
          binary: false,
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: "export function retryPolicy() {",
              oldStart: 10,
              newStart: 10,
              lines: [
                ctx(10, 10, "export function retryPolicy() {"),
                ctx(11, 11),
                del(12),
                add(12),
                ctx(13, 13),
                ctx(14, 14),
                ctx(15, 15, "}"),
              ],
            },
          ],
        },
      ],
    };

    const client = queryClient;
    for (const ws of [true, false]) {
      client.setQueryData(
        diffKey(fixtureRef, "unbound", "head", SETTINGS_PATH, 3, ws),
        settingsDiff,
      );
    }
    for (const mode of ["shown", "hidden"] as const) {
      client.setQueryData(
        symbolsQuery(fixtureRef, "unbound", "head", SETTINGS_PATH, mode).queryKey,
        settingsSymbols,
      );
    }

    act(() => {
      useUi.setState({ path: SETTINGS_PATH, focusLine: "RIGHT:12" });
    });

    await waitFor(() => {
      expect(screen.getByText("retryPolicy")).toBeTruthy();
    });

    // retryPolicy is fully visible in its hunk, so not a button:
    expect(screen.queryByRole("button", { name: "retryPolicy" })).toBeNull();

    // Pressing X on focused line RIGHT:12 inside retryPolicy does NOTHING:
    act(() => {
      toggleFocusedHunkSymbol();
    });

    expect(useUi.getState().symbolView[SETTINGS_PATH]?.expanded ?? []).toEqual([]);
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();
  });

  it("X respects fresh pins after pin-only updates like opening composer (Issue 1 regression)", async () => {
    cleanup();
    queryClient.clear();

    const SETTINGS_PATH = "src/settings-pinned.ts";
    const ctorSym = sym("method", "constructor", 2, 5, [], 2);
    const svSym = sym("method", "save", 6, 8, [], 6);
    const settingsCls = sym("class", "Settings", 1, 9, [ctorSym, svSym], 1);
    const settingsSymbols: FileSymbolsPayload = {
      oldOutline: makeOutline([settingsCls], "b-settings-base"),
      newOutline: makeOutline([settingsCls], "b-settings-head"),
      changed: [],
      formattingOnlyRuns: [],
    };
    const settingsDiff = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: SETTINGS_PATH,
          path: SETTINGS_PATH,
          displayPath: SETTINGS_PATH,
          oldBlob: "b-settings-base",
          newBlob: "b-settings-head",
          status: "modified" as const,
          binary: false,
          additions: 1,
          deletions: 1,
          hunks: [
            {
              header: "export class Settings {",
              oldStart: 1,
              newStart: 1,
              lines: [
                ctx(1, 1, "export class Settings {"),
                ctx(2, 2, "  constructor() {"),
                ctx(3, 3, "    this.ready = true;"),
                ctx(4, 4, "  }"),
                ctx(5, 5, ""),
                del(6, "  save() { return 0; }"),
                add(6, "  save() { return 1; }"),
                ctx(7, 7, "  }"),
                ctx(8, 8, "}"),
                ctx(9, 9, ""),
              ],
            },
          ],
        },
      ],
    };

    const client = queryClient;
    for (const ws of [true, false]) {
      client.setQueryData(
        diffKey(fixtureRef, "unbound", "head", SETTINGS_PATH, 3, ws),
        settingsDiff,
      );
    }
    for (const mode of ["shown", "hidden"] as const) {
      client.setQueryData(
        symbolsQuery(fixtureRef, "unbound", "head", SETTINGS_PATH, mode).queryKey,
        settingsSymbols,
      );
    }

    await openPane({ viewMode: "unified" });

    act(() => {
      useUi.setState({ path: SETTINGS_PATH, focusLine: "RIGHT:6" });
    });

    // Unpinned: Settings is interactive because constructor can fold
    const settingsBtn = await screen.findByRole("button", { name: "Settings" });
    expect(settingsBtn).toBeTruthy();

    // Pin-only update: open composer on line 3 (inside constructor).
    // Hunks do not change!
    act(() => {
      useUi.setState({
        composer: {
          path: SETTINGS_PATH,
          side: "RIGHT",
          line: 3,
        },
      });
    });

    // Settings button becomes inert (plain text) because its only foldable member is pinned
    await waitFor(() => {
      expect(screen.queryByRole("button", { name: "Settings" })).toBeNull();
    });

    // Pressing X on line 6 must respect the fresh pins in ReviewModel and do NOTHING:
    act(() => {
      toggleFocusedHunkSymbol();
    });

    expect(useUi.getState().symbolView[SETTINGS_PATH]?.expanded ?? []).toEqual([]);

    // Closing composer restores foldability
    act(() => {
      useUi.setState({ composer: null });
    });

    await screen.findByRole("button", { name: "Settings" });

    // Pressing X now expands Settings
    act(() => {
      toggleFocusedHunkSymbol();
    });

    await waitFor(() => {
      expect(useUi.getState().symbolView[SETTINGS_PATH]?.expanded).toEqual([settingsCls.id]);
    });
  });

  it.each(["unified", "split"] as const)(
    "expanding a container folds unchanged member symbols with ▸ in .marker and inline fold text, and clicking unfolds (%s view, F5)",
    async (viewMode) => {
      cleanup();
      queryClient.clear();
      await openPane({ viewMode });

      const clsBtns = screen.getAllByRole("button", { name: "ReviewScheduler" });
      fireEvent.click(clsBtns[0]!);

      await waitFor(() => {
        expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeTruthy();
      });
      expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(1);
      expect(screen.getByTestId("hunk-expanded-symbol-note").textContent).toBe(
        "context expanded to ReviewScheduler",
      );

      expect(screen.getByTestId("hunk-symbol-label").textContent).toBe(
        "ReviewScheduler › pump, run, snapshot",
      );

      // Unchanged members constructor (20..23), enqueue (24..28), pending (29..31) are folded
      const row20 = pane.querySelector<HTMLElement>('tr[data-right-key="RIGHT:20"]');
      expect(row20).toBeTruthy();
      expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeNull();
      expect(pane.querySelector('tr[data-right-key="RIGHT:24"]')).toBeTruthy();
      expect(pane.querySelector('tr[data-right-key="RIGHT:25"]')).toBeNull();
      expect(pane.querySelector('tr[data-right-key="RIGHT:29"]')).toBeTruthy();
      expect(pane.querySelector('tr[data-right-key="RIGHT:30"]')).toBeNull();

      // F5: ▸ is a real toggle button in .marker, never on td.num
      const unfoldConstructorMarker = screen.getByRole("button", { name: "Unfold constructor" });
      expect(unfoldConstructorMarker.classList.contains("marker")).toBe(true);
      expect(unfoldConstructorMarker.classList.contains("symbol-fold-marker")).toBe(true);
      expect(unfoldConstructorMarker.getAttribute("aria-expanded")).toBe("false");
      expect(unfoldConstructorMarker.textContent).toBe("▸");
      expect(row20?.contains(unfoldConstructorMarker)).toBe(true);
      expect(row20?.querySelector("td.num[data-folded]")).toBeNull();
      if (viewMode === "unified") {
        expect(row20?.classList.contains("symbol-fold-row")).toBe(true);
      } else {
        expect(row20?.querySelector("td.symbol-fold-cell")).toBeTruthy();
      }

      // Changed member `pump` (33..38) is NEVER folded
      expect(pane.querySelector('tr[data-right-key="RIGHT:33"]')).toBeTruthy();
      expect(pane.querySelector('tr[data-right-key="RIGHT:36"]')).toBeTruthy();

      const foldPills = screen.getAllByTestId("symbol-fold-pill");
      const pillTexts = [
        "⋯ }  3 unchanged lines",
        "⋯ }  4 unchanged lines",
        "⋯ }  2 unchanged lines",
      ];
      // Split mirrors each fold in the left pane (same unchanged line): the
      // left copy works by pointer and is hidden from assistive tech, so
      // role queries above still find one control per fold.
      expect(foldPills.map((p) => p.textContent)).toEqual(
        viewMode === "split" ? pillTexts.flatMap((t) => [t, t]) : pillTexts,
      );
      if (viewMode === "split") {
        const leftMarker = row20!.querySelector<HTMLElement>(
          'td.code[data-side="LEFT"] .symbol-fold-marker',
        );
        expect(leftMarker?.textContent).toBe("▸");
        expect(leftMarker?.getAttribute("aria-hidden")).toBe("true");
        expect(leftMarker?.tabIndex).toBe(-1);
        fireEvent.click(leftMarker!);
        await waitFor(() => {
          expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeTruthy();
        });
        fireEvent.click(
          pane.querySelector<HTMLElement>(
            'tr[data-right-key="RIGHT:20"] td.code[data-side="LEFT"] .symbol-fold-marker',
          )!,
        );
        await waitFor(() => {
          expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeNull();
        });
      }

      // 1. Clicking constructor's ▸ marker button unfolds lines 21..23 and switches the marker to ▾ ("Fold constructor", aria-expanded="true")
      fireEvent.click(screen.getByRole("button", { name: "Unfold constructor" }));
      await waitFor(() => {
        expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeTruthy();
      });
      expect(pane.querySelector('tr[data-right-key="RIGHT:22"]')).toBeTruthy();
      expect(pane.querySelector('tr[data-right-key="RIGHT:23"]')).toBeTruthy();
      expect(pane.querySelector('tr[data-right-key="RIGHT:25"]')).toBeNull();

      const foldConstructorMarker = screen.getByRole("button", { name: "Fold constructor" });
      expect(foldConstructorMarker.getAttribute("aria-expanded")).toBe("true");
      expect(foldConstructorMarker.textContent).toBe("▾");

      // 2. Clicking constructor's ▾ marker button folds it back (hiding 21..23 and restoring ▸ and the pill)
      fireEvent.click(foldConstructorMarker);
      await waitFor(() => {
        expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeNull();
      });
      expect(
        screen.getByRole("button", { name: "Unfold constructor" }).getAttribute("aria-expanded"),
      ).toBe("false");

      // 3. Clicking constructor's trailing `{ ⋯ }` pill still unfolds as a second way to unfold
      fireEvent.click(screen.getAllByTestId("symbol-fold-pill").at(viewMode === "split" ? 1 : 0)!);
      await waitFor(() => {
        expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeTruthy();
      });
      expect(
        screen.getByRole("button", { name: "Fold constructor" }).getAttribute("aria-expanded"),
      ).toBe("true");

      // 4. Keyboard toggle: with a fold/unfold row focused, Enter, Space, and X toggle fold/unfold
      const currentRow20 = pane.querySelector<HTMLElement>('tr[data-right-key="RIGHT:20"]')!;
      fireEvent.click(currentRow20);
      expect(useUi.getState().focusLine).toBe("RIGHT:20");

      // Enter folds constructor back
      fireEvent.keyDown(document, { key: "Enter" });
      await waitFor(() => {
        expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeNull();
      });

      // Space unfolds constructor again
      fireEvent.keyDown(document, { key: " " });
      await waitFor(() => {
        expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeTruthy();
      });

      // X shortcut (`toggleFocusedHunkSymbol` / keyDown "X") folds constructor back without collapsing ReviewScheduler
      act(() => {
        toggleFocusedHunkSymbol();
      });
      await waitFor(() => {
        expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeNull();
      });
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeTruthy();

      // X again unfolds constructor
      fireEvent.keyDown(document, { key: "X", shiftKey: true });
      await waitFor(() => {
        expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeTruthy();
      });
    },
  );

  // A re-indented line the hidden view left out: the row symbol expansion
  // splices in for it reads its old side's text from the file the server sent
  // (`pairedOldText`), so the left copy of its fold marker sits at the old
  // indentation, not the new.
  it("under hidden whitespace, a spliced row's left side reads the server's old text (split)", async () => {
    cleanup();
    queryClient.clear();
    await openPane({
      viewMode: "split",
      diff: {
        ...DIFF,
        files: [
          {
            ...DIFF.files[0]!,
            whitespace: "hidden" as const,
            pairedOldText: { 20: "    constructor(private readonly options: SchedulerOptions) {" },
          },
        ],
      },
    });
    fireEvent.click(screen.getAllByRole("button", { name: "ReviewScheduler" })[0]!);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:20"]')).toBeTruthy();
    });
    const row20 = pane.querySelector<HTMLElement>('tr[data-right-key="RIGHT:20"]')!;
    const side = (s: "LEFT" | "RIGHT") =>
      row20.querySelector<HTMLElement>(`[data-code-cell][data-side="${s}"]`)!;
    expect(side("LEFT").textContent).toContain("    constructor(");
    expect(side("RIGHT").textContent).not.toContain("    constructor(");
    const indent = (s: "LEFT" | "RIGHT") =>
      side(s)
        .querySelector<HTMLElement>("[aria-expanded], [aria-hidden='true']")
        ?.style.getPropertyValue("--fold-indent");
    expect(indent("LEFT")).toBe("4");
    expect(indent("RIGHT")).toBe("2");
  });

  it("supports nested container fold, unfold, and refold via ▸ and ▾ markers", async () => {
    const innerTest1 = sym("test", "inner test 1", 21, 24, [], 21);
    const innerTest2 = sym("test", "inner test 2", 25, 30, [], 25);
    const nestedSuite = sym("test", "nested suite", 20, 31, [innerTest1, innerTest2], 20);
    const outerSuite = sym(
      "test",
      "outer suite",
      18,
      135,
      [nestedSuite, pumpSym, runSym, snapshotSym],
      18,
    );
    const nestedSymbolsPayload: FileSymbolsPayload = {
      oldOutline: makeOutline([outerSuite], "blob-at-base"),
      newOutline: makeOutline([outerSuite], "blob-at-head"),
      changed: [],
      formattingOnlyRuns: [],
    };

    const client = await openPane({ viewMode: "unified" });
    for (const mode of ["shown", "hidden"] as const) {
      client.setQueryData(
        symbolsQuery(fixtureRef, "unbound", "head", PATH, mode).queryKey,
        nestedSymbolsPayload,
      );
    }

    const outerBtns = await screen.findAllByRole("button", { name: '"outer suite"' });
    fireEvent.click(outerBtns[0]!);

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeTruthy();
    });

    // Initially `nested suite` (20..31) is folded with ▸, hiding 21..31
    const unfoldNestedSuite = screen.getByRole("button", { name: "Unfold nested suite" });
    expect(unfoldNestedSuite.getAttribute("aria-expanded")).toBe("false");
    expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeNull();
    expect(pane.querySelector('tr[data-right-key="RIGHT:25"]')).toBeNull();

    // Unfold `nested suite` via ▸ -> line 20 shows ▾ ("Fold nested suite"), and inner tests (21..24, 25..30) are folded with ▸
    fireEvent.click(unfoldNestedSuite);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeTruthy();
    });
    expect(
      screen.getByRole("button", { name: "Fold nested suite" }).getAttribute("aria-expanded"),
    ).toBe("true");
    expect(pane.querySelector('tr[data-right-key="RIGHT:22"]')).toBeNull();
    expect(pane.querySelector('tr[data-right-key="RIGHT:25"]')).toBeTruthy();
    expect(pane.querySelector('tr[data-right-key="RIGHT:26"]')).toBeNull();

    const unfoldInner1 = screen.getByRole("button", { name: "Unfold inner test 1" });
    expect(unfoldInner1.getAttribute("aria-expanded")).toBe("false");

    // Unfold `inner test 1` via ▸ -> lines 22..24 appear and line 21 shows ▾ ("Fold inner test 1")
    fireEvent.click(unfoldInner1);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:22"]')).toBeTruthy();
    });
    const foldInner1 = screen.getByRole("button", { name: "Fold inner test 1" });
    expect(foldInner1.getAttribute("aria-expanded")).toBe("true");

    // Refold `inner test 1` via ▾ -> lines 22..24 hide again
    fireEvent.click(foldInner1);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:22"]')).toBeNull();
    });
    expect(
      screen.getByRole("button", { name: "Unfold inner test 1" }).getAttribute("aria-expanded"),
    ).toBe("false");

    // Refold `nested suite` via ▾ -> lines 21..31 hide again
    fireEvent.click(screen.getByRole("button", { name: "Fold nested suite" }));
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:21"]')).toBeNull();
    });
    expect(
      screen.getByRole("button", { name: "Unfold nested suite" }).getAttribute("aria-expanded"),
    ).toBe("false");
  });

  it("B1: never folds an unchanged member containing a placed comment thread, note, open composer, open note form, or CI annotation", async () => {
    // 1. Thread on RIGHT:22 (inside constructor 20..23), Note on RIGHT:26 (inside enqueue 24..28),
    //    and CI annotation on RIGHT:30 (inside pending 29..31)
    const threadOn22 = makeThread({
      id: "T_22",
      path: PATH,
      line: 22,
      originalLine: 22,
      side: "RIGHT",
      comments: [makeComment({ id: "C_22", body: "Constructor comment" })],
    });
    const notesOn26: NotesPayload = {
      notes: [
        {
          id: "N_26",
          blobSha: "blob-at-head",
          line: 26,
          side: "RIGHT",
          name: "Note on enqueue",
          resolved: { scope: "head", path: PATH },
        },
      ],
    };
    const annotationsOn30: CheckAnnotationsPayload = {
      scope: "head",
      view: "head-sha",
      head: "head-sha",
      items: [
        {
          sourceRev: "head-sha",
          provenance: null,
          annotation: {
            id: "A_30",
            checkKey: "k1",
            checkName: "lint",
            workflowName: "CI",
            checkUrl: null,
            path: PATH,
            startLine: 30,
            endLine: 30,
            startColumn: null,
            endColumn: null,
            level: "WARNING",
            title: "Warning on pending",
            message: "Check pending getter",
            rawDetails: null,
          },
        },
      ],
      runs: [],
      truncated: [],
      loading: false,
    };

    await openPane({
      viewMode: "unified",
      review: makeReview({ threads: [threadOn22] }),
      notes: notesOn26,
      annotations: annotationsOn30,
    });

    // Expand `ReviewScheduler`
    const clsBtns = screen.getAllByRole("button", { name: "ReviewScheduler" });
    fireEvent.click(clsBtns[0]!);

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeTruthy();
    });

    // All three members (constructor 20..23, enqueue 24..28, pending 29..31) have pinned items,
    // so NONE of them may be folded!
    expect(pane.querySelector('tr[data-right-key="RIGHT:22"]')).toBeTruthy();
    expect(screen.getByText("Constructor comment")).toBeTruthy();
    expect(pane.querySelector('tr[data-right-key="RIGHT:26"]')).toBeTruthy();
    expect(screen.getByText(/Note on enqueue/)).toBeTruthy();
    expect(pane.querySelector('tr[data-right-key="RIGHT:30"]')).toBeTruthy();
    expect(screen.getByText("Check pending getter")).toBeTruthy();
    expect(screen.queryAllByTestId("symbol-fold-pill")).toHaveLength(0);
  });

  it("B1: never folds an unchanged member containing an open composer or note form", async () => {
    await openPane({ viewMode: "unified" });
    act(() => {
      useUi.setState({
        composer: { path: PATH, side: "RIGHT", line: 22 },
        noteForm: { side: "RIGHT", line: 26, path: useUi.getState().path },
      });
    });

    const clsBtns = screen.getAllByRole("button", { name: "ReviewScheduler" });
    fireEvent.click(clsBtns[0]!);

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeTruthy();
    });

    // constructor (20..23, has composer on 22) and enqueue (24..28, has noteForm on 26) stay unfolded;
    // pending (29..31) has neither, so only pending folds!
    expect(pane.querySelector('tr[data-right-key="RIGHT:22"]')).toBeTruthy();
    expect(pane.querySelector('tr[data-right-key="RIGHT:26"]')).toBeTruthy();
    expect(pane.querySelector('tr[data-right-key="RIGHT:30"]')).toBeNull();
    const pills = screen.getAllByTestId("symbol-fold-pill");
    expect(pills).toHaveLength(1);
    expect(pills[0]?.textContent).toBe("⋯ }  2 unchanged lines");
  });

  it("B2: toggling whitespace so an expanded symbol's hunk disappears leaves no orphan context hunk, and changing newOutline.blob drops stale expansion", async () => {
    const client = await openPane({ viewMode: "unified" });

    // Expand `run` (40..50) in hunk 2
    fireEvent.click(screen.getByRole("button", { name: "run" }));
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });

    // Simulate whitespace toggle (`hideWhitespace: false`) where `run` (40..50) has no changes,
    // leaving a deletion at old lines 51..54 (`backoff`) with leading context through RIGHT:50
    // (Round 2 Finding 1 probe: RIGHT:50 context right before old-line 51..54 deletion must NOT
    // keep `run` expanded!)
    const backoffDeletionDiff = {
      ...DIFF,
      files: [
        {
          ...DIFF.files[0]!,
          hunks: [
            DIFF.files[0]!.hunks[0]!,
            {
              header: "export class ReviewScheduler {",
              oldStart: 48,
              newStart: 48,
              lines: [
                ctx(48, 48),
                ctx(49, 49),
                ctx(50, 50),
                del(51),
                del(52),
                del(53),
                del(54),
                ctx(55, 51),
              ],
            },
          ],
        },
      ],
    };
    const oldWithBackoff = makeOutline(
      [
        sym("class", "ReviewScheduler", 18, 135, [
          constructorSym,
          enqueueSym,
          pendingSym,
          pumpSym,
          runSym,
          sym("method", "backoff", 51, 54, [], 51),
          snapshotSym,
        ]),
      ],
      "blob-at-base",
    );
    client.setQueryData(symbolsQuery(fixtureRef, "unbound", "head", PATH, "shown").queryKey, {
      ...SYMBOLS_PAYLOAD,
      oldOutline: oldWithBackoff,
    });
    client.setQueryData(
      diffKey(fixtureRef, "unbound", "head", PATH, 3, false),
      backoffDeletionDiff,
    );

    act(() => {
      useUi.setState({ hideWhitespace: false });
    });

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeNull();
    });
    expect(screen.queryByRole("button", { name: "run" })).toBeNull();
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();

    // Switch back to `hideWhitespace: true` (where `run`'s hunk exists and is expanded on `blob-at-head`),
    // then simulate a commit step / push that changes `newBlob` and `newOutline.blob` to `"blob-v2"`
    act(() => {
      useUi.setState({ hideWhitespace: true });
    });
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });

    const v2Diff = {
      ...DIFF,
      files: [{ ...DIFF.files[0]!, newBlob: "blob-v2" }],
    };
    const v2Symbols: FileSymbolsPayload = {
      ...SYMBOLS_PAYLOAD,
      newOutline: makeOutline([schedulerClass], "blob-v2"),
    };
    client.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, true), v2Diff);
    client.setQueryData(
      symbolsQuery(fixtureRef, "unbound", "head", PATH, "hidden").queryKey,
      v2Symbols,
    );

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeNull();
    });
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();
  });

  it("B3: expanding ReviewScheduler while run() is already expanded keeps run()'s rows visible until ReviewScheduler's lines load", async () => {
    const holdRanges = new Map<string, () => void>([["18-135", () => {}]]);
    stubLines({ holdRanges });
    await openPane({ viewMode: "unified" });

    // 1. Expand `run` (40..50) — resolves immediately
    fireEvent.click(screen.getByRole("button", { name: "run" }));
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });
    expect(screen.getByTestId("hunk-expanded-symbol-note").textContent).toBe(
      "context expanded to run()",
    );

    // 2. Click `ReviewScheduler` (18..135), whose `/lines?from=18&to=135` request is held in flight
    const clsBtns = screen.getAllByRole("button", { name: "ReviewScheduler" });
    fireEvent.click(clsBtns[0]!);

    // While 18..135 is still in flight, `run`'s rows (40..50) MUST NOT vanish!
    expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeNull();
    expect(screen.getByTestId("hunk-expanded-symbol-note").textContent).toBe(
      "context expanded to run()",
    );

    // 3. Release 18..135: now ReviewScheduler finishes loading and takes over
    await act(async () => {
      holdRanges.get("18-135")?.();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeTruthy();
    });
    expect(screen.getByTestId("hunk-expanded-symbol-note").textContent).toBe(
      "context expanded to ReviewScheduler",
    );
    expect(
      screen.getByRole("button", { name: "ReviewScheduler" }).getAttribute("aria-pressed"),
    ).toBe("true");
    expect(screen.getByRole("button", { name: "run" }).getAttribute("aria-pressed")).toBe("false");

    // 4. Round 2 Finding 2: Clicking `run` while `ReviewScheduler` is displayed shrinks
    // directly to `run` on the FIRST click (without needing a second click)!
    fireEvent.click(screen.getByRole("button", { name: "run" }));
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeNull();
    });
    expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    expect(screen.getByTestId("hunk-expanded-symbol-note").textContent).toBe(
      "context expanded to run()",
    );
    expect(screen.getByRole("button", { name: "run" }).getAttribute("aria-pressed")).toBe("true");

    // 5. Clicking `run` again collapses `run` completely
    fireEvent.click(screen.getByRole("button", { name: "run" }));
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeNull();
    });
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();
  });

  it("X shortcut uses confirmed displayed expansion IDs when an enclosing container's fetch is pending or failed", async () => {
    // Probe 1 (Pending fetch): expand `run()`, click `ReviewScheduler` while its fetch is pending,
    // focus RIGHT:46 and press `X` -> `run()` collapses on the FIRST press of `X`!
    const holdRanges = new Map<string, () => void>([["18-135", () => {}]]);
    stubLines({ holdRanges });
    await openPane({ viewMode: "unified" });

    fireEvent.click(screen.getByRole("button", { name: "run" }));
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });
    expect(screen.getByRole("button", { name: "run" }).getAttribute("aria-pressed")).toBe("true");

    // Request `ReviewScheduler` while 18-135 is held pending
    fireEvent.click(screen.getAllByRole("button", { name: "ReviewScheduler" })[0]!);
    expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: "run" }).getAttribute("aria-pressed")).toBe("true");

    // Focus RIGHT:46 and press X once -> `run()` must collapse immediately!
    act(() => {
      useUi.setState({ focusLine: "RIGHT:46" });
      toggleFocusedHunkSymbol();
    });

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeNull();
    });
    expect(useUi.getState().symbolView[PATH]?.expanded).toEqual([]);
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();

    // Probe 2 (Failed fetch): expand `run()`, click `ReviewScheduler` whose fetch fails (400),
    // focus RIGHT:46 and press `X` -> `run()` collapses on the FIRST press of `X`!
    cleanup();
    queryClient.clear();
    const failRanges = new Set<string>(["18-135"]);
    stubLines({ failRanges });
    await openPane({ viewMode: "unified" });

    fireEvent.click(screen.getByRole("button", { name: "run" }));
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });

    fireEvent.click(screen.getAllByRole("button", { name: "ReviewScheduler" })[0]!);
    await screen.findAllByTestId("hunk-expanded-symbol-failed");
    expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    expect(screen.getByRole("button", { name: "run" }).getAttribute("aria-pressed")).toBe("true");

    act(() => {
      useUi.setState({ focusLine: "RIGHT:46" });
      toggleFocusedHunkSymbol();
    });

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeNull();
    });
    expect(useUi.getState().symbolView[PATH]?.expanded).toEqual([]);
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();
  });

  it("B4: a failed GET .../lines fetch does not mark the segment expanded or show 'context expanded to', and offers a working Retry button", async () => {
    const failRanges = new Set<string>(["40-50"]);
    stubLines({ failRanges });
    await openPane({ viewMode: "unified" });

    const runBtn = screen.getByRole("button", { name: "run" });
    fireEvent.click(runBtn);

    // Wait for the failed note to appear
    const failedNote = await screen.findByTestId("hunk-expanded-symbol-failed");
    expect(failedNote.textContent).toBe("couldn't load · Retry");
    // Must NOT claim "context expanded to run()" or mark `run` pressed!
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();
    expect(runBtn.getAttribute("aria-pressed")).toBe("false");

    // Now allow 40-50 to succeed and click Retry
    failRanges.clear();
    const retryBtn = screen.getByRole("button", { name: "Retry" });
    fireEvent.click(retryBtn);

    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });
    expect(screen.queryByTestId("hunk-expanded-symbol-failed")).toBeNull();
    expect(screen.getByTestId("hunk-expanded-symbol-note").textContent).toBe(
      "context expanded to run()",
    );
    expect(screen.getByRole("button", { name: "run" }).getAttribute("aria-pressed")).toBe("true");
  });

  it("gesture gating: symbol lines arriving mid-scroll wait for gesture idle, then hold 0px drift", async () => {
    const holdRanges = new Map<string, () => void>([["40-50", () => {}]]);
    stubLines({ holdRanges });
    await openPane({ viewMode: "unified", readingLine: 95 });
    const before = rowTop(95);

    fireEvent.click(screen.getByRole("button", { name: "run" }));
    setGestureActiveForTesting(true);

    await act(async () => {
      holdRanges.get("40-50")?.();
      await Promise.resolve();
    });
    await frames(2);

    // Nothing committed while the gesture is active
    expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeNull();
    expect(rowTop(95) - before).toBe(0);

    // Gesture ends -> rows commit and hold 0px drift
    act(() => setGestureActiveForTesting(false));
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:40"]')).toBeTruthy();
    });
    await frames(6);
    expect(rowTop(95) - before).toBe(0);
  });

  it("holds scroll position at 0px drift across expand, unfold, and collapse above the viewport", async () => {
    await openPane({ viewMode: "unified", readingLine: 95 });
    const beforeExpand = rowTop(95);

    // 1. Expand `ReviewScheduler` above the reader (folds constructor, enqueue, pending above line 95)
    const clsBtns = screen.getAllByRole("button", { name: "ReviewScheduler" });
    fireEvent.click(clsBtns[0]!);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeTruthy();
    });
    await frames(4);
    expect(rowTop(95) - beforeExpand).toBe(0);

    // 2. Unfold `enqueue` above line 95
    const beforeUnfold = rowTop(95);
    const foldPills = screen.getAllByTestId("symbol-fold-pill");
    fireEvent.click(foldPills[1]!);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:25"]')).toBeTruthy();
    });
    await frames(4);
    expect(rowTop(95) - beforeUnfold).toBe(0);

    // 3. Collapse `ReviewScheduler` above line 95
    const beforeCollapse = rowTop(95);
    const activeClsBtn = screen.getByRole("button", { name: "ReviewScheduler" });
    fireEvent.click(activeClsBtn);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeNull();
    });
    await frames(4);
    expect(rowTop(95) - beforeCollapse).toBe(0);
  }, 15_000);

  it("F6: holds scroll position at 0px drift across wrap toggle, view switch, and pane resize with folds present", async () => {
    await openPane({ viewMode: "unified", readingLine: 95 });
    const clsBtns = screen.getAllByRole("button", { name: "ReviewScheduler" });
    fireEvent.click(clsBtns[0]!);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:18"]')).toBeTruthy();
    });
    await frames(4);

    // 1. Wrap toggle (wrap on -> off -> on) with folds present above line 95
    const beforeWrapOff = rowTop(95);
    act(() => toggleWrap());
    await frames(4);
    expect(rowTop(95) - beforeWrapOff).toBe(0);

    const beforeWrapOn = rowTop(95);
    act(() => toggleWrap());
    await frames(4);
    expect(rowTop(95) - beforeWrapOn).toBe(0);

    // 2. Pane resize (900px -> 540px -> 900px) with folds present above line 95
    const beforeResizeNarrow = rowTop(95);
    paneWidth = 540;
    await frames(4);
    expect(rowTop(95) - beforeResizeNarrow).toBe(0);

    const beforeResizeWide = rowTop(95);
    paneWidth = 900;
    await frames(4);
    expect(rowTop(95) - beforeResizeWide).toBe(0);

    // 3. View switch (Unified -> Split -> Unified) with folds present above line 95
    const beforeSplit = rowTop(95);
    act(() => toggleView());
    await frames(4);
    expect(rowTop(95) - beforeSplit).toBe(0);

    const beforeUnified = rowTop(95);
    act(() => toggleView());
    await frames(4);
    expect(rowTop(95) - beforeUnified).toBe(0);
  }, 15_000);

  it("real-browser geometry check (headless Chrome via .smoke/cdp.mjs): fold rows measure 20px in unified and split with wrap on and off", async () => {
    await openPane({ viewMode: "unified" });
    fireEvent.click(screen.getAllByRole("button", { name: "ReviewScheduler" })[0]!);
    await waitFor(() => {
      expect(pane.querySelector('tr[data-right-key="RIGHT:20"]')).toBeTruthy();
    });

    const snapshots: Record<string, string> = {};
    for (const [label, viewMode, wrapEnabled] of [
      ["unified-wrap", "unified", true],
      ["unified-nowrap", "unified", false],
      ["split-wrap", "split", true],
      ["split-nowrap", "split", false],
    ] as const) {
      act(() => {
        useUi.setState({ view: viewMode, wrap: wrapEnabled });
      });
      await waitFor(() => {
        const table = pane.querySelector("table.diff-table");
        expect(table?.classList.contains("split")).toBe(viewMode === "split");
        expect(table?.classList.contains("nowrap")).toBe(!wrapEnabled);
      });
      // A left-pane strip, so the snapshot can check it is never clipped by
      // the table's left edge (split's left number cell is the row's first cell).
      const hostLeft = pane.querySelector<HTMLElement>(
        'td.num[data-action-host][data-action-side="LEFT"]',
      )!;
      fireEvent.pointerOver(hostLeft);
      await frame();
      const stripLeftClone = hostLeft
        .querySelector(":scope > [data-action-slot] > .line-actions")!
        .cloneNode(true);
      if (stripLeftClone instanceof Element) {
        stripLeftClone.setAttribute("data-blame-open", "");
        stripLeftClone.setAttribute("data-test-left-strip", "");
      }

      const host20 = pane.querySelector<HTMLElement>(
        'td.num[data-action-host][data-action-side="RIGHT"][data-action-line="20"]',
      )!;
      fireEvent.pointerOver(host20);
      await frame();
      const strip20Clone = host20
        .querySelector(":scope > [data-action-slot] > .line-actions")!
        .cloneNode(true);
      if (strip20Clone instanceof Element) {
        strip20Clone.setAttribute("data-blame-open", "");
      }

      const host35 = pane.querySelector<HTMLElement>(
        'td.num[data-action-host][data-action-side="RIGHT"][data-action-line="35"]',
      )!;
      fireEvent.pointerOver(host35);
      await frame();
      const strip35 = host35.querySelector<HTMLElement>(
        ":scope > [data-action-slot] > .line-actions",
      )!;
      strip35.setAttribute("data-blame-open", "");
      host20.querySelector<HTMLElement>(":scope > [data-action-slot]")!.appendChild(strip20Clone);
      hostLeft
        .querySelector<HTMLElement>(":scope > [data-action-slot]")!
        .appendChild(stripLeftClone);

      snapshots[label] = pane.querySelector(".diff-table-wrap")!.outerHTML;
      if (strip20Clone instanceof Element) {
        strip20Clone.remove();
      }
      if (stripLeftClone instanceof Element) {
        stripLeftClone.remove();
      }
    }

    // Now capture failure-state snapshots (`ReviewScheduler` lines request returns HTTP 400)
    // across all 4 view/wrap combinations at 900px pane width (including a long multi-leaf
    // hunk header to test truncation + Retry reachability)
    cleanup();
    queryClient.clear();
    const failRanges = new Set<string>(["18-135"]);
    stubLines({ failRanges });
    const client = await openPane({ viewMode: "unified" });
    // Add extra changed lines in hunk 1 so its label is wide (`ReviewScheduler › pump, run, snapshot`)
    const wideFailDiff = {
      ...DIFF,
      files: [
        {
          ...DIFF.files[0]!,
          hunks: [
            {
              header: "export class ReviewScheduler {",
              oldStart: 33,
              newStart: 33,
              lines: [
                ctx(33, 33, "  private pump(): void {"),
                del(35),
                add(35),
                add(46),
                add(71),
                ctx(72, 72, LONG_LINE),
              ],
            },
          ],
        },
      ],
    };
    const wideClass = sym(
      "class",
      "ReviewScheduler",
      18,
      135,
      [
        constructorSym,
        enqueueSym,
        pendingSym,
        sym("method", "pumpNextAvailableReviewJobFromQueueWithConcurrencyLimit", 33, 38, [], 33),
        sym("method", "runJobWithExponentialBackoffAndRetryBudget", 40, 50, [], 40),
        sym("method", "snapshotCurrentSchedulerQueueStateAndMetrics", 70, 130, [], 70),
      ],
      18,
    );
    const wideSymbols: FileSymbolsPayload = {
      oldOutline: makeOutline([wideClass], "blob-at-base"),
      newOutline: makeOutline([wideClass], "blob-at-head"),
      changed: [],
      formattingOnlyRuns: [],
    };
    for (const ws of [true, false]) {
      client.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, ws), wideFailDiff);
    }
    for (const mode of ["shown", "hidden"] as const) {
      client.setQueryData(
        symbolsQuery(fixtureRef, "unbound", "head", PATH, mode).queryKey,
        wideSymbols,
      );
    }
    await waitFor(() => {
      expect(screen.getByTestId("hunk-symbol-label").textContent).toContain(
        "ReviewScheduler › pumpNextAvailableReviewJobFromQueueWithConcurrencyLimit",
      );
    });
    fireEvent.click(screen.getAllByRole("button", { name: "ReviewScheduler" })[0]!);
    await screen.findAllByTestId("hunk-expanded-symbol-failed");

    for (const [label, viewMode, wrapEnabled] of [
      ["fail-unified-wrap", "unified", true],
      ["fail-unified-nowrap", "unified", false],
      ["fail-split-wrap", "split", true],
      ["fail-split-nowrap", "split", false],
    ] as const) {
      act(() => {
        useUi.setState({ view: viewMode, wrap: wrapEnabled });
      });
      await waitFor(() => {
        const table = pane.querySelector("table.diff-table");
        expect(table?.classList.contains("split")).toBe(viewMode === "split");
        expect(table?.classList.contains("nowrap")).toBe(!wrapEnabled);
      });
      snapshots[label] = pane.querySelector(".diff-table-wrap")!.outerHTML;
    }

    // Restore real fetch so ChromeClient.launch can reach 127.0.0.1:<port>/json/version
    vi.unstubAllGlobals();

    const stylesDir = join(dirname(__filename), "..", "styles");
    const styleFiles = [
      "reset.css",
      "tokens.css",
      "families.css",
      "syntax.css",
      "prose.css",
      "dockview-theme.css",
      "diff-canvas.css",
    ];
    const combinedCss = styleFiles.map((f) => readFileSync(join(stylesDir, f), "utf8")).join("\n");

    const html = `<!doctype html>
<html data-theme="light">
<head>
<meta charset="utf-8" />
<style>${combinedCss}</style>
<style>
  body { margin: 0; padding: 0; }
  /* 680px pane so each split code column is ~284px (~35 chars), forcing
     "  constructor(private readonly options: SchedulerOptions) {" (59 chars)
     to wrap to 2 lines (40px) unless both split cells apply fold sizing! */
  .test-pane { width: 680px; }
  .fail-pane {
    width: 900px;
    --diff-pane-width: 900px;
    overflow-x: auto;
  }
</style>
</head>
<body>
  <div id="unified-wrap" class="diff test-pane">${snapshots["unified-wrap"]}</div>
  <div id="unified-nowrap" class="diff test-pane">${snapshots["unified-nowrap"]}</div>
  <div id="split-wrap" class="diff test-pane">${snapshots["split-wrap"]}</div>
  <div id="split-nowrap" class="diff test-pane">${snapshots["split-nowrap"]}</div>
  <div id="fail-unified-wrap" class="diff fail-pane">${snapshots["fail-unified-wrap"]}</div>
  <div id="fail-unified-nowrap" class="diff fail-pane">${snapshots["fail-unified-nowrap"]}</div>
  <div id="fail-split-wrap" class="diff fail-pane">${snapshots["fail-split-wrap"]}</div>
  <div id="fail-split-nowrap" class="diff fail-pane">${snapshots["fail-split-nowrap"]}</div>
</body>
</html>`;

    const scratchRoot = process.env.PURR_TEST_SCRATCH ?? tmpdir();
    mkdirSync(scratchRoot, { recursive: true });
    const profileDir = mkdtempSync(join(scratchRoot, "purr-fold-geom-"));
    const chrome = await ChromeClient.launch(profileDir, {
      extraArgs: ["--remote-allow-origins=*"],
    });
    try {
      const { sessionId } = await chrome.createTarget();
      await chrome.send("Page.enable", {}, sessionId);
      await chrome.send("Runtime.enable", {}, sessionId);
      const frameRes = await chrome.send<{
        frameTree: { frame: { id: string } };
      }>("Page.getFrameTree", {}, sessionId);
      await chrome.send(
        "Page.setDocumentContent",
        { frameId: frameRes.frameTree.frame.id, html },
        sessionId,
      );

      const evalRes = await chrome.send<{
        result: {
          value: {
            folds: Record<
              string,
              {
                normalRow18: number;
                foldConstructor20: number;
                foldEnqueue24: number;
                foldPending29: number;
                wrappedLongRow72: number;
                codeLeft18: number;
                codeLeft20: number;
                codeLeft24: number;
                codeLeft29: number;
                codeLeft33: number;
                leftStripInsideTable: number;
                foldStripToMarkerGap: number;
                markerToTextGap: number;
                leftMarkerToTextGap: number | null;
                changedStripToTextGap: number;
                changedStripToCodeCell: number;
              }
            >;
            failures: Record<
              string,
              {
                headerHeight: number;
                retryHeight: number;
                retryLeft: number;
                retryRight: number;
                retryCenterX: number;
                hitAtRest: boolean;
                hitAfterScroll?: boolean;
                retryCenterXAfterScroll?: number;
              }
            >;
          };
        };
      }>(
        "Runtime.evaluate",
        {
          returnByValue: true,
          expression: `(() => {
            const modes = ["unified-wrap", "unified-nowrap", "split-wrap", "split-nowrap"];
            const folds = {};
            for (const mode of modes) {
              const root = document.getElementById(mode);
              const row = (line) => root.querySelector('tr[data-right-key="RIGHT:' + line + '"]');
              const h = (line) => row(line).getBoundingClientRect().height;
              const codeLeft = (line) => {
                const r = row(line);
                const cell = r.querySelector('td.code[data-side="RIGHT"]') || r.querySelector("td.code");
                const codeSpan = cell.querySelector(".code-body > span:not(.marker)");
                return Math.round(codeSpan.getBoundingClientRect().left * 100) / 100;
              };
              const r20 = row(20);
              const strip20Rect = r20.querySelector('td.num[data-side="RIGHT"] .line-actions').getBoundingClientRect();
              const marker20Rect = (r20.querySelector('td.code[data-side="RIGHT"] .symbol-fold-marker') || r20.querySelector(".symbol-fold-marker")).getBoundingClientRect();
              const textStart = (line, side = "RIGHT") => {
                const r = row(line);
                const cell = r.querySelector('td.code[data-side="' + side + '"]') || r.querySelector("td.code");
                const span = cell.querySelector(".code-body > span:not(.marker)");
                const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
                let tNode = walker.nextNode();
                while (tNode) {
                  const nonWs = tNode.textContent.search(/\\S/);
                  if (nonWs !== -1) {
                    const rng = document.createRange();
                    rng.setStart(tNode, nonWs);
                    rng.setEnd(tNode, tNode.textContent.length);
                    return rng.getBoundingClientRect().left;
                  }
                  tNode = walker.nextNode();
                }
                return span.getBoundingClientRect().left;
              };
              const r35 = row(35);
              const strip35Rect = r35.querySelector('td.num[data-side="RIGHT"] .line-actions').getBoundingClientRect();
              const textStart35 = textStart(35);
              const cell35 = r35.querySelector('td.code[data-side="RIGHT"]') || r35.querySelector("td.code");
              folds[mode] = {
                normalRow18: h(18),
                foldConstructor20: h(20),
                foldEnqueue24: h(24),
                foldPending29: h(29),
                wrappedLongRow72: h(72),
                codeLeft18: codeLeft(18),
                codeLeft20: codeLeft(20),
                codeLeft24: codeLeft(24),
                codeLeft29: codeLeft(29),
                codeLeft33: codeLeft(33),
                leftStripInsideTable: (() => {
                  const strip = root.querySelector("[data-test-left-strip]");
                  const table = root.querySelector("table.diff-table");
                  return Math.round((strip.getBoundingClientRect().left - table.getBoundingClientRect().left) * 100) / 100;
                })(),
                foldStripToMarkerGap: Math.round((marker20Rect.left - strip20Rect.right) * 100) / 100,
                markerToTextGap: Math.round((textStart(20) - marker20Rect.right) * 100) / 100,
                leftMarkerToTextGap: (() => {
                  const m = r20.querySelector('td.code[data-side="LEFT"] .symbol-fold-marker');
                  return m ? Math.round((textStart(20, "LEFT") - m.getBoundingClientRect().right) * 100) / 100 : null;
                })(),
                changedStripToTextGap: Math.round((textStart35 - strip35Rect.right) * 100) / 100,
                changedStripToCodeCell: Math.round((cell35.getBoundingClientRect().left - strip35Rect.right) * 100) / 100,
              };
            }

            const failModes = ["fail-unified-wrap", "fail-unified-nowrap", "fail-split-wrap", "fail-split-nowrap"];
            const failures = {};
            for (const mode of failModes) {
              const root = document.getElementById(mode);
              root.scrollIntoView();
              const paneRect = root.getBoundingClientRect();
              const head = root.querySelector("tr.hunk-head");
              const retry = root.querySelector(".hunk-retry-btn");
              const headRect = head.getBoundingClientRect();
              const retryRect = retry.getBoundingClientRect();
              const cx = retryRect.left + retryRect.width / 2;
              const cy = retryRect.top + retryRect.height / 2;
              const hitEl = document.elementFromPoint(cx, cy);
              const entry = {
                headerHeight: headRect.height,
                retryHeight: retryRect.height,
                retryLeft: retryRect.left - paneRect.left,
                retryRight: retryRect.right - paneRect.left,
                retryCenterX: cx - paneRect.left,
                hitAtRest: hitEl === retry || retry.contains(hitEl),
              };
              if (mode === "fail-unified-nowrap") {
                root.scrollLeft = 250;
                const afterRect = retry.getBoundingClientRect();
                const afterCx = afterRect.left + afterRect.width / 2;
                const afterCy = afterRect.top + afterRect.height / 2;
                const afterHit = document.elementFromPoint(afterCx, afterCy);
                entry.retryCenterXAfterScroll = afterCx - paneRect.left;
                entry.hitAfterScroll = afterHit === retry || retry.contains(afterHit);
              }
              failures[mode] = entry;
            }
            return { folds, failures };
          })()`,
        },
        sessionId,
      );

      const { folds: measured, failures: failMeasured } = evalRes.result.value;

      for (const mode of ["unified-wrap", "unified-nowrap", "split-wrap", "split-nowrap"]) {
        const m = measured[mode]!;
        expect(m.normalRow18, `${mode} normalRow18`).toBe(20);
        expect(m.foldConstructor20, `${mode} foldConstructor20`).toBe(20);
        expect(m.foldEnqueue24, `${mode} foldEnqueue24`).toBe(20);
        expect(m.foldPending29, `${mode} foldPending29`).toBe(20);
        expect(m.codeLeft20, `${mode} codeLeft20 vs normalRow18`).toBe(m.codeLeft18);
        expect(m.codeLeft24, `${mode} codeLeft24 vs sibling33`).toBe(m.codeLeft33);
        expect(m.codeLeft29, `${mode} codeLeft29 vs sibling33`).toBe(m.codeLeft33);
        expect(
          m.foldStripToMarkerGap,
          `${mode} 3-button strip clears ▸ marker`,
        ).toBeGreaterThanOrEqual(3);
        expect(
          m.leftStripInsideTable,
          `${mode} left-pane strip starts inside the table (not clipped)`,
        ).toBeGreaterThanOrEqual(0);
      }
      for (const mode of ["split-wrap", "split-nowrap"]) {
        // Split has no sign column: ▸ sits in the indentation, ending at
        // the line's first character rather than in the cell's padding.
        for (const [side, gap] of [
          ["right", measured[mode]!.markerToTextGap],
          ["left", measured[mode]!.leftMarkerToTextGap],
        ] as const) {
          expect(gap, `${mode} ${side} ▸ ends at the line's first character`).not.toBeNull();
          expect(
            gap!,
            `${mode} ${side} ▸ ends at the line's first character`,
          ).toBeGreaterThanOrEqual(-0.5);
          expect(gap!, `${mode} ${side} ▸ ends at the line's first character`).toBeLessThanOrEqual(
            0.5,
          );
        }
      }
      for (const mode of ["unified-wrap", "unified-nowrap"]) {
        // Two number columns hold the whole four-button strip.
        expect(
          measured[mode]!.changedStripToCodeCell,
          `${mode} 4-button strip stays in the gutter`,
        ).toBeGreaterThanOrEqual(0);
      }
      expect(
        measured["split-wrap"]!.changedStripToTextGap,
        "split-wrap 4-button strip clears changed code text",
      ).toBeGreaterThanOrEqual(3);
      expect(
        measured["split-nowrap"]!.changedStripToTextGap,
        "split-nowrap 4-button strip clears changed code text",
      ).toBeGreaterThanOrEqual(3);
      expect(measured["unified-wrap"]!.wrappedLongRow72).toBeGreaterThan(20);
      expect(measured["split-wrap"]!.wrappedLongRow72).toBeGreaterThan(20);
      expect(measured["unified-nowrap"]!.wrappedLongRow72).toBe(20);
      expect(measured["split-nowrap"]!.wrappedLongRow72).toBe(20);

      for (const mode of [
        "fail-unified-wrap",
        "fail-unified-nowrap",
        "fail-split-wrap",
        "fail-split-nowrap",
      ]) {
        const fm = failMeasured[mode]!;
        expect(fm.headerHeight, `${mode} headerHeight`).toBe(28);
        expect(fm.retryHeight, `${mode} retryHeight`).toBe(18);
        expect(fm.retryLeft, `${mode} retryLeft`).toBeGreaterThanOrEqual(0);
        expect(fm.retryRight, `${mode} retryRight`).toBeLessThanOrEqual(900);
        expect(fm.retryCenterX, `${mode} retryCenterX`).toBeLessThan(900);
        expect(fm.hitAtRest, `${mode} hitAtRest`).toBe(true);
      }
      expect(failMeasured["fail-unified-nowrap"]!.hitAfterScroll).toBe(true);
      expect(failMeasured["fail-unified-nowrap"]!.retryCenterXAfterScroll).toBeLessThan(900);
    } finally {
      await chrome.close();
      rmSync(profileDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("does not register a symbols query or iterate empty pin maps in PlacementsProvider when no symbol is expanded", () => {
    resetUi({ pr: fixtureRef, path: PATH });
    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(reviewKey(fixtureRef), emptyReview);
    queryClient.setQueryData(checkAnnotationsKey(fixtureRef, "unbound", "head"), emptyAnnotations);
    queryClient.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    const diffFile = DIFF.files[0]!;
    const noteGroups = new Map();
    const keysSpy = vi.spyOn(noteGroups, "keys");

    render(
      <QueryClientProvider client={queryClient}>
        <PlacementsProvider file={diffFile} revs={DIFF.revs} noteGroups={noteGroups}>
          {(shown) => <div data-testid="shown-hunk-count">{shown.hunks.length}</div>}
        </PlacementsProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId("shown-hunk-count").textContent).toBe(String(diffFile.hunks.length));
    const symbolQueriesBefore = queryClient
      .getQueryCache()
      .findAll()
      .filter((q) => q.queryKey.includes("symbols"));
    expect(symbolQueriesBefore).toHaveLength(0);
    expect(keysSpy).not.toHaveBeenCalled();

    // Expanding a symbol mounts SymbolExpansionMount and activates the symbols query
    act(() => {
      toggleExpandedSymbol(PATH, "40:method:run", SYMBOLS_PAYLOAD.newOutline);
    });

    const symbolQueriesAfter = queryClient
      .getQueryCache()
      .findAll()
      .filter((q) => q.queryKey.includes("symbols"));
    expect(symbolQueriesAfter).toHaveLength(1);
  });

  it("collapses an expanded class via the note button, +6 more menu, or X shortcut when its hunks merge with preceding top-level symbols", async () => {
    const defaultsSym = sym("constant", "DEFAULTS", 1, 3, [
      sym("property", "serialPerPr", 2, 2, [], 2),
    ]);
    const optionsSym = sym("interface", "SchedulerOptions", 5, 7, [], 5);
    const busyPrsSym = sym("field", "busyPrs", 10, 12, [], 10);
    const methods = [
      sym("method", "enqueue", 15, 22, [], 15),
      sym("method", "pending", 24, 30, [], 24),
      sym("method", "pump", 32, 40, [], 32),
      sym("method", "nextRunnable", 42, 50, [], 42),
      sym("method", "run", 52, 62, [], 52),
      sym("method", "drain", 64, 72, [], 64),
    ];
    const jobSchedulerCls = sym("class", "JobScheduler", 9, 75, [busyPrsSym, ...methods], 9);

    const jobOutline = makeOutline([defaultsSym, optionsSym, jobSchedulerCls], "blob-at-head");
    const jobBaseOutline = makeOutline([defaultsSym, optionsSym, jobSchedulerCls], "blob-at-base");
    const jobSymbolsPayload: FileSymbolsPayload = {
      oldOutline: jobBaseOutline,
      newOutline: jobOutline,
      changed: [],
      formattingOnlyRuns: [],
    };

    const makeMethodHunk = (start: number): DiffHunk => ({
      header: "export class JobScheduler {",
      oldStart: start,
      newStart: start,
      lines: [ctx(start, start), del(start + 1), add(start + 1), ctx(start + 2, start + 2)],
    });

    const jobDiff = {
      revs: { left: "base-sha", right: "head-sha" },
      whitespaceOnly: false,
      files: [
        {
          oldPath: PATH,
          path: PATH,
          displayPath: PATH,
          oldBlob: "blob-at-base",
          newBlob: "blob-at-head",
          status: "modified" as const,
          binary: false,
          additions: 9,
          deletions: 9,
          hunks: [
            {
              header: "export const DEFAULTS = {",
              oldStart: 1,
              newStart: 1,
              lines: [
                ctx(1, 1, "export const DEFAULTS = {"),
                del(2, "  serialPerPr: false,"),
                add(2, "  serialPerPr: true,"),
                ctx(3, 3, "};"),
                ctx(4, 4, ""),
                ctx(5, 5, "export interface SchedulerOptions {"),
                del(6, "  maxConcurrent?: number;"),
                add(6, "  maxConcurrent: number;"),
                ctx(7, 7, "}"),
                ctx(8, 8, ""),
              ],
            },
            {
              header: "export class JobScheduler {",
              oldStart: 10,
              newStart: 10,
              lines: [
                ctx(10, 10, "  private readonly busyPrs = new Set<string>(["),
                del(11, '    "octo/purr#0",'),
                add(11, '    "octo/purr#1",'),
                ctx(12, 12, "  ]);"),
              ],
            },
            makeMethodHunk(15),
            makeMethodHunk(24),
            makeMethodHunk(32),
            makeMethodHunk(42),
            makeMethodHunk(52),
            makeMethodHunk(64),
          ] satisfies DiffHunk[],
        },
      ],
    };

    const client = await openPane({ viewMode: "unified" });
    for (const ws of [true, false]) {
      client.setQueryData(diffKey(fixtureRef, "unbound", "head", PATH, 3, ws), jobDiff);
    }
    for (const mode of ["shown", "hidden"] as const) {
      client.setQueryData(
        symbolsQuery(fixtureRef, "unbound", "head", PATH, mode).queryKey,
        jobSymbolsPayload,
      );
    }

    // Initially there are 8 separate hunks, and hunk 2 has a clickable `JobScheduler` segment
    await waitFor(() => {
      expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(8);
    });
    const jobSchedulerBtns = screen.getAllByRole("button", { name: "JobScheduler" });
    expect(jobSchedulerBtns.length).toBeGreaterThan(0);

    // Click `JobScheduler` to expand the class
    fireEvent.click(jobSchedulerBtns[0]!);

    // All 8 hunks merge into 1 hunk whose header is `DEFAULTS.serialPerPr, SchedulerOptions, JobScheduler.busyPrs, +6 more`
    await waitFor(() => {
      expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(1);
    });
    expect(screen.getByTestId("hunk-symbol-label").textContent).toBe(
      "DEFAULTS.serialPerPr, SchedulerOptions, JobScheduler.busyPrs, +6 more",
    );
    expect(screen.getByTestId("hunk-expanded-symbol-note").textContent).toBe(
      "context expanded to JobScheduler",
    );
    // The standalone `JobScheduler` segment is no longer in the visible header segments
    expect(screen.queryByRole("button", { name: "JobScheduler" })).toBeNull();

    // 1. A "Collapse JobScheduler" control exists in the note and is keyboard-reachable
    const collapseBtn = screen.getByRole("button", { name: "Collapse JobScheduler" });
    expect(collapseBtn.hasAttribute("data-symbol-seg")).toBe(true);
    expect(collapseBtn.getAttribute("data-symbol-clickable")).toBe("true");
    expect(collapseBtn.getAttribute("data-expanded")).toBe("true");

    // Activating it restores the original 8 hunks
    fireEvent.click(collapseBtn);
    await waitFor(() => {
      expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(8);
    });
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();

    // 2. Expand again, then collapse via the `+6 more` crumb menu
    fireEvent.click(screen.getAllByRole("button", { name: "JobScheduler" })[0]!);
    await waitFor(() => {
      expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(1);
    });
    fireEvent.click(screen.getByRole("button", { name: "6 more symbols" }));
    const menuCollapseItem = await screen.findByRole("menuitem", {
      name: "Collapse JobScheduler",
    });
    fireEvent.click(menuCollapseItem);
    await waitFor(() => {
      expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(8);
    });

    // 3. Expand again, focus a line inside the merged hunk (`JobScheduler.busyPrs`), and press `X` to collapse
    fireEvent.click(screen.getAllByRole("button", { name: "JobScheduler" })[0]!);
    await waitFor(() => {
      expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(1);
    });
    act(() => {
      useUi.setState({ focusLine: "RIGHT:11" });
      toggleFocusedHunkSymbol();
    });
    await waitFor(() => {
      expect(pane.querySelectorAll("tr.hunk-head")).toHaveLength(8);
    });
    expect(screen.queryByTestId("hunk-expanded-symbol-note")).toBeNull();
  });
});
