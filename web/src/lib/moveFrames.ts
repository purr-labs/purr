import type { CodeMove, DiffLine } from "@purr/api-types";
import "./movedCode.ts";

export type FrameEdge = { key: string; top: boolean; bottom: boolean };

/** The move's frame key: `groupId ?? id`, so a group's pairs pair up on hover. */
export const moveFrameKey = (move: CodeMove): string => move.groupId ?? move.id;

/** The key of the first move whose range on `side` holds this line (as `useMoveRowClass` decides). */
const keyOf = (
  line: DiffLine | null,
  side: "source" | "target",
  moves: readonly CodeMove[],
): string | null => {
  if (!line) return null;
  const number = side === "source" ? line.oldNumber : line.newNumber;
  if (number === null || line.type !== (side === "source" ? "del" : "add")) return null;
  for (const move of moves) {
    const range = side === "source" ? move.source : move.target;
    if (number >= range.startLine && number <= range.endLine) return moveFrameKey(move);
  }
  return null;
};

/** One side's rows in display order, per hunk (a hunk boundary always closes a frame). */
export const frameEdges = (
  hunks: readonly (readonly (DiffLine | null)[])[],
  side: "source" | "target",
  moves: readonly CodeMove[],
): ReadonlyMap<DiffLine, FrameEdge> => {
  const edges = new Map<DiffLine, FrameEdge>();
  for (const rows of hunks) {
    const keys = rows.map((line) => keyOf(line, side, moves));
    rows.forEach((line, i) => {
      const key = keys[i];
      if (!line || key === null || key === undefined) return;
      edges.set(line, { key, top: keys[i - 1] !== key, bottom: keys[i + 1] !== key });
    });
  }
  return edges;
};
