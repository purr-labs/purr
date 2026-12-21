import type { CodeMove, DiffLine } from "@purr/api-types";
import "./movedCode.ts";

export type FrameEdge = { key: string; top: boolean; bottom: boolean };

/**
 * One side's frame keys by line number: the key of the first move (in the moves' order, as
 * `useMoveRowClass` decides) whose range on that side holds the line. `getMovesForFile` fills it
 * from this file's own ends while it fills the range sets, so a row's key is one lookup.
 */
export type FrameKeys = ReadonlyMap<number, string>;

/** The move's frame key: `groupId ?? id`, so a group's pairs pair up on hover. */
export const moveFrameKey = (move: CodeMove): string => move.groupId ?? move.id;

/** The row's frame key: only a `del` (source) or `add` (target) row can be framed. */
const keyOf = (
  line: DiffLine | null,
  side: "source" | "target",
  keys: FrameKeys,
): string | null => {
  if (!line) return null;
  const number = side === "source" ? line.oldNumber : line.newNumber;
  if (number === null || line.type !== (side === "source" ? "del" : "add")) return null;
  return keys.get(number) ?? null;
};

/**
 * One side's frame edges, from its rows in display order per hunk (a hunk boundary always closes
 * a frame), in one walk: a row's edge needs only its own key and its neighbours'.
 */
export const frameEdges = (
  hunks: readonly (readonly (DiffLine | null)[])[],
  side: "source" | "target",
  keys: FrameKeys,
): ReadonlyMap<DiffLine, FrameEdge> => {
  const edges = new Map<DiffLine, FrameEdge>();
  if (keys.size === 0) return edges;
  for (const rows of hunks) {
    let prev: string | null = null;
    let key = rows.length > 0 ? keyOf(rows[0]!, side, keys) : null;
    for (let i = 0; i < rows.length; i++) {
      const next = i + 1 < rows.length ? keyOf(rows[i + 1]!, side, keys) : null;
      const line = rows[i];
      if (line && key !== null) edges.set(line, { key, top: prev !== key, bottom: next !== key });
      prev = key;
      key = next;
    }
  }
  return edges;
};
