import { describe, expect, it, vi } from "vitest";
import { renderHook, act } from "@testing-library/react";
import type { CodeMove, MovesResponse } from "@purr/api-types";
import { setGestureActiveForTesting, resetGestureTrackingForTests } from "./gesture.ts";
import {
  buildContextLineRequests,
  buildLeadingContextRows,
  buildTrailingContextRows,
  clampLineMarkRange,
  extractLinesFromState,
  findFirstVisibleRowAnchor,
  restoreScrollAnchor,
  splitContextRequests,
  useProgressiveMoves,
} from "./moveContext.ts";
import type { BlobLinesState } from "../queries.ts";
import { createElement, type ReactNode } from "react";
import { NO_PLACE_KEEPING, PlaceKeeperContext, type PlaceKeeper } from "./placeKeeper.ts";

describe("moveContext", () => {
  const sampleMove: CodeMove = {
    id: "m1",
    kind: "exact",
    source: { path: "src/old.ts", startLine: 10, endLine: 15 },
    target: { path: "src/new.ts", startLine: 20, endLine: 25 },
  };

  describe("buildContextLineRequests", () => {
    it("returns empty array for contextLines <= 0", () => {
      expect(buildContextLineRequests(sampleMove, "base1", "head1", 0)).toEqual([]);
      expect(buildContextLineRequests(sampleMove, "base1", "head1", -1)).toEqual([]);
    });

    it("returns empty array if expectedBase or expectedHead is missing", () => {
      expect(buildContextLineRequests(sampleMove, "", "head1", 3)).toEqual([]);
      expect(buildContextLineRequests(sampleMove, "base1", "", 3)).toEqual([]);
    });

    it("generates leading and trailing requests for both endpoints when > 1", () => {
      const requests = buildContextLineRequests(sampleMove, "base1", "head1", 3);
      expect(requests).toEqual([
        { rev: "base1", path: "src/old.ts", from: 7, to: 9 },
        { rev: "base1", path: "src/old.ts", from: 16, to: 18 },
        { rev: "head1", path: "src/new.ts", from: 17, to: 19 },
        { rev: "head1", path: "src/new.ts", from: 26, to: 28 },
      ]);
    });

    it("handles BOF: omits leading request when startLine === 1", () => {
      const bofMove: CodeMove = {
        id: "m-bof",
        kind: "exact",
        source: { path: "src/bof.ts", startLine: 1, endLine: 5 },
        target: { path: "src/dest.ts", startLine: 2, endLine: 6 },
      };

      const requests = buildContextLineRequests(bofMove, "base1", "head1", 3);
      // Source starts at 1, so no source leading request.
      // Target starts at 2, so target leading request is from 1 to 1.
      expect(requests).toEqual([
        { rev: "base1", path: "src/bof.ts", from: 6, to: 8 },
        { rev: "head1", path: "src/dest.ts", from: 1, to: 1 },
        { rev: "head1", path: "src/dest.ts", from: 7, to: 9 },
      ]);
    });

    it("clamps leading from to 1 when startLine - contextLines < 1", () => {
      const nearBofMove: CodeMove = {
        id: "m-near",
        kind: "exact",
        source: { path: "src/a.ts", startLine: 3, endLine: 5 },
        target: { path: "src/b.ts", startLine: 10, endLine: 12 },
      };
      const requests = buildContextLineRequests(nearBofMove, "base1", "head1", 12);
      const srcLeading = requests.find((r) => r.path === "src/a.ts" && r.from <= 2);
      expect(srcLeading).toEqual({ rev: "base1", path: "src/a.ts", from: 1, to: 2 });
    });
  });

  describe("extractLinesFromState", () => {
    it("returns empty array for loading or failed states", () => {
      expect(extractLinesFromState({ status: "loading" })).toEqual([]);
      expect(extractLinesFromState({ status: "failed" })).toEqual([]);
      expect(extractLinesFromState(undefined)).toEqual([]);
    });

    it("maps loaded lines with correct 1-based line numbers", () => {
      const state: BlobLinesState = {
        status: "loaded",
        payload: {
          rev: "base1",
          path: "src/old.ts",
          from: 10,
          to: 12,
          lines: ["line 10", "line 11", "line 12"],
        },
      };
      expect(extractLinesFromState(state)).toEqual([
        { line: 10, text: "line 10" },
        { line: 11, text: "line 11" },
        { line: 12, text: "line 12" },
      ]);
    });

    it("handles EOF clipped payloads where fewer lines are returned", () => {
      const state: BlobLinesState = {
        status: "loaded",
        payload: {
          rev: "base1",
          path: "src/old.ts",
          from: 50,
          to: 51,
          lines: ["line 50", "line 51"], // requested up to 60, but only 2 lines
        },
      };
      expect(extractLinesFromState(state)).toEqual([
        { line: 50, text: "line 50" },
        { line: 51, text: "line 51" },
      ]);
    });

    it("handles empty lines payload at EOF", () => {
      const state: BlobLinesState = {
        status: "loaded",
        payload: {
          rev: "base1",
          path: "src/old.ts",
          from: 100,
          to: 99,
          lines: [],
        },
      };
      expect(extractLinesFromState(state)).toEqual([]);
    });
  });

  describe("buildLeadingContextRows (bottom-aligned)", () => {
    it("returns empty array when both sides have no leading context", () => {
      expect(buildLeadingContextRows([], [])).toEqual([]);
    });

    it("bottom-aligns when lengths differ: padding/spacers appear at the top", () => {
      const sourceLines = [
        { line: 7, text: "s7" },
        { line: 8, text: "s8" },
        { line: 9, text: "s9" },
      ];
      const targetLines = [{ line: 1, text: "t1" }];

      const rows = buildLeadingContextRows(sourceLines, targetLines);
      expect(rows).toHaveLength(3);

      // Row 0: source line 7, target spacer
      expect(rows[0]).toEqual({
        sourceLineNumber: 7,
        sourceText: "s7",
        targetLineNumber: null,
        targetText: null,
        status: "context",
        isContext: true,
      });

      // Row 1: source line 8, target spacer
      expect(rows[1]).toEqual({
        sourceLineNumber: 8,
        sourceText: "s8",
        targetLineNumber: null,
        targetText: null,
        status: "context",
        isContext: true,
      });

      // Row 2: source line 9, target line 1 (immediately adjacent to moved block)
      expect(rows[2]).toEqual({
        sourceLineNumber: 9,
        sourceText: "s9",
        targetLineNumber: 1,
        targetText: "t1",
        status: "context",
        isContext: true,
      });
    });

    it("handles symmetric leading context with no spacers", () => {
      const sourceLines = [
        { line: 1, text: "s1" },
        { line: 2, text: "s2" },
      ];
      const targetLines = [
        { line: 5, text: "t5" },
        { line: 6, text: "t6" },
      ];
      const rows = buildLeadingContextRows(sourceLines, targetLines);
      expect(rows).toEqual([
        {
          sourceLineNumber: 1,
          sourceText: "s1",
          targetLineNumber: 5,
          targetText: "t5",
          status: "context",
          isContext: true,
        },
        {
          sourceLineNumber: 2,
          sourceText: "s2",
          targetLineNumber: 6,
          targetText: "t6",
          status: "context",
          isContext: true,
        },
      ]);
    });
  });

  describe("buildTrailingContextRows (top-aligned)", () => {
    it("returns empty array when both sides have no trailing context", () => {
      expect(buildTrailingContextRows([], [])).toEqual([]);
    });

    it("top-aligns when lengths differ: padding/spacers appear at the bottom", () => {
      const sourceLines = [{ line: 16, text: "s16" }];
      const targetLines = [
        { line: 26, text: "t26" },
        { line: 27, text: "t27" },
        { line: 28, text: "t28" },
      ];

      const rows = buildTrailingContextRows(sourceLines, targetLines);
      expect(rows).toHaveLength(3);

      // Row 0: source line 16, target line 26 (immediately adjacent to moved block)
      expect(rows[0]).toEqual({
        sourceLineNumber: 16,
        sourceText: "s16",
        targetLineNumber: 26,
        targetText: "t26",
        status: "context",
        isContext: true,
      });

      // Row 1: source spacer, target line 27
      expect(rows[1]).toEqual({
        sourceLineNumber: null,
        sourceText: null,
        targetLineNumber: 27,
        targetText: "t27",
        status: "context",
        isContext: true,
      });

      // Row 2: source spacer, target line 28
      expect(rows[2]).toEqual({
        sourceLineNumber: null,
        sourceText: null,
        targetLineNumber: 28,
        targetText: "t28",
        status: "context",
        isContext: true,
      });
    });
  });

  describe("clampLineMarkRange", () => {
    it("keeps line within bounds for single click", () => {
      expect(clampLineMarkRange("LEFT", sampleMove, 12, null)).toEqual({ start: 12, end: 12 });
      expect(clampLineMarkRange("RIGHT", sampleMove, 22, null)).toEqual({ start: 22, end: 22 });
    });

    it("clamps out-of-bounds line to move range", () => {
      // Below move startLine (e.g. from context line)
      expect(clampLineMarkRange("LEFT", sampleMove, 8, null)).toEqual({ start: 10, end: 10 });
      // Above move endLine (e.g. from context line)
      expect(clampLineMarkRange("LEFT", sampleMove, 20, null)).toEqual({ start: 15, end: 15 });
    });

    it("clamps shift-click range and anchors to move boundary", () => {
      // Anchor was inside, target click was in context line 5
      expect(clampLineMarkRange("LEFT", sampleMove, 5, 12)).toEqual({ start: 10, end: 12 });
      // Anchor was in context line 20, target click was in context line 5
      expect(clampLineMarkRange("LEFT", sampleMove, 5, 20)).toEqual({ start: 10, end: 15 });
    });
  });

  describe("splitContextRequests", () => {
    it("disambiguates requests for same-file intra-move endpoints", () => {
      const sameFileMove: CodeMove = {
        id: "m-same",
        kind: "exact",
        source: { path: "src/file.ts", startLine: 20, endLine: 25 },
        target: { path: "src/file.ts", startLine: 5, endLine: 10 },
      };
      const requests = buildContextLineRequests(sameFileMove, "rev1", "rev1", 3);
      const split = splitContextRequests(sameFileMove, "rev1", "rev1", requests);

      // Source leading ends at 19
      expect(split.sourceLeading).toEqual({ rev: "rev1", path: "src/file.ts", from: 17, to: 19 });
      // Source trailing starts at 26
      expect(split.sourceTrailing).toEqual({ rev: "rev1", path: "src/file.ts", from: 26, to: 28 });
      // Target leading ends at 4
      expect(split.targetLeading).toEqual({ rev: "rev1", path: "src/file.ts", from: 2, to: 4 });
      // Target trailing starts at 11
      expect(split.targetTrailing).toEqual({ rev: "rev1", path: "src/file.ts", from: 11, to: 13 });
    });
  });

  describe("findFirstVisibleRowAnchor (binary search)", () => {
    it("returns null if container has no rows", () => {
      const container = document.createElement("div");
      expect(findFirstVisibleRowAnchor(container)).toBeNull();
    });

    it("binary searches to find the first visible row in viewport", () => {
      const container = document.createElement("div");
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
        top: 100,
        bottom: 500,
        left: 0,
        right: 500,
        width: 500,
        height: 400,
        x: 0,
        y: 100,
        toJSON: () => {},
      });

      // Create 20 rows, each 20px high
      // Row 0..4 are above viewport (y: 0..100)
      // Row 5 is straddling or right at top (top: 100, bottom: 120)
      for (let i = 0; i < 20; i++) {
        const tr = document.createElement("tr");
        tr.setAttribute("data-left-key", `LEFT:${i}`);
        const rowTop = i * 20;
        const rowBottom = rowTop + 20;
        vi.spyOn(tr, "getBoundingClientRect").mockReturnValue({
          top: rowTop,
          bottom: rowBottom,
          left: 0,
          right: 500,
          width: 500,
          height: 20,
          x: 0,
          y: rowTop,
          toJSON: () => {},
        });
        container.appendChild(tr);
      }

      const anchor = findFirstVisibleRowAnchor(container);
      expect(anchor).toBeTruthy();
      // Row 5 has top: 100, bottom: 120, which is bottom > 100 (first visible!)
      expect(anchor?.key).toBe("LEFT:5");
      expect(anchor?.offsetTop).toBe(0); // 100 - 100 = 0
    });

    it("ignores non-code boundary rows during binary search and resolves the visible code row", () => {
      const container = document.createElement("div");
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
        top: 100,
        bottom: 500,
        left: 0,
        right: 500,
        width: 500,
        height: 400,
        x: 0,
        y: 100,
        toJSON: () => {},
      });

      // Insert 2 context rows (y: 0..40), a boundary row (y: 40..60), and moved rows (y: 60..200)
      for (let i = 0; i < 10; i++) {
        if (i === 2) {
          // Boundary row with data-boundary attribute and no code keys
          const boundaryTr = document.createElement("tr");
          boundaryTr.className = "move-boundary-row move-boundary-start";
          boundaryTr.setAttribute("data-boundary", "start");
          vi.spyOn(boundaryTr, "getBoundingClientRect").mockReturnValue({
            top: 40,
            bottom: 60,
            left: 0,
            right: 500,
            width: 500,
            height: 20,
            x: 0,
            y: 40,
            toJSON: () => {},
          });
          container.appendChild(boundaryTr);
        }

        const tr = document.createElement("tr");
        tr.setAttribute("data-left-key", `LEFT:${i}`);
        const rowTop = i < 2 ? i * 20 : (i + 1) * 20;
        const rowBottom = rowTop + 20;
        vi.spyOn(tr, "getBoundingClientRect").mockReturnValue({
          top: rowTop,
          bottom: rowBottom,
          left: 0,
          right: 500,
          width: 500,
          height: 20,
          x: 0,
          y: rowTop,
          toJSON: () => {},
        });
        container.appendChild(tr);
      }

      const anchor = findFirstVisibleRowAnchor(container);
      expect(anchor).toBeTruthy();
      // Row index 4 (code line LEFT:4) has top: 100, bottom: 120, which is visible at container.top 100
      expect(anchor?.key).toBe("LEFT:4");
      expect(anchor?.offsetTop).toBe(0);
    });
  });

  describe("restoreScrollAnchor", () => {
    it("adjusts container.scrollTop by exact delta when row has shifted", () => {
      const container = document.createElement("div");
      container.scrollTop = 100;
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
        top: 200,
        bottom: 600,
        left: 0,
        right: 500,
        width: 500,
        height: 400,
        x: 0,
        y: 200,
        toJSON: () => {},
      });

      const tr = document.createElement("tr");
      tr.setAttribute("data-right-key", "RIGHT:10");
      // Row has shifted down by 40px (from offsetTop 50 to 90)
      vi.spyOn(tr, "getBoundingClientRect").mockReturnValue({
        top: 290,
        bottom: 310,
        left: 0,
        right: 500,
        width: 500,
        height: 20,
        x: 0,
        y: 290,
        toJSON: () => {},
      });
      container.appendChild(tr);

      const anchor = { key: "RIGHT:10", offsetTop: 50 };
      const delta = restoreScrollAnchor(container, anchor, (by) => {
        container.scrollTop += by;
      });
      expect(delta).toBe(40);
      expect(container.scrollTop).toBe(140);
    });

    it("does not adjust scrollTop for delta <= 0.5px", () => {
      const container = document.createElement("div");
      container.scrollTop = 100;
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
        top: 200,
        bottom: 600,
        left: 0,
        right: 500,
        width: 500,
        height: 400,
        x: 0,
        y: 200,
        toJSON: () => {},
      });

      const tr = document.createElement("tr");
      tr.setAttribute("data-right-key", "RIGHT:10");
      // Row offset is 50.3 (delta 0.3 <= 0.5)
      vi.spyOn(tr, "getBoundingClientRect").mockReturnValue({
        top: 250.3,
        bottom: 270.3,
        left: 0,
        right: 500,
        width: 500,
        height: 20,
        x: 0,
        y: 250.3,
        toJSON: () => {},
      });
      container.appendChild(tr);

      const anchor = { key: "RIGHT:10", offsetTop: 50 };
      const delta = restoreScrollAnchor(container, anchor, (by) => {
        container.scrollTop += by;
      });
      expect(delta).toBe(0);
      expect(container.scrollTop).toBe(100);
    });

    it("scopes lookup to sectionPath when provided", () => {
      const container = document.createElement("div");
      container.scrollTop = 100;
      vi.spyOn(container, "getBoundingClientRect").mockReturnValue({
        top: 200,
        bottom: 600,
        left: 0,
        right: 500,
        width: 500,
        height: 400,
        x: 0,
        y: 200,
        toJSON: () => {},
      });

      const sec1 = document.createElement("section");
      sec1.setAttribute("data-section-path", "file1.ts");
      const tr1 = document.createElement("tr");
      tr1.setAttribute("data-right-key", "RIGHT:10");
      vi.spyOn(tr1, "getBoundingClientRect").mockReturnValue({
        top: 220,
        bottom: 240,
        left: 0,
        right: 500,
        width: 500,
        height: 20,
        x: 0,
        y: 220,
        toJSON: () => {},
      });
      sec1.appendChild(tr1);
      container.appendChild(sec1);

      const sec2 = document.createElement("section");
      sec2.setAttribute("data-section-path", "file2.ts");
      const tr2 = document.createElement("tr");
      tr2.setAttribute("data-right-key", "RIGHT:10");
      vi.spyOn(tr2, "getBoundingClientRect").mockReturnValue({
        top: 280,
        bottom: 300,
        left: 0,
        right: 500,
        width: 500,
        height: 20,
        x: 0,
        y: 280,
        toJSON: () => {},
      });
      sec2.appendChild(tr2);
      container.appendChild(sec2);

      // Restore targeting file2.ts
      const anchor = { key: "RIGHT:10", offsetTop: 50, sectionPath: "file2.ts" };
      const delta = restoreScrollAnchor(container, anchor, (by) => {
        container.scrollTop += by;
      });
      // tr2 in sec2 is at top: 280, container at 200 => currentOffset 80 - 50 = 30
      expect(delta).toBe(30);
      expect(container.scrollTop).toBe(130);
    });
  });

  describe("useProgressiveMoves", () => {
    const baseMoves: MovesResponse = {
      base: "base-sha",
      head: "head-sha",
      moves: [],
      limited: false,
      complete: false,
      skippedFiles: 0,
      skippedPaths: [],
    };

    it("takes new data immediately when diff is not mounted or file not visible", () => {
      const { result, rerender } = renderHook(
        ({ currentMoves }) => useProgressiveMoves({ currentMoves }),
        { initialProps: { currentMoves: baseMoves } },
      );
      expect(result.current).toEqual(baseMoves);

      const nextMoves: MovesResponse = {
        ...baseMoves,
        moves: [sampleMove],
        complete: true,
      };

      rerender({ currentMoves: nextMoves });
      expect(result.current).toEqual(nextMoves);
    });

    it("defers applying late results during an active gesture, then applies once idle", () => {
      resetGestureTrackingForTests();
      setGestureActiveForTesting(true);

      const { result, rerender } = renderHook(
        ({ currentMoves }) => useProgressiveMoves({ currentMoves }),
        { initialProps: { currentMoves: baseMoves } },
      );
      expect(result.current).toEqual(baseMoves);

      const nextMoves: MovesResponse = {
        ...baseMoves,
        moves: [sampleMove],
        complete: true,
      };

      // Arrive during gesture
      rerender({ currentMoves: nextMoves });
      // Should still be deferred
      expect(result.current).toEqual(baseMoves);

      // End gesture
      act(() => {
        setGestureActiveForTesting(false);
      });

      // Now applied
      expect(result.current).toEqual(nextMoves);
    });

    // The diff pane's place keeper holds the reader as marker rows land (each
    // is a block of its own) and is the one way to scroll the pane: applying
    // moves scrolls nothing and reads no row geometry.
    it("applies moves on screen without scrolling the pane or reading row geometry", () => {
      vi.useFakeTimers();
      try {
        const container = document.createElement("div");
        document.body.append(container);
        container.scrollTop = 100;
        vi.spyOn(container, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 200, 500, 400));
        const table = document.createElement("table");
        const row = document.createElement("tr");
        row.setAttribute("data-right-key", "RIGHT:10");
        table.append(row);
        container.append(table);
        let reads = 0;
        vi.spyOn(row, "getBoundingClientRect").mockImplementation(() => {
          reads += 1;
          return new DOMRect(0, 250, 500, 20);
        });
        const scrolled: number[] = [];
        const keeper: PlaceKeeper = {
          ...NO_PLACE_KEEPING,
          owns: (element) => element === container,
          scrollPaneBy: (delta) => scrolled.push(delta),
        };
        const containerRef = { current: container };
        const wrapper = ({ children }: { children: ReactNode }): ReactNode =>
          createElement(PlaceKeeperContext.Provider, { value: keeper }, children);
        const { result, rerender } = renderHook(
          ({ currentMoves }) => useProgressiveMoves({ currentMoves, containerRef }),
          { initialProps: { currentMoves: baseMoves }, wrapper },
        );
        const next = { ...baseMoves, moves: [sampleMove] };
        rerender({ currentMoves: next });
        act(() => {
          vi.advanceTimersByTime(1000);
        });
        expect(result.current).toEqual(next);
        expect(scrolled).toEqual([]);
        expect(container.scrollTop).toBe(100);
        expect(reads).toBe(0);
      } finally {
        vi.useRealTimers();
        document.body.innerHTML = "";
      }
    });

    it("takes new data immediately on scope/rev change (navigation)", () => {
      const { result, rerender } = renderHook(
        ({ currentMoves }) => useProgressiveMoves({ currentMoves }),
        { initialProps: { currentMoves: baseMoves } },
      );
      expect(result.current).toEqual(baseMoves);

      const newScopeMoves: MovesResponse = {
        base: "other-base",
        head: "other-head",
        moves: [sampleMove],
        limited: false,
        complete: true,
        skippedFiles: 0,
        skippedPaths: [],
      };

      rerender({ currentMoves: newScopeMoves });
      expect(result.current).toEqual(newScopeMoves);
    });
  });
});
