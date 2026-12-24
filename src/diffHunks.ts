/**
 * Rows and hunks of a parsed diff, for the two steps that rebuild them: the
 * shown diff's repair (realign.ts) and the hidden view (hideWhitespace.ts).
 *
 * Pure.
 */

import type { DiffHunk, DiffLine } from "@purr/api-types";

/** A row and the "No newline at end of file" marker that qualifies it, if any. */
export interface Unit {
  row: DiffLine;
  marker: DiffLine | null;
}

export const isChange = (unit: Unit): boolean => unit.row.type === "add" || unit.row.type === "del";

export const unitsOf = (hunk: DiffHunk): Unit[] => {
  const units: Unit[] = [];
  for (const row of hunk.lines) {
    const owner = units.at(-1);
    if (row.type === "meta" && owner) owner.marker = row;
    else units.push({ row, marker: null });
  }
  return units;
};

/**
 * Where one side of a hunk starts, by git's convention: its first line on that
 * side, or, for a side with no lines in the hunk, the line before it.
 */
const startOf = (units: Unit[], before: number, side: "oldNumber" | "newNumber"): number =>
  units.find((u) => u.row[side] !== null)?.row[side] ?? before;

/**
 * `units`, the rows of `shown` or of a whole file, cut into hunks around their
 * changes at context `c`: `c` rows before the first change and after the
 * last, split where more than `2c` context rows separate two changes, dropped
 * when no change remains. Only the hunk that starts where the shown hunk
 * started keeps git's section label: git derives it from lines above the
 * hunk, which purr does not reproduce.
 */
export const recut = (shown: DiffHunk, units: Unit[], c: number): DiffHunk[] => {
  const changes = units.flatMap((u, i) => (isChange(u) ? [i] : []));
  const hunks: DiffHunk[] = [];
  // The line before the next slice on each side: the last numbered row above
  // it, else the shown hunk's own convention. Slices only move forward, so one
  // pass over the rows above them keeps both.
  let oldBefore = Math.max(shown.oldStart - 1, 0);
  let newBefore = Math.max(shown.newStart - 1, 0);
  let above = 0;
  let first = 0;
  for (let k = 1; k <= changes.length; k += 1) {
    if (k < changes.length && changes[k]! - changes[k - 1]! - 1 <= 2 * c) continue;
    const from = Math.max(0, changes[first]! - c);
    const to = Math.min(units.length - 1, changes[k - 1]! + c);
    for (; above < from; above += 1) {
      const row = units[above]!.row;
      if (row.oldNumber !== null) oldBefore = row.oldNumber;
      if (row.newNumber !== null) newBefore = row.newNumber;
    }
    const slice = units.slice(from, to + 1);
    hunks.push({
      header: from === 0 ? shown.header : "",
      oldStart: startOf(slice, oldBefore, "oldNumber"),
      newStart: startOf(slice, newBefore, "newNumber"),
      lines: slice.flatMap((u) => (u.marker ? [u.row, u.marker] : [u.row])),
    });
    first = k;
  }
  return hunks;
};

/** How many `type` rows `hunks` hold. */
export const countRows = (hunks: readonly DiffHunk[], type: "add" | "del"): number =>
  hunks.reduce((sum, h) => sum + h.lines.filter((l) => l.type === type).length, 0);
