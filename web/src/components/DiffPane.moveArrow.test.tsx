import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import type {
  BlobLinesPayload,
  CodeMove,
  DiffFile,
  MarksPayload,
  MovesResponse,
  SessionPayload,
} from "@purr/api-types";
import {
  diffKey,
  marksKey,
  marksPrefix,
  movedSinceReviewKey,
  movesKey,
  notesKey,
  reviewKey,
  sessionKey,
} from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DiffPane, GUTTER_WIDTH, MOVE_LANE_WIDTH, openComposer } from "./DiffPane.tsx";
import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { isMoveHovered } from "../test/moveFixtures.tsx";

const testMarksKey = (scope: string) => marksKey(fixtureRef, "unbound", scope, "shown");
import {
  emptyNotes,
  emptyReview,
  fixtureRef,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
  diffAt,
} from "../test/fixtures.tsx";

const cellAt = (side: "LEFT" | "RIGHT", n: number, kind: "num" | "code"): Element => {
  const num = document.querySelector(`td.num[data-line-key="${side}:${n}"]`);
  if (kind === "num") return num!;
  // Split view's code cell follows its number cell; unified's code cell ends the row.
  const row = num!.closest("tr")!;
  const cells = [...row.querySelectorAll(`td.code[data-side="${side}"]`)];
  return (cells.length > 0 ? cells[0] : row.querySelector("td.code"))!;
};

describe("DiffPane move arrows", () => {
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

  const line = (
    type: "del" | "add" | "context",
    o: number | null,
    n: number | null,
    text: string,
  ) => ({ type, oldNumber: o, newNumber: n, text }) as const;
  const diffFile: DiffFile = {
    oldPath: "src/widget.ts",
    oldBlob: null,
    newBlob: null,
    path: "src/widget.ts",
    displayPath: "src/widget.ts",
    status: "modified",
    binary: false,
    additions: 4,
    deletions: 3,
    hunks: [
      {
        header: "@@ -9,5 +9,2 @@",
        oldStart: 9,
        newStart: 9,
        lines: [
          line("context", 9, 9, "before();"),
          line("del", 10, null, "function moved() {"),
          line("del", 11, null, "  return 1;"),
          line("del", 12, null, "}"),
          line("context", 13, 10, "after();"),
        ],
      },
      {
        header: "@@ -39,2 +38,6 @@",
        oldStart: 39,
        newStart: 38,
        lines: [
          line("context", 39, 38, "tail();"),
          line("add", null, 39, "// unmoved addition"),
          line("add", null, 40, "function moved() {"),
          line("add", null, 41, "  return 1;"),
          line("add", null, 42, "}"),
        ],
      },
    ],
  };
  const sameFileMove: CodeMove = {
    id: "m-frame",
    kind: "exact",
    source: { path: "src/widget.ts", startLine: 10, endLine: 12 },
    target: { path: "src/widget.ts", startLine: 40, endLine: 42 },
  };

  const renderDiffPaneWithMoves = (
    moves: CodeMove[] | MovesResponse = [sameFileMove],
    view: "unified" | "split" = "unified",
    customSession?: SessionPayload,
    initialMarks?: MarksPayload,
    review = emptyReview,
  ): QueryClient & { rerender: (ui: ReactElement) => void } => {
    resetUi({ scope: "head", path: "src/widget.ts", hideWhitespace: false, booted: true, view });
    const session = customSession ?? makeSession();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } },
    });

    client.setQueryData(sessionKey(fixtureRef), session);
    client.setQueryData(reviewKey(fixtureRef), review);
    client.setQueryData(notesKey(fixtureRef, "unbound"), emptyNotes);

    queryClient.setQueryData(sessionKey(fixtureRef), session);
    queryClient.setQueryData(reviewKey(fixtureRef), review);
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

  const otherFileMove: CodeMove = {
    id: "m-away",
    kind: "exact",
    source: { path: "src/widget.ts", startLine: 10, endLine: 12 },
    target: { path: "src/other.ts", startLine: 40, endLine: 42 },
  };

  /** The lane cell of the row holding `side:n` (its number cell's row). */
  const laneOf = (side: "LEFT" | "RIGHT", n: number): Element =>
    cellAt(side, n, "num").closest("tr")!.querySelector("td[data-move-lane]")!;
  const hunkHeadRow = (header: RegExp): Element => screen.getByText(header).closest("tr")!;

  // Display rows, the same in both views here: hunk 1 is k0..k4 (old 9–13), hunk 2 is k5..k9
  // (new 38–42). The source's framed rows are k1..k3 (anchor k2), the target's k7..k9 (anchor k8).
  const between: [side: "LEFT" | "RIGHT", n: number][] = [
    ["LEFT", 12],
    ["LEFT", 13],
    ["LEFT", 39],
    ["RIGHT", 39],
    ["RIGHT", 40],
  ];

  it("split view: every row between the ends carries a through piece in lane 0, and the hunk header between them draws none", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    expect(laneOf("LEFT", 11).getAttribute("data-lane0")).toBe("out-down");
    for (const [side, n] of between) {
      expect(laneOf(side, n).getAttribute("data-lane0"), `${side}:${n}`).toBe("through-down");
    }
    expect(laneOf("RIGHT", 41).getAttribute("data-lane0")).toBe("in-down");
    expect(laneOf("LEFT", 10).hasAttribute("data-lane0")).toBe(false);
    expect(laneOf("RIGHT", 42).hasAttribute("data-lane0")).toBe(false);
    // The second hunk's header sits between the ends, but it is sticky: a stroke on it would
    // hang loose while it is stuck, so the arrow passes under it and the header draws nothing.
    const head = hunkHeadRow(/@@ -39,2 \+38,6 @@/);
    expect(head.querySelectorAll(":scope > td")).toHaveLength(1);
    expect(head.querySelector("[data-move-overlay], [data-move-piece]")).toBeNull();
    // The first hunk's header is above both ends: nothing crosses it either.
    expect(hunkHeadRow(/@@ -9,5 \+9,2 @@/).querySelector("[data-lanes-across]")).toBeNull();
  });

  it.each(["split", "unified"] as const)(
    "a Moved to banner and an open comment row between the ends carry the lane across (%s)",
    (view) => {
      renderDiffPaneWithMoves([sameFileMove], view);
      // Split rows give the lane its own cell between the halves; unified full-width rows draw it
      // in a layer over their one cell.
      const laneIn = (row: Element) =>
        row.querySelector(
          view === "split" ? ":scope > td[data-move-lane]" : ":scope > td > [data-move-overlay]",
        );
      // The target's banner sits above its first row (k7), between the ends.
      const banner = document.querySelector('tr[data-move-marker-row] [data-move-role="target"]')!;
      const bannerLane = laneIn(banner.closest("tr")!);
      expect(bannerLane?.getAttribute("data-lanes-across")).toBe("0");
      expect(bannerLane?.querySelector('[data-move-piece="through"]')).not.toBeNull();
      // A composer under new line 39 (k6) precedes k7.
      act(() => openComposer("RIGHT", 39, "src/widget.ts"));
      const composerRow = document.querySelector("tr textarea")!.closest("tr")!;
      if (view === "unified") expect(composerRow.querySelectorAll(":scope > td")).toHaveLength(1);
      const composerLane = laneIn(composerRow);
      expect(composerLane?.getAttribute("data-lanes-across")).toBe("0");
      expect(composerLane?.querySelector('[data-move-piece="through"]')).not.toBeNull();
      // A row under a line precedes the next display row: under the out row (k2) the arrow is
      // already running; under the in row (k8) it has ended.
      const composerLaneUnder = (side: "LEFT" | "RIGHT", n: number) => {
        act(() => openComposer(side, n, "src/widget.ts"));
        return document.querySelector("tr textarea")!.closest("tr")!;
      };
      expect(laneIn(composerLaneUnder("LEFT", 11))?.getAttribute("data-lanes-across")).toBe("0");
      expect(composerLaneUnder("RIGHT", 41).querySelector("[data-lanes-across]")).toBeNull();
    },
  );

  it("unified view draws the same arrow in its lane column", () => {
    renderDiffPaneWithMoves([sameFileMove], "unified");
    expect(laneOf("LEFT", 11).getAttribute("data-lane0")).toBe("out-down");
    // A unified context row's number cells answer to its new line.
    const unifiedBetween: [side: "LEFT" | "RIGHT", n: number][] = [
      ["LEFT", 12],
      ["RIGHT", 10],
      ["RIGHT", 38],
      ["RIGHT", 39],
      ["RIGHT", 40],
    ];
    for (const [side, n] of unifiedBetween) {
      expect(laneOf(side, n).getAttribute("data-lane0"), `${side}:${n}`).toBe("through-down");
    }
    expect(laneOf("RIGHT", 41).getAttribute("data-lane0")).toBe("in-down");
    // The lane sits between the gutters and the code.
    const row = cellAt("LEFT", 12, "num").closest("tr")!;
    const cells = [...row.children];
    expect(cells.indexOf(laneOf("LEFT", 12))).toBe(cells.indexOf(cellAt("LEFT", 12, "code")) - 1);
    // The hunk header between the ends draws no lane: the arrow passes under it.
    expect(
      hunkHeadRow(/@@ -39,2 \+38,6 @@/).querySelector("[data-move-overlay], [data-move-piece]"),
    ).toBeNull();
    // Inside the frame, the lane cell carries the frame's edges across.
    expect(laneOf("LEFT", 10).getAttribute("data-move-frame")).toBe("top");
    expect(laneOf("LEFT", 12).getAttribute("data-move-frame")).toBe("bottom");
    expect(laneOf("LEFT", 10).getAttribute("data-move-key")).toBe("m-frame");
  });

  it("a move to another file draws no lane pieces and no stub", () => {
    renderDiffPaneWithMoves([otherFileMove], "split");
    expect(document.querySelector("[data-move-piece], [data-move-stub]")).toBeNull();
    expect(laneOf("LEFT", 11).querySelector("button")).toBeNull();
    expect(document.querySelector("[data-lanes-across]")).toBeNull();
  });

  it("hovering the arrow's lane cell lights both ends' frames", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    const piece = laneOf("LEFT", 13).querySelector('[data-move-piece="through"]')!;
    fireEvent.pointerOver(piece);
    expect(isMoveHovered(cellAt("LEFT", 10, "code"))).toBe(true);
    expect(isMoveHovered(cellAt("RIGHT", 40, "code"))).toBe(true);
    expect(isMoveHovered(piece)).toBe(true);
    // The pane knows a move is hovered, so the other moves' arrows can dim.
    expect(piece.closest("[data-move-hovering]")).not.toBeNull();
    fireEvent.pointerOut(piece);
    expect(isMoveHovered(cellAt("RIGHT", 40, "code"))).toBe(false);
    expect(piece.closest("[data-move-hovering]")).toBeNull();
  });

  it("pins the lane drawing in CSS: absolute pieces, and the full-width rows' layer above the cards", () => {
    // jsdom computes no cascade, so pin the source.
    const css = readFileSync(resolve(process.cwd(), "web/src/styles/diff-canvas.css"), "utf8");
    const rule = (selector: string): string => {
      const at = css.indexOf(`${selector} {`);
      expect(at, selector).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf("}", at));
    };
    // Pieces never take part in layout, so they cannot change a row's height.
    expect(rule("[data-move-piece]")).toMatch(/position: absolute;/);
    // Arrows are full accent and 2px wide at rest (frames alone are subtle), and fit three lanes
    // (2, 7, 12px) in the 16px column.
    expect(rule("[data-move-piece]")).toMatch(/--move-frame: var\(--accent\);/);
    expect(rule("[data-move-piece]")).not.toMatch(/color-mix/);
    expect(rule('[data-move-piece="through"]')).toMatch(/width: 2px;/);
    expect(
      rule('[data-move-piece="in"],\n:where(table.diff-table:not(.split)) [data-move-piece="out"]'),
    ).toMatch(/border-left-width: 2px;/);
    expect(rule("[data-move-piece]")).toMatch(/--lane-x: 12px;/);
    expect(rule('[data-move-piece][data-lane="1"]')).toMatch(/--lane-x: 7px;/);
    expect(rule('[data-move-piece][data-lane="2"]')).toMatch(/--lane-x: 2px;/);
    expect(css).not.toMatch(/data-move-stub/);
    // Full-width rows: a layer above the cards (annotation cards sit at z-index 3), transparent
    // to clicks except on its strokes, whose lane strip is MOVE_LANE_WIDTH wide at --move-lane-x
    // and sticks with the line rows' lane cells (both gutters) in nowrap unified.
    // The cells that can host the layer are its containing block statically, never through
    // :has() (every td on the hot path, and it would flip the cell's positioning as moves arrive).
    expect(css).not.toMatch(/:has\([^)]*data-move-overlay/);
    expect(
      rule(".comment-row:not(.comment-row-split) > td,\ntr[data-move-marker-row] > td"),
    ).toMatch(/position: relative;/);
    const cardZ = Number(/z-index: (\d+)/.exec(rule(".annotation-row td > div"))![1]);
    const overlay = rule("[data-move-overlay]");
    expect(Number(/z-index: (\d+)/.exec(overlay)![1])).toBeGreaterThan(cardZ);
    expect(overlay).toMatch(/position: absolute;\s*inset: 0;/);
    expect(overlay).toMatch(/pointer-events: none;/);
    expect(rule("[data-move-overlay-lane] > [data-move-piece]")).toMatch(/pointer-events: auto;/);
    const strip = rule("[data-move-overlay-lane]");
    expect(strip).toMatch(new RegExp(`width: ${MOVE_LANE_WIDTH}px;`));
    expect(strip).toMatch(/height: 100%;\s*margin-left: var\(--move-lane-x/);
    expect(rule("table.diff-table.nowrap:not(.split) [data-move-overlay-lane]")).toMatch(
      new RegExp(`position: sticky;\\s*left: ${2 * GUTTER_WIDTH}px;`),
    );
    expect(rule("table.diff-table.nowrap:not(.split) td[data-move-lane]")).toMatch(
      new RegExp(`left: ${2 * GUTTER_WIDTH}px;`),
    );
    // Hovering one move dims the others' arrows.
    expect(rule("[data-move-hovering] [data-move-piece]")).toMatch(
      /opacity: calc\(0\.35 \+ 0\.65 \* var\(--move-hover\)\);/,
    );
  });

  it.each(["split", "unified"] as const)(
    "draws the arrow on the framed rows when a thread splices context rows in above it (%s)",
    async (view) => {
      // A thread on new line 2, outside the hunks: its context rows (lines around 2) are fetched
      // and spliced in as a hunk above both ends, so every later display row moves down.
      vi.stubGlobal(
        "fetch",
        vi.fn((url: string) => {
          if (!url.includes("/lines?")) return new Promise(() => {});
          const params = new URL(url, "http://x").searchParams;
          const from = Number(params.get("from"));
          const to = Number(params.get("to"));
          const payload: BlobLinesPayload = {
            rev: params.get("rev") ?? "",
            path: params.get("path") ?? "",
            from,
            to,
            lines: Array.from({ length: to - from + 1 }, (_, i) => `L${from + i}`),
          };
          return Promise.resolve({ ok: true, json: () => Promise.resolve(payload) });
        }),
      );
      renderDiffPaneWithMoves(
        [sameFileMove],
        view,
        makeSession({ headFiles: [makeFile("src/widget.ts", { blob: "blob-at-head" })] }),
        undefined,
        makeReview({
          threads: [makeThread({ id: "T", path: "src/widget.ts", line: 2, side: "RIGHT" })],
        }),
      );
      await screen.findAllByText("L2");
      try {
        // The arrow leaves the source block's middle row and enters the target's.
        expect(laneOf("LEFT", 11).getAttribute("data-lane0")).toBe("out-down");
        expect(laneOf("RIGHT", 41).getAttribute("data-lane0")).toBe("in-down");
        // The context row after the source (old 13, new 10); unified numbers it by its new line.
        const after = view === "split" ? laneOf("LEFT", 13) : laneOf("RIGHT", 10);
        expect(after.getAttribute("data-lane0")).toBe("through-down");
        // Nothing lands on the spliced rows above, or on the ends' other rows.
        for (const n of [1, 2, 3, 4, 5]) {
          const lane = laneOf("RIGHT", n);
          expect(lane.hasAttribute("data-lane0"), `RIGHT:${n}`).toBe(false);
        }
        expect(laneOf("LEFT", 10).hasAttribute("data-lane0")).toBe(false);
        expect(laneOf("RIGHT", 42).hasAttribute("data-lane0")).toBe(false);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  it("clicking an out or in piece jumps to the other end", () => {
    const jump = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});
    renderDiffPaneWithMoves([sameFileMove], "split");
    fireEvent.click(laneOf("LEFT", 11).querySelector('[data-move-piece="out"]')!);
    expect(jump).toHaveBeenLastCalledWith(sameFileMove.target, "RIGHT", { split: false });
    fireEvent.click(laneOf("RIGHT", 41).querySelector('[data-move-piece="in"]')!);
    expect(jump).toHaveBeenLastCalledWith(sameFileMove.source, "LEFT", { split: false });
    // A through piece is not a jump.
    fireEvent.click(laneOf("LEFT", 13).querySelector('[data-move-piece="through"]')!);
    expect(jump).toHaveBeenCalledTimes(2);
  });
});
