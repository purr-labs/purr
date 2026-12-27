// The changed lines of a file's All changes diff in the order they show, and how far a place in
// the file is from them. Distances count the file's unchanged lines, not rows on screen, so they
// are the same in split and unified view and with any amount of context.

import type { DiffHunk, Side } from "@purr/api-types";

export interface RowRef {
  side: Side;
  line: number;
}

interface ChangedRow extends RowRef {
  /** The head line it is, or for a deleted line the one it stands before. */
  at: number;
}

export interface ChangedRows {
  /** The file's added lines, by head line. */
  added: ReadonlySet<number>;
  /** Its deleted lines, by base line, each with the head line it stands before. */
  deletedBefore: ReadonlyMap<number, number>;
  /** The changed line nearest to the row `above` with at most `reach` unchanged lines between; the one above on a tie. */
  nearest: (above: RowRef, reach: number) => RowRef | null;
}

/** How many of `sorted` (ascending) satisfy `isBefore`, which holds for a prefix of them. */
const prefixCount = <T>(sorted: readonly T[], isBefore: (x: T) => boolean): number => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (isBefore(sorted[mid]!)) low = mid + 1;
    else high = mid;
  }
  return low;
};

export const changedRowsOf = (hunks: readonly DiffHunk[]): ChangedRows => {
  const rows: ChangedRow[] = [];
  for (const { lines } of hunks) {
    // The head line each row stands before: known from the row after it, or the one ahead of it.
    let next: number | null = null;
    const nexts = lines.map(() => 0);
    for (let i = lines.length - 1; i >= 0; i--) {
      next = lines[i]!.newNumber ?? next;
      nexts[i] = next ?? 0;
    }
    let last = 0;
    lines.forEach((line, i) => {
      if (line.newNumber !== null) last = line.newNumber;
      if (line.type === "add") rows.push({ side: "RIGHT", line: line.newNumber!, at: last });
      else if (line.type === "del") {
        rows.push({ side: "LEFT", line: line.oldNumber!, at: nexts[i]! || last + 1 });
      }
    });
  }
  const added = rows.flatMap((r) => (r.side === "RIGHT" ? [r.line] : []));
  const deletedBefore = new Map(rows.flatMap((r) => (r.side === "LEFT" ? [[r.line, r.at]] : [])));
  const indexOfDeleted = new Map(rows.flatMap((r, i) => (r.side === "LEFT" ? [[r.line, i]] : [])));
  /** How many unchanged lines head has before its line `n`. */
  const unchangedBefore = (n: number): number => n - 1 - prefixCount(added, (line) => line < n);
  const refOf = ({ side, line }: RowRef): RowRef => ({ side, line });
  return {
    added: new Set(added),
    deletedBefore,
    nearest: (above, reach) => {
      const at = above.side === "RIGHT" ? above.line : deletedBefore.get(above.line);
      if (at === undefined) return null;
      const here = unchangedBefore(at);
      // Where the place falls among the changed rows: a deleted line stands before its head line.
      const below =
        above.side === "LEFT"
          ? indexOfDeleted.get(above.line)!
          : prefixCount(rows, (r) => r.at < at || (r.at === at && r.side === "LEFT"));
      const up = rows[below - 1];
      const down = rows[below];
      const upBy = up ? here - unchangedBefore(up.at) : Infinity;
      const downBy = down ? unchangedBefore(down.at) - here : Infinity;
      if (Math.min(upBy, downBy) > reach) return null;
      return refOf(upBy <= downBy ? up! : down!);
    },
  };
};
