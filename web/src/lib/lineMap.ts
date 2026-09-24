// Line-number mapping between two blobs, from the server's `-U0` hunk list
// (GET .../linemap — see `LineMapPayload`). Pure; exists so a review thread is
// only ever drawn on a line whose content is the commented one. (GitHub's own
// `diffHunk` snippets are parsed by @purr/diff's `parseDiffHunk`.)

import type { LineMapHunk } from "@purr/api-types";

/**
 * Where line `line` of the `from` blob sits in the `to` blob, or null when
 * that line was changed or removed (it lies inside a hunk's `from` range, so
 * nothing in `to` is that line). Lines outside every hunk are unchanged and
 * shift by the net growth of the hunks before them. Hunks are in file order,
 * as `git diff` emits them.
 *
 * A hunk with `fromCount: 0` is a pure insertion AFTER `fromStart`; lines up
 * to and including `fromStart` sit before it, unchanged.
 */
export const mapLine = (hunks: readonly LineMapHunk[], line: number): number | null => {
  let delta = 0;
  for (const hunk of hunks) {
    if (hunk.fromCount === 0) {
      if (line <= hunk.fromStart) return line + delta;
    } else {
      if (line < hunk.fromStart) return line + delta;
      if (line < hunk.fromStart + hunk.fromCount) return null;
    }
    delta += hunk.toCount - hunk.fromCount;
  }
  return line + delta;
};
