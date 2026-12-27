// Where the reader goes when a file's diff loses every row they had on screen (less context, read
// in a long unchanged stretch): the nearest row it still draws.

import type { DiffHunk } from "@purr/api-types";

import type { CapturedContext, VisibleAnchor } from "./panels.ts";
import { parseRemovalKey } from "./removals.ts";

/** The key in `hunks` of the line nearest `key`'s: on its own side while that side has any. */
const nearestKey = (key: string, hunks: readonly DiffHunk[]): string | null => {
  // A removal's row is nearest to the row it goes above.
  const [side, number] = (parseRemovalKey(key)?.at ?? key).split(":");
  const nearest = { LEFT: { line: 0, away: Infinity }, RIGHT: { line: 0, away: Infinity } };
  for (const { lines } of hunks) {
    for (const { oldNumber, newNumber } of lines) {
      for (const [best, line] of [
        [nearest.LEFT, oldNumber],
        [nearest.RIGHT, newNumber],
      ] as const) {
        if (line === null) continue;
        const away = Math.abs(line - Number(number));
        if (away < best.away) Object.assign(best, { line, away });
      }
    }
  }
  const order = side === "LEFT" ? (["LEFT", "RIGHT"] as const) : (["RIGHT", "LEFT"] as const);
  const found = order.find((candidate) => nearest[candidate].away < Infinity);
  return found ? `${found}:${nearest[found].line}` : null;
};

/**
 * The row to hold for `place` now that `path`'s diff draws `hunks`: the nearest to the reader's, at
 * its offset. Null while anything they saw is still there to hold: a row, a thread card, a file's
 * header (this one's or the next's).
 */
export const nearestLeft = (
  place: CapturedContext,
  path: string,
  hunks: readonly DiffHunk[],
): VisibleAnchor | null => {
  const { focusLine, focusedInView, focusedOffsetTop, focusedSectionPath, anchors } = place;
  const reader: VisibleAnchor | undefined =
    focusLine !== null && focusedInView && focusedOffsetTop !== null
      ? { key: focusLine, sectionPath: focusedSectionPath, offsetTop: focusedOffsetTop }
      : anchors[0];
  if (!reader || place.thread || place.nextSection) return null;
  if (place.sectionOffsetTop != null && place.sectionOffsetTop >= 0) return null;
  const seen = [reader, ...anchors];
  if (seen.some(({ sectionPath }) => (sectionPath ?? path) !== path)) return null;
  const drawn = new Set(
    hunks.flatMap(({ lines }) =>
      lines.flatMap(({ oldNumber, newNumber }) => [`LEFT:${oldNumber}`, `RIGHT:${newNumber}`]),
    ),
  );
  if (seen.some(({ key }) => drawn.has(key))) return null;
  const key = nearestKey(reader.key, hunks);
  return key === null ? null : { ...reader, key };
};
