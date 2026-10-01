/**
 * Intraline marks for ONE old line against ONE new line: `diffBlock`
 * (blockDiff.ts) on a one-line block. The diff pane marks whole change
 * blocks through `hunkLayout` (diff.ts); this is for callers that hold a
 * single pair, such as the move comparison's edited lines.
 */
import { diffBlock, type Segment } from "./blockDiff.ts";

export type { Segment } from "./blockDiff.ts";

export interface IntralineResult {
  /** Changed segments within `oldText`. */
  oldSegments: Segment[];
  /** Changed segments within `newText`. */
  newSegments: Segment[];
}

const NO_MARKS: IntralineResult = { oldSegments: [], newSegments: [] };

/** Changed segments of each side of one del/add pair (see `diffBlock` for the rules). */
export const computeIntraline = (oldText: string, newText: string): IntralineResult => {
  if (oldText === newText) return NO_MARKS;
  const { oldMarks, newMarks } = diffBlock([oldText], [newText]);
  return { oldSegments: oldMarks[0] ?? [], newSegments: newMarks[0] ?? [] };
};
