import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import type { BlobLinesPayload, CodeMove, RemovalItem } from "@purr/api-types";
import * as actions from "../actions.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { queryClient } from "../queryClient.ts";
import { removedTextKey } from "../queries/keys.ts";
import {
  fixtureRef,
  makeFile,
  makeReview,
  makeSession,
  makeThread,
  resetUi,
} from "../test/fixtures.tsx";
import {
  MOVE_FIXTURE_PATH,
  codeCellAt,
  isMoveHovered,
  numCellAt,
  renderDiffPaneWithMoves,
  sameFileMove,
  setMovesFor,
} from "../test/moveFixtures.tsx";
import { GUTTER_WIDTH, openComposer } from "./DiffPane.tsx";

/**
 * Row height estimates taken (lib/wrapEstimate.ts, passed through): a table estimates each of its
 * chunks' rows on every render, so a count tells whether the table rendered again.
 */
const estimated = vi.hoisted(() => ({ rows: 0 }));
vi.mock("../lib/wrapEstimate.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/wrapEstimate.ts")>();
  return {
    ...actual,
    splitRowLines: (...args: Parameters<typeof actual.splitRowLines>) => {
      estimated.rows++;
      return actual.splitRowLines(...args);
    },
    unifiedRowLines: (...args: Parameters<typeof actual.unifiedRowLines>) => {
      estimated.rows++;
      return actual.unifiedRowLines(...args);
    },
  };
});

/** The arrow pieces under `root`, in document order, as `kind[-dir]@lane`. */
const drawn = (root: ParentNode | null): string[] =>
  [...(root?.querySelectorAll("[data-move-piece]") ?? [])].map((piece) => {
    const dir = piece.getAttribute("data-dir");
    return `${piece.getAttribute("data-move-piece")}${dir ? `-${dir}` : ""}@${piece.getAttribute("data-lane")}`;
  });

describe("DiffPane move arrows", () => {
  beforeEach(() => {
    resetUi({ scope: "head", path: MOVE_FIXTURE_PATH, hideWhitespace: false, booted: true });
    resetDismissStackForTests();
  });
  afterEach(() => {
    cleanup();
    resetDismissStackForTests();
    vi.restoreAllMocks();
    queryClient.clear();
  });

  const otherFileMove: CodeMove = {
    id: "m-away",
    kind: "exact",
    source: { path: MOVE_FIXTURE_PATH, startLine: 10, endLine: 12 },
    target: { path: "src/other.ts", startLine: 40, endLine: 42 },
  };

  /** The lane cell of the row holding `side:n` (its number cell's row). */
  const laneOf = (side: "LEFT" | "RIGHT", n: number): Element =>
    numCellAt(side, n).closest("tr")!.querySelector("td[data-move-lane]")!;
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
    expect(drawn(laneOf("LEFT", 11))).toEqual(["out-down@0"]);
    for (const [side, n] of between) {
      expect(drawn(laneOf(side, n)), `${side}:${n}`).toEqual(["through-down@0"]);
    }
    expect(drawn(laneOf("RIGHT", 41))).toEqual(["in-down@0"]);
    expect(drawn(laneOf("LEFT", 10))).toEqual([]);
    expect(drawn(laneOf("RIGHT", 42))).toEqual([]);
    // The second hunk's header sits between the ends, but it is sticky: a stroke on it would
    // hang loose while it is stuck, so the arrow passes under it and the header draws nothing.
    const head = hunkHeadRow(/@@ -39,2 \+38,6 @@/);
    expect(head.querySelectorAll(":scope > td")).toHaveLength(1);
    expect(head.querySelector("[data-move-piece]")).toBeNull();
    // The first hunk's header is above both ends: nothing crosses it either.
    expect(drawn(hunkHeadRow(/@@ -9,5 \+9,2 @@/))).toEqual([]);
  });

  it("split view: a Moved to banner and an open comment row between the ends carry the lane across in their own lane cell", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    // Split rows give the lane its own cell between the halves.
    const laneIn = (row: Element) => row.querySelector(":scope > td[data-move-lane]");
    // The target's banner sits above its first row (k7), between the ends.
    const banner = document.querySelector('tr[data-move-marker-row] [data-move-role="target"]')!;
    expect(drawn(laneIn(banner.closest("tr")!))).toEqual(["through@0"]);
    // A composer under new line 39 (k6) precedes k7.
    act(() => openComposer("RIGHT", 39, MOVE_FIXTURE_PATH));
    const composerRow = document.querySelector("tr textarea")!.closest("tr")!;
    expect(drawn(laneIn(composerRow))).toEqual(["through@0"]);
    // A row under a line precedes the next display row: under the out row (k2) the arrow is
    // already running; under the in row (k8) it has ended.
    const composerUnder = (side: "LEFT" | "RIGHT", n: number) => {
      act(() => openComposer(side, n, MOVE_FIXTURE_PATH));
      return document.querySelector("tr textarea")!.closest("tr")!;
    };
    expect(drawn(laneIn(composerUnder("LEFT", 11)))).toEqual(["through@0"]);
    expect(drawn(composerUnder("RIGHT", 41))).toEqual([]);
  });

  it.each(["split", "unified"] as const)(
    "%s view: the opened lines of a removal between the ends carry the arrow across",
    async (view) => {
      const gone = (id: string, line: number): RemovalItem => ({
        id,
        version: "v1",
        kind: "removed",
        count: 2,
        left: 2,
        done: [],
        firstLine: "one",
        placements: [
          {
            key: `RIGHT:${line}`,
            above: { side: "RIGHT", line },
            headLine: line,
            owner: null,
            look: [],
            onChanged: false,
            done: [],
            left: 2,
          },
        ],
      });
      const session = makeSession();
      session.summary.changedSinceReview = [
        {
          path: MOVE_FIXTURE_PATH,
          headPath: MOVE_FIXTURE_PATH,
          fileId: MOVE_FIXTURE_PATH,
          status: "changed",
          lines: 4,
          groups: [],
          items: [gone("between", 39), gone("past", 42)],
        },
      ];
      const { client } = renderDiffPaneWithMoves([sameFileMove], view, { session });
      const spots = (): HTMLElement[] =>
        screen.getAllByRole("button", { name: /2 lines you reviewed were removed here/ });
      for (const [index, id] of ["between", "past"].entries()) {
        client.setQueryData(removedTextKey(fixtureRef, "unbound", id, "v1"), {
          id,
          lines: ["one", "two"],
          html: null,
        });
        await act(async () => fireEvent.click(spots()[index]!));
      }
      const lines = [...document.querySelectorAll("tr[data-removed-line]")];
      // The second is below the row the arrow ends on.
      expect(lines.map(drawn)).toEqual([["through@0"], ["through@0"], [], []]);
      // The folded line spans the table, as a banner does.
      expect(drawn(document.querySelector("tr[data-removal-key]"))).toEqual([]);
      // Every row of the diff keeps the piece it had.
      for (const [side, n] of between.filter(([of]) => view === "split" || of === "RIGHT")) {
        expect(drawn(laneOf(side, n)), `${side}:${n}`).toEqual(["through-down@0"]);
      }
      expect(drawn(laneOf("RIGHT", 41))).toEqual(["in-down@0"]);
    },
  );

  it("unified view: the arrow passes under full-width banner, comment and thread rows between the ends, drawing nothing on them", () => {
    // A thread on new line 38 (k5): its row sits between the ends.
    renderDiffPaneWithMoves([sameFileMove], "unified", {
      review: makeReview({
        threads: [
          makeThread({ id: "T-between", path: MOVE_FIXTURE_PATH, line: 38, side: "RIGHT" }),
        ],
      }),
    });
    // The arrow itself is drawn in the line rows' lane cells.
    expect(drawn(laneOf("LEFT", 11))).toEqual(["out-down@0"]);
    expect(drawn(laneOf("RIGHT", 41))).toEqual(["in-down@0"]);
    const full = (row: Element) => {
      expect(row.querySelectorAll(":scope > td"), "a full-width row").toHaveLength(1);
      return row.querySelector("[data-move-piece]");
    };
    // The target's banner sits above its first row (k7), between the ends.
    const banner = document.querySelector('tr[data-move-marker-row] [data-move-role="target"]')!;
    expect(full(banner.closest("tr")!)).toBeNull();
    const thread = document.querySelector('[data-thread-id="T-between"]')!;
    expect(full(thread.closest("tr")!)).toBeNull();
    // A composer under the out row (k2) and under new line 39 (k6), both between the ends.
    for (const [side, n] of [
      ["LEFT", 11],
      ["RIGHT", 39],
    ] as const) {
      act(() => openComposer(side, n, MOVE_FIXTURE_PATH));
      expect(
        full(document.querySelector("tr textarea")!.closest("tr")!),
        `${side}:${n}`,
      ).toBeNull();
    }
  });

  it("unified view draws the same arrow in its lane column", () => {
    renderDiffPaneWithMoves([sameFileMove], "unified");
    expect(drawn(laneOf("LEFT", 11))).toEqual(["out-down@0"]);
    // A unified context row's number cells answer to its new line.
    const unifiedBetween: [side: "LEFT" | "RIGHT", n: number][] = [
      ["LEFT", 12],
      ["RIGHT", 10],
      ["RIGHT", 38],
      ["RIGHT", 39],
      ["RIGHT", 40],
    ];
    for (const [side, n] of unifiedBetween) {
      expect(drawn(laneOf(side, n)), `${side}:${n}`).toEqual(["through-down@0"]);
    }
    expect(drawn(laneOf("RIGHT", 41))).toEqual(["in-down@0"]);
    // The lane sits between the gutters and the code.
    const row = numCellAt("LEFT", 12).closest("tr")!;
    const cells = [...row.children];
    expect(cells.indexOf(laneOf("LEFT", 12))).toBe(cells.indexOf(codeCellAt("LEFT", 12)) - 1);
    // The hunk header between the ends draws no lane: the arrow passes under it.
    expect(hunkHeadRow(/@@ -39,2 \+38,6 @@/).querySelector("[data-move-piece]")).toBeNull();
    // Inside the frame, the lane cell carries the frame's edges across.
    expect(laneOf("LEFT", 10).getAttribute("data-move-frame")).toBe("top");
    expect(laneOf("LEFT", 12).getAttribute("data-move-frame")).toBe("bottom");
    expect(laneOf("LEFT", 10).getAttribute("data-move-key")).toBe("m-frame");
  });

  it("a move to another file draws no lane pieces and no stub", () => {
    renderDiffPaneWithMoves([otherFileMove], "split");
    expect(document.querySelector("[data-move-piece], [data-move-stub]")).toBeNull();
    expect(laneOf("LEFT", 11).querySelector("button")).toBeNull();
    expect(drawn(document.body)).toEqual([]);
  });

  it.each(["split", "unified"] as const)(
    "%s view: moves arriving without a same-file move leave the table unrendered (only the lanes read them)",
    async (view) => {
      estimated.rows = 0;
      const { client } = renderDiffPaneWithMoves([], view);
      expect(estimated.rows, "the table estimates its rows").toBeGreaterThan(0);
      // The pane's own first-render follow-ups (its reading place, thread placements) settle first:
      // wait until a few turns pass with no new estimate, rather than a fixed delay a busy worker
      // could outrun.
      let quietTurns = 0;
      for (let turn = 0; turn < 200 && quietTurns < 5; turn++) {
        const before = estimated.rows;
        await act(async () => {
          await new Promise((settled) => setTimeout(settled, 10));
        });
        quietTurns = estimated.rows === before ? quietTurns + 1 : 0;
      }
      expect(quietTurns, "the pane settled").toBe(5);
      estimated.rows = 0;
      act(() => {
        setMovesFor(client, [otherFileMove]);
      });
      await waitFor(() =>
        expect(document.querySelector("[data-move-key]"), "the move arrived").not.toBeNull(),
      );
      // The rows that show the move re-render on their own; the table and its chunks do not (a cold
      // diff step's moves arriving re-rendered every chunk while the table read the move context).
      expect(estimated.rows).toBe(0);
      expect(drawn(document.body)).toEqual([]);
    },
  );

  it("hovering the arrow's lane cell lights both ends' frames", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    const piece = laneOf("LEFT", 13).querySelector('[data-move-piece="through"]')!;
    fireEvent.pointerOver(piece);
    expect(isMoveHovered(codeCellAt("LEFT", 10))).toBe(true);
    expect(isMoveHovered(codeCellAt("RIGHT", 40))).toBe(true);
    expect(isMoveHovered(piece)).toBe(true);
    // The pane knows a move is hovered, so the other moves' arrows can dim.
    expect(piece.closest("[data-move-hovering]")).not.toBeNull();
    fireEvent.pointerOut(piece);
    expect(isMoveHovered(codeCellAt("RIGHT", 40))).toBe(false);
    expect(piece.closest("[data-move-hovering]")).toBeNull();
  });

  it("pins the lane drawing in CSS: absolute pieces, and no layer over any row", () => {
    // jsdom computes no cascade, so pin the source.
    const css = readFileSync(resolve(process.cwd(), "web/src/styles/diff-canvas.css"), "utf8");
    const rule = (selector: string): string => {
      const at = css.indexOf(`${selector} {`);
      expect(at, selector).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf("}", at));
    };
    // Pieces never take part in layout, so they cannot change a row's height.
    expect(rule("[data-move-piece]")).toMatch(/position: absolute;/);
    // Arrows are full accent and 2px wide at rest (frames are 1px until hovered), and fit three lanes
    // (1, 5, 9px: 2px apart) and the arrowhead in the 16px column (the browser test pins the
    // hits).
    expect(rule("[data-move-piece]")).toMatch(/--move-frame: var\(--accent\);/);
    expect(rule("[data-move-piece]")).not.toMatch(/color-mix/);
    expect(rule('[data-move-piece="through"]')).toMatch(/width: 2px;/);
    // An elbow draws (and takes the pointer) only with its two 2px legs, never its box.
    expect(rule('[data-move-leg="run"]')).toMatch(/width: 2px;/);
    expect(rule('[data-move-leg="turn"]')).toMatch(/height: 2px;/);
    expect(rule("[data-move-piece]")).toMatch(/--lane-x: 9px;/);
    expect(rule('[data-move-piece][data-lane="1"]')).toMatch(/--lane-x: 5px;/);
    expect(rule('[data-move-piece][data-lane="2"]')).toMatch(/--lane-x: 1px;/);
    expect(css).not.toMatch(/data-move-stub/);
    // No row draws over the lane: rows spanning the table leave a gap where the arrow passes
    // under them, so there is no overlay layer and nothing publishes the lane's offset for one.
    expect(css).not.toMatch(/data-move-overlay|--move-lane-x/);
    expect(rule("table.diff-table.nowrap:not(.split) td[data-move-lane]")).toMatch(
      new RegExp(`left: ${2 * GUTTER_WIDTH}px;`),
    );
    // The unified lane carries the frame's top and bottom edges at the frame's own width, so they
    // thicken on hover with the gutters' and code's (DiffPane.moveFrame.test.tsx pins those).
    for (const edge of ["top", "bottom", "both"]) {
      const laneFrame = rule(`td[data-move-lane][data-move-key][data-move-frame="${edge}"]`);
      const insets = laneFrame.match(/inset [^,;]*var\(--move-frame\)/g) ?? [];
      expect(insets.length, edge).toBe(edge === "both" ? 2 : 1);
      for (const inset of insets) expect(inset, edge).toMatch(/var\(--move-frame-w\)/);
    }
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
      renderDiffPaneWithMoves([sameFileMove], view, {
        session: makeSession({
          headFiles: [makeFile(MOVE_FIXTURE_PATH, { blob: "blob-at-head" })],
        }),
        review: makeReview({
          threads: [makeThread({ id: "T", path: MOVE_FIXTURE_PATH, line: 2, side: "RIGHT" })],
        }),
      });
      await screen.findAllByText("L2");
      try {
        // The arrow leaves the source block's middle row and enters the target's.
        expect(drawn(laneOf("LEFT", 11))).toEqual(["out-down@0"]);
        expect(drawn(laneOf("RIGHT", 41))).toEqual(["in-down@0"]);
        // The context row after the source (old 13, new 10); unified numbers it by its new line.
        const after = view === "split" ? laneOf("LEFT", 13) : laneOf("RIGHT", 10);
        expect(drawn(after)).toEqual(["through-down@0"]);
        // Nothing lands on the spliced rows above, or on the ends' other rows.
        for (const n of [1, 2, 3, 4, 5]) {
          const lane = laneOf("RIGHT", n);
          expect(drawn(lane), `RIGHT:${n}`).toEqual([]);
        }
        expect(drawn(laneOf("LEFT", 10))).toEqual([]);
        expect(drawn(laneOf("RIGHT", 42))).toEqual([]);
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
