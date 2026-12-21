import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import type { ReactNode } from "react";
import type { CodeMove, DiffLine } from "@purr/api-types";
import * as actions from "../actions.ts";
import { laneTableFor, type FileMoves } from "../lib/movedCode.ts";
import type { LaneRow } from "../lib/moveLanes.ts";
import { MoveLaneCell, MoveLanesContext } from "./MoveLaneCell.tsx";
import { MoveContext } from "./MoveMarkers.tsx";

const del = (n: number): DiffLine => ({ type: "del", oldNumber: n, newNumber: null, text: "" });
const add = (n: number): DiffLine => ({ type: "add", oldNumber: null, newNumber: n, text: "" });
const ctx = (o: number, n: number): DiffLine => ({
  type: "context",
  oldNumber: o,
  newNumber: n,
  text: "",
});
const row = (line: DiffLine): LaneRow => ({ left: line, right: line });

// Unified rows: k0 ctx, k1 del 2 (source), k2..k3 ctx, k4 add 5 (target), k5 ctx.
const rows: LaneRow[] = [ctx(1, 1), del(2), ctx(3, 2), ctx(4, 3), add(5), ctx(5, 6)].map(row);
const sameFile: CodeMove = {
  id: "m",
  kind: "exact",
  source: { path: "a.ts", startLine: 2, endLine: 2 },
  target: { path: "a.ts", startLine: 5, endLine: 5 },
};
const harness = (moves: CodeMove[], laneRows: readonly LaneRow[] = rows) => {
  const fileMoves: FileMoves = {
    sources: new Map(),
    targets: new Map(),
    sourceRangeLines: new Set(),
    targetRangeLines: new Set(),
    all: moves,
    frames: { source: new Map(), target: new Map() },
    sameFile: moves,
  };
  const lanes = laneTableFor(() => laneRows, fileMoves);
  return ({ children }: { children: ReactNode }): ReactNode => (
    <MoveContext.Provider value={{ fileMoves, onCompare: vi.fn(), base: "b", head: "h" }}>
      <MoveLanesContext.Provider value={lanes}>
        <table>
          <tbody>
            <tr>{children}</tr>
          </tbody>
        </table>
      </MoveLanesContext.Provider>
    </MoveContext.Provider>
  );
};

const laneAt = (k: number, moves: CodeMove[], laneRows?: readonly LaneRow[]): Element => {
  render(<MoveLaneCell k={k} />, { wrapper: harness(moves, laneRows) });
  return document.querySelector("td[data-move-lane]")!;
};

describe("MoveLaneCell", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders row k's out/through/in pieces as keyed spans", () => {
    const expected: [number, string | null][] = [
      [0, null],
      [1, "out-down"],
      [2, "through-down"],
      [3, "through-down"],
      [4, "in-down"],
      [5, null],
    ];
    for (const [k, value] of expected) {
      const lane = laneAt(k, [sameFile]);
      const pieces = [...lane.querySelectorAll("[data-move-piece]")];
      expect(pieces, `row ${k}`).toHaveLength(value === null ? 0 : 1);
      const piece = pieces[0];
      expect(piece?.getAttribute("data-move-key") ?? null).toBe(value === null ? null : "m");
      expect(
        piece ? `${piece.getAttribute("data-move-piece")}-${piece.getAttribute("data-dir")}` : null,
      ).toBe(value);
      expect(piece?.getAttribute("data-lane") ?? null).toBe(value === null ? null : "0");
      // Arrows are decoration: hidden from assistive tech.
      expect(lane.getAttribute("aria-hidden")).toBe("true");
      cleanup();
    }
  });

  it("renders a bare lane cell for a cross-file move: no pieces, no button", () => {
    const cross: CodeMove = {
      id: "x",
      kind: "exact",
      source: { path: "a.ts", startLine: 2, endLine: 2 },
      target: { path: "src/other.ts", startLine: 40, endLine: 44 },
    };
    const lane = laneAt(1, [cross]);
    expect(lane.querySelector("[data-move-piece], button")).toBeNull();
    expect(lane.getAttribute("aria-hidden")).toBe("true");
  });

  it("draws a group's arrow ending on a row the group's other arrow runs past, both pieces, no key clash", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    // One source (k0) copied to k1 and k2: k1 is the first copy's in and the second's through.
    const copy = (id: string, line: number): CodeMove => ({
      id,
      kind: "exact",
      groupId: "g",
      source: { path: "a.ts", startLine: 2, endLine: 2 },
      target: { path: "a.ts", startLine: line, endLine: line },
    });
    const lane = laneAt(1, [copy("c1", 5), copy("c2", 6)], [del(2), add(5), add(6)].map(row));
    expect(
      [...lane.querySelectorAll("[data-move-piece]")].map((p) => p.getAttribute("data-move-piece")),
    ).toEqual(["in", "through"]);
    expect(error).not.toHaveBeenCalled();
  });

  it("draws a move whose ends share a split row as one straight piece, which is not a jump", () => {
    const jump = vi.spyOn(actions, "jumpToMoveLocation").mockImplementation(() => {});
    const lane = laneAt(0, [sameFile], [{ left: del(2), right: add(5) }]);
    const pieces = [...lane.querySelectorAll("[data-move-piece]")];
    expect(pieces.map((p) => p.getAttribute("data-move-piece"))).toEqual(["straight"]);
    expect(pieces[0]!.getAttribute("data-move-key")).toBe("m");
    expect(pieces[0]!.hasAttribute("data-lane")).toBe(false);
    fireEvent.click(pieces[0]!);
    expect(jump).not.toHaveBeenCalled();
  });

  it("renders a bare lane cell with no moves", () => {
    const lane = laneAt(1, []);
    expect(lane.children).toHaveLength(0);
    expect([...lane.attributes].map((a) => a.name).toSorted()).toEqual([
      "aria-hidden",
      "data-move-lane",
    ]);
  });
});
