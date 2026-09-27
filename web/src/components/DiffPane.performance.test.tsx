import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";

import { cycleContext } from "../actions.ts";
import {
  PLAIN_RENDER_LINES,
  WINDOWED_RENDER_LINES,
  renderPlain,
  renderWindowed,
} from "../lib/largeDiff.ts";
import { captureContextAnchors } from "../lib/panels.ts";
import * as queries from "../queries.ts";
import { emptyNotes, emptyReview, fixtureRef, makeSession, resetUi } from "../test/fixtures.tsx";
import { useUi } from "../store.ts";
import { DiffPane } from "./DiffPane.tsx";

const prKey = "octo/purr#7";

class InertObserver {
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
}

const tallDiff = (path: string) => ({
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      displayPath: path,
      status: "modified" as const,
      binary: false,
      additions: 850,
      deletions: 0,
      hunks: [
        {
          header: "",
          oldStart: 0,
          newStart: 1,
          lines: Array.from({ length: 850 }, (_, i) => ({
            type: "add" as const,
            oldNumber: null,
            newNumber: i + 1,
            text: `line ${i + 1}`,
          })),
        },
      ],
    },
  ],
});

/** An observer that reports every target intersecting, as if all were near the viewport. */
class EverythingVisibleObserver {
  constructor(private readonly callback: (entries: { isIntersecting: boolean }[]) => void) {}
  observe(): void {
    queueMicrotask(() => this.callback([{ isIntersecting: true }]));
  }
  unobserve(): void {}
  disconnect(): void {}
}

/** Additions on new lines `from..from+count-1`, as one hunk. */
const addedHunk = (from: number, count: number) => ({
  header: "",
  oldStart: 0,
  newStart: from,
  lines: Array.from({ length: count }, (_, i) => ({
    type: "add" as const,
    oldNumber: null,
    newNumber: from + i,
    text: `line ${from + i}`,
  })),
});

const diffWithHunks = (path: string, hunks: ReturnType<typeof addedHunk>[]) => ({
  whitespaceOnly: false,
  files: [
    {
      oldPath: path,
      path,
      displayPath: path,
      status: "modified" as const,
      binary: false,
      additions: hunks.reduce((total, hunk) => total + hunk.lines.length, 0),
      deletions: 0,
      hunks,
    },
  ],
});

describe("Diff performance invariants", () => {
  let client: QueryClient;

  const wrapper = ({ children }: { children: ReactNode }): ReactElement => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  beforeEach(() => {
    client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });
    resetUi({
      scope: "head",
      path: "src/widget.ts",
      hideWhitespace: true,
      booted: true,
      loadedLargeDiffs: new Set(["src/widget.ts"]),
    });
    client.setQueryData(queries.sessionKey(fixtureRef), makeSession());
    client.setQueryData(queries.reviewKey(fixtureRef), emptyReview);
    client.setQueryData(queries.notesKey(fixtureRef), emptyNotes);
  });

  afterEach(() => {
    client.clear();
    vi.restoreAllMocks();
  });

  it("enforces windowing threshold is <= 800 lines so large diffs are virtualized", () => {
    expect(WINDOWED_RENDER_LINES).toBeLessThanOrEqual(800);
    expect(renderWindowed(3000)).toBe(true);
    expect(renderWindowed(WINDOWED_RENDER_LINES)).toBe(false);
    expect(renderWindowed(WINDOWED_RENDER_LINES + 1)).toBe(true);

    // Syntax highlighting remains enabled up to PLAIN_RENDER_LINES (5000)
    expect(renderPlain(3000)).toBe(false);
    expect(PLAIN_RENDER_LINES).toBe(5000);
  });

  it("the diff scroll pane is size-contained, so a mounting chunk lays out only its own rows", () => {
    // Without size containment, a chunk mounting inside the pane re-lays out
    // every row already mounted (measured in Chrome: 32ms at 2 chunks, 112ms at
    // 10); with it, ~11-18ms regardless. The dock sizes the pane, never its
    // content, which is what makes the containment safe.
    const css = readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), "../styles/dock.css"),
      "utf-8",
    );
    const rule = /\.pr-dock \.diff\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(rule).toMatch(/height:\s*100%/);
    expect(rule).toMatch(/contain:\s*size\b/);
  });

  it("captureContextAnchors uses binary search with bounded DOM measurements on 3k-row tables", () => {
    const container = document.createElement("div");
    const table = document.createElement("table");
    const tbody = document.createElement("tbody");
    table.appendChild(tbody);
    container.appendChild(table);

    const rowCount = 3000;
    const rowHeight = 20;
    const containerHeight = 500;
    const scrollTop = 1500 * rowHeight; // viewing middle of table

    vi.spyOn(container, "getBoundingClientRect").mockReturnValue(
      new DOMRect(0, 0, 800, containerHeight),
    );

    let getBoundingClientRectCalls = 0;
    for (let i = 0; i < rowCount; i++) {
      const tr = document.createElement("tr");
      tr.setAttribute("data-right-key", `RIGHT:${i + 1}`);
      const top = i * rowHeight - scrollTop;
      vi.spyOn(tr, "getBoundingClientRect").mockImplementation(() => {
        getBoundingClientRectCalls++;
        return new DOMRect(0, top, 800, rowHeight);
      });
      tbody.appendChild(tr);
    }

    const captured = captureContextAnchors(container, null);

    // Bounded visible anchors
    expect(captured.anchors.length).toBeGreaterThanOrEqual(20);
    expect(captured.anchors.length).toBeLessThanOrEqual(30);

    // O(log N) + visible slice checks instead of 3,000 checks
    expect(getBoundingClientRectCalls).toBeLessThan(100);
  });

  it("does not attach a MutationObserver in single-file view (dir === null)", () => {
    const observeSpy = vi.spyOn(MutationObserver.prototype, "observe");

    const simpleDiff = {
      whitespaceOnly: false,
      files: [
        {
          oldPath: "src/widget.ts",
          path: "src/widget.ts",
          displayPath: "src/widget.ts",
          status: "modified" as const,
          binary: false,
          additions: 2,
          deletions: 0,
          hunks: [
            {
              header: "",
              oldStart: 0,
              newStart: 1,
              lines: [
                { type: "add" as const, oldNumber: null, newNumber: 1, text: "line 1" },
                { type: "add" as const, oldNumber: null, newNumber: 2, text: "line 2" },
              ],
            },
          ],
        },
      ],
    };

    client.setQueryData(["diff", prKey, "head", "src/widget.ts", 3, true], simpleDiff);
    client.setQueryData(["diff", prKey, "head", "src/widget.ts", 12, true], simpleDiff);
    render(<DiffPane />, { wrapper });
    observeSpy.mockClear();

    // Cycle context in single-file view
    act(() => useUi.setState({ context: 12 }));

    // MutationObserver should NOT observe the .diff container in single-file view
    const diffContainer = document.querySelector(".diff");
    expect(observeSpy.mock.calls.some(([target]) => target === diffContainer)).toBe(false);

    observeSpy.mockRestore();
  });

  it("prefetches full diff when cycling context to an intermediate step (<100k)", () => {
    const prefetchSpy = vi.spyOn(queries, "prefetchFullDiff");

    // Start at context 3
    act(() => useUi.setState({ context: 3, path: "src/widget.ts", pr: fixtureRef }));

    // Cycle to 12
    act(() => cycleContext());
    expect(useUi.getState().context).toBe(12);

    // Prefetch for full diff (100k) should have been triggered
    expect(prefetchSpy).toHaveBeenCalledWith(fixtureRef, "head", "src/widget.ts", true);
  });

  it("force-mounts the off-screen chunk holding targetAnchor immediately on render", () => {
    vi.stubGlobal("IntersectionObserver", InertObserver);

    // 850 lines > WINDOWED_RENDER_LINES (800) => 5 chunks.
    // Chunk 0 (1-200) is seeded. Chunks 1-3 (201-800) stay placeholders.
    // With focusLine="RIGHT:820", Chunk 4 (801-850) is force-mounted immediately.
    client.setQueryData(
      ["diff", prKey, "head", "src/widget.ts", 3, true],
      tallDiff("src/widget.ts"),
    );

    act(() => useUi.setState({ focusLine: "RIGHT:820" }));
    render(<DiffPane />, { wrapper });

    // Chunk 4 holding line 820 must be mounted immediately
    expect(document.querySelector('[data-right-key="RIGHT:820"]')).toBeTruthy();

    // Intermediate chunks (e.g. line 500) remain unmounted placeholders
    expect(document.querySelector('[data-right-key="RIGHT:500"]')).toBeNull();
    expect(document.querySelectorAll(".row-chunk-placeholder").length).toBeGreaterThan(0);

    vi.unstubAllGlobals();
  });

  it.each(["unified", "split"] as const)(
    "a context change does not carry mounted chunks into the new chunking (%s)",
    async (view) => {
      // Context 3: ten small hunks (850 lines, so windowed), one chunk each, all
      // near the viewport and mounted.
      vi.stubGlobal("IntersectionObserver", EverythingVisibleObserver);
      client.setQueryData(
        ["diff", prKey, "head", "src/widget.ts", 3, true],
        diffWithHunks(
          "src/widget.ts",
          Array.from({ length: 10 }, (_, i) => addedHunk(i * 200 + 1, 85)),
        ),
      );
      // Full context: one 2000-line hunk, ten chunks of 200 rows.
      client.setQueryData(
        ["diff", prKey, "head", "src/widget.ts", 100_000, true],
        diffWithHunks("src/widget.ts", [addedHunk(1, 2000)]),
      );
      act(() => useUi.setState({ view }));
      render(<DiffPane />, { wrapper });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(document.querySelectorAll(".row-chunk-placeholder")).toHaveLength(0);

      // Nothing is near the viewport from here on.
      vi.stubGlobal("IntersectionObserver", InertObserver);
      act(() => useUi.setState({ context: 100_000 }));

      // Only the seeded first chunk renders real rows: every chunk past it is a
      // placeholder until it nears the viewport.
      expect(document.querySelector('[data-right-key="RIGHT:1"]')).toBeTruthy();
      expect(document.querySelector('[data-right-key="RIGHT:1500"]')).toBeNull();
      expect(document.querySelectorAll(".row-chunk-placeholder")).toHaveLength(9);
      vi.unstubAllGlobals();
    },
    20_000,
  );

  it("preserves exact visible line offset in split view when toggling sidebar without double-jumping", () => {
    client.setQueryData(
      ["diff", prKey, "head", "src/widget.ts", 3, true],
      tallDiff("src/widget.ts"),
    );
    act(() => useUi.setState({ view: "split", sidebarOpen: true, focusLine: null }));
    render(<DiffPane />, { wrapper });

    const scrollerEl = document.querySelector<HTMLElement>(".diff")!;
    vi.spyOn(scrollerEl, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 500));
    Object.defineProperty(scrollerEl, "clientHeight", { value: 500, configurable: true });

    // Target line at offset 200
    const target = document.querySelector<HTMLElement>('[data-right-key="RIGHT:50"]')!;
    expect(target).toBeTruthy();
    vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 200, 800, 20));

    // Scroll to position
    scrollerEl.scrollTop = 100;

    let scrollCount = 0;
    const scrollSpy = vi.spyOn(Element.prototype, "scrollIntoView").mockImplementation(() => {
      scrollCount++;
    });

    // Toggle sidebar closed
    act(() => useUi.setState({ sidebarOpen: false }));

    // Scroll should be preserved without multiple scrollIntoView center-jumps
    expect(scrollCount).toBeLessThanOrEqual(1);

    scrollSpy.mockRestore();
  }, 15000);

  it("triggers bulk diff fetch when cycling context in folder view (dir !== null)", () => {
    const bulkSpy = vi.spyOn(queries, "fetchBulkDiff").mockResolvedValue({
      files: [],
      whitespaceOnly: false,
    });

    act(() => useUi.setState({ context: 3, dir: "src", path: "src/widget.ts", pr: fixtureRef }));

    act(() => cycleContext());
    expect(useUi.getState().context).toBe(12);

    // Should fetch bulk diff for the whole folder, not individual file diffs
    expect(bulkSpy).toHaveBeenCalledWith(fixtureRef, "head", 12, true);
    bulkSpy.mockRestore();
  });

  it("captures and preserves visibleSectionPath when viewing section header without code rows", () => {
    const container = document.createElement("div");
    const section = document.createElement("section");
    section.setAttribute("data-section-path", "src/header-only.ts");
    container.appendChild(section);

    vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 800, 500));
    vi.spyOn(section, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 150, 800, 100));

    const captured = captureContextAnchors(container, null);
    expect(captured.visibleSectionPath).toBe("src/header-only.ts");
    expect(captured.sectionOffsetTop).toBe(150);
  });
});
