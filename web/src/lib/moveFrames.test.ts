import { describe, expect, it } from "vitest";
import type { CodeMove, DiffLine } from "@purr/api-types";
import { frameEdges, moveFrameKey, type FrameKeys } from "./moveFrames.ts";

const del = (n: number): DiffLine => ({ type: "del", oldNumber: n, newNumber: null, text: "x" });
const add = (n: number): DiffLine => ({ type: "add", oldNumber: null, newNumber: n, text: "x" });
const ctx = (o: number, n: number): DiffLine => ({
  type: "context",
  oldNumber: o,
  newNumber: n,
  text: "x",
});

const move = (
  id: string,
  s: [number, number],
  t: [number, number],
  groupId?: string,
): CodeMove => ({
  id,
  kind: "exact",
  source: { path: "a.ts", startLine: s[0], endLine: s[1] },
  target: { path: "b.ts", startLine: t[0], endLine: t[1] },
  ...(groupId ? { groupId } : {}),
});

/** One side's frame keys as getMovesForFile builds them: the first move holding a line keys it. */
const keysFor = (side: "source" | "target", moves: readonly CodeMove[]): FrameKeys => {
  const keys = new Map<number, string>();
  for (const m of moves) {
    const range = side === "source" ? m.source : m.target;
    for (let l = range.startLine; l <= range.endLine; l++)
      if (!keys.has(l)) keys.set(l, moveFrameKey(m));
  }
  return keys;
};

describe("frameEdges", () => {
  it("frames a 3-line moved block with top on its first row and bottom on its last", () => {
    const [r10, r11, r12] = [del(10), del(11), del(12)];
    const edges = frameEdges(
      [[r10, r11, r12]],
      "source",
      keysFor("source", [move("m", [10, 12], [50, 52])]),
    );
    expect(edges.get(r10)).toEqual({ key: "m", top: true, bottom: false });
    expect(edges.get(r11)).toEqual({ key: "m", top: false, bottom: false });
    expect(edges.get(r12)).toEqual({ key: "m", top: false, bottom: true });
  });

  it("leaves unchanged context rows inside a move's range unframed and splits the frame around them", () => {
    const [r10, r11, r12] = [del(10), ctx(11, 11), del(12)];
    const edges = frameEdges(
      [[r10, r11, r12]],
      "source",
      keysFor("source", [move("m", [10, 12], [50, 52])]),
    );
    expect(edges.get(r10)).toEqual({ key: "m", top: true, bottom: true });
    expect(edges.has(r11)).toBe(false);
    expect(edges.get(r12)).toEqual({ key: "m", top: true, bottom: true });
  });

  it("closes a frame at a hunk boundary", () => {
    const [a, b, c, d] = [del(10), del(11), del(12), del(13)];
    const edges = frameEdges(
      [
        [a, b],
        [c, d],
      ],
      "source",
      keysFor("source", [move("m", [10, 13], [50, 53])]),
    );
    expect(edges.get(a)).toEqual({ key: "m", top: true, bottom: false });
    expect(edges.get(b)).toEqual({ key: "m", top: false, bottom: true });
    expect(edges.get(c)).toEqual({ key: "m", top: true, bottom: false });
    expect(edges.get(d)).toEqual({ key: "m", top: false, bottom: true });
  });

  it("breaks a frame on an empty split cell", () => {
    const [a, b] = [del(10), del(11)];
    const edges = frameEdges(
      [[a, null, b]],
      "source",
      keysFor("source", [move("m", [10, 11], [50, 51])]),
    );
    expect(edges.get(a)).toEqual({ key: "m", top: true, bottom: true });
    expect(edges.get(b)).toEqual({ key: "m", top: true, bottom: true });
  });

  it("keys a group's pairs by groupId", () => {
    const m1 = move("m1", [10, 11], [50, 51], "g1");
    const m2 = move("m2", [10, 11], [70, 71], "g1");
    expect(moveFrameKey(m1)).toBe("g1");
    expect(moveFrameKey(m2)).toBe("g1");
    expect(moveFrameKey(move("solo", [1, 2], [3, 4]))).toBe("solo");
    const a = add(70);
    expect(frameEdges([[a]], "target", keysFor("target", [m1, m2])).get(a)?.key).toBe("g1");
  });

  it("frames target add rows by newNumber and ignores del rows on the target side", () => {
    const [a, b, d] = [add(50), add(51), del(50)];
    const edges = frameEdges(
      [[a, b, d]],
      "target",
      keysFor("target", [move("m", [10, 11], [50, 51])]),
    );
    expect(edges.get(a)).toEqual({ key: "m", top: true, bottom: false });
    expect(edges.get(b)).toEqual({ key: "m", top: false, bottom: true });
    expect(edges.has(d)).toBe(false);
  });
});
