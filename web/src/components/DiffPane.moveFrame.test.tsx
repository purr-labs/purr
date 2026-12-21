import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent } from "@testing-library/react";
import { queryClient } from "../queryClient.ts";
import { resetDismissStackForTests } from "../lib/dismissStack.ts";
import { resetUi } from "../test/fixtures.tsx";
import {
  codeCellAt,
  isMoveHovered,
  MOVE_FIXTURE_PATH,
  numCellAt,
  numCellsOfRow,
  renderDiffPaneWithMoves,
  sameFileMove,
} from "../test/moveFixtures.tsx";

const cellAt = (side: "LEFT" | "RIGHT", n: number, kind: "num" | "code"): Element =>
  kind === "num" ? numCellAt(side, n) : codeCellAt(side, n);
const frameOf = (el: Element): string | null => el.getAttribute("data-move-frame");

describe("DiffPane moved-block frame", () => {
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

  it("split view frames both ends of a same-file move", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    for (const kind of ["num", "code"] as const) {
      expect(frameOf(cellAt("LEFT", 10, kind))).toBe("top");
      expect(frameOf(cellAt("LEFT", 11, kind))).toBe("mid");
      expect(frameOf(cellAt("LEFT", 12, kind))).toBe("bottom");
      expect(frameOf(cellAt("RIGHT", 40, kind))).toBe("top");
      expect(frameOf(cellAt("RIGHT", 42, kind))).toBe("bottom");
    }
    expect(cellAt("RIGHT", 39, "num").hasAttribute("data-move-key")).toBe(false);
    expect(cellAt("RIGHT", 39, "code").hasAttribute("data-move-key")).toBe(false);
    expect(cellAt("LEFT", 10, "num").getAttribute("data-move-key")).toBe("m-frame");
    expect(cellAt("RIGHT", 40, "num").getAttribute("data-move-key")).toBe("m-frame");
  });

  it("unified view frames both ends", () => {
    renderDiffPaneWithMoves([sameFileMove], "unified");
    expect(frameOf(cellAt("LEFT", 10, "num"))).toBe("top");
    expect(frameOf(cellAt("LEFT", 10, "code"))).toBe("top");
    expect(frameOf(cellAt("LEFT", 12, "code"))).toBe("bottom");
    expect(frameOf(cellAt("RIGHT", 40, "code"))).toBe("top");
    expect(frameOf(cellAt("RIGHT", 42, "num"))).toBe("bottom");
    expect(cellAt("RIGHT", 39, "code").hasAttribute("data-move-key")).toBe(false);
  });

  it("unified view puts the frame on both gutter cells of a moved row", () => {
    renderDiffPaneWithMoves([sameFileMove], "unified");
    for (const [n, edge] of [
      [10, "top"],
      [11, "mid"],
      [12, "bottom"],
    ] as const) {
      const cells = numCellsOfRow("LEFT", n);
      expect(cells).toHaveLength(2);
      for (const cell of cells) {
        expect(cell.getAttribute("data-move-key")).toBe("m-frame");
        expect(cell.getAttribute("data-move-frame")).toBe(edge);
      }
    }
    // Hovering the second (otherwise empty) gutter cell pairs the ends too.
    const second = numCellsOfRow("LEFT", 10)[1]!;
    fireEvent.pointerOver(second);
    expect(isMoveHovered(cellAt("RIGHT", 40, "code"))).toBe(true);
  });

  it("composes the frame with row bands in CSS instead of being overridden by them", () => {
    // jsdom computes no cascade, so pin the source: each band rule publishes --row-band and the
    // code-cell frame rules include it.
    const css = readFileSync(join(dirname(__filename), "../styles/diff-canvas.css"), "utf8");
    expect(css.match(/--row-band: inset/g)?.length).toBe(5);
    expect(css.match(/var\(--row-band, 0 0 transparent\)/g)?.length).toBe(4);
    expect(css).not.toMatch(/!important[^;]*move-frame/);
  });

  it("draws the frame at full accent, 1px at rest and 2px while hovered, in CSS", () => {
    // jsdom computes no cascade, so pin the source.
    const css = readFileSync(join(dirname(__filename), "../styles/diff-canvas.css"), "utf8");
    const at = css.indexOf("td[data-move-key] {");
    const vars = css.slice(at, css.indexOf("}", at));
    // Full accent at rest: no mix towards transparent, and hover no longer changes the colour.
    expect(vars).toMatch(/--move-frame: var\(--accent\);/);
    // Hover (--move-hover: 1, set by useMoveHoverPairing's pane rule) thickens it instead.
    expect(vars).toMatch(/--move-frame-w: calc\(1px \+ 1px \* var\(--move-hover\)\);/);
    // Every frame edge is drawn at that width, as an inset shadow (no layout change): none is a
    // fixed 1px any more.
    const frame = css.slice(
      css.indexOf("/* ---------- Moved-block frame"),
      css.indexOf("/* ---------- Line-level mark reviewed"),
    );
    const edges = frame.match(/inset [^,;]*var\(--move-frame\)/g) ?? [];
    expect(edges.length).toBe(20);
    for (const edge of edges) {
      expect(edge).toMatch(
        /^inset (var\(--move-frame-w\) 0|calc\(-1 \* var\(--move-frame-w\)\) 0|0 var\(--move-frame-w\)|0 calc\(-1 \* var\(--move-frame-w\)\)) 0 var\(--move-frame\)$/,
      );
    }
    expect(frame).not.toMatch(/border|outline/);
  });

  it("hovering one end lights both ends, and leaving clears them", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    const source = cellAt("LEFT", 10, "code");
    const target = cellAt("RIGHT", 40, "code");
    fireEvent.pointerOver(source);
    expect(isMoveHovered(source)).toBe(true);
    expect(isMoveHovered(target)).toBe(true);
    expect(isMoveHovered(cellAt("RIGHT", 39, "code"))).toBe(false);
    fireEvent.pointerOut(source);
    expect(isMoveHovered(source)).toBe(false);
    expect(isMoveHovered(target)).toBe(false);
  });

  it("existing move tint classes are unchanged", () => {
    renderDiffPaneWithMoves([sameFileMove], "split");
    expect(cellAt("LEFT", 10, "code").className).toContain("moved-code-source-line");
    expect(cellAt("RIGHT", 40, "code").className).toContain("moved-code-target-line");
    expect(cellAt("LEFT", 10, "code").className).not.toMatch(/frame|outline/);
  });
});
