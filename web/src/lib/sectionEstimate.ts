// How tall a folder section's diff renders, before it has ever rendered.
// With its diff cached (the idle prefetch caches in-view files), from the
// diff's own rows; otherwise from the file's shape (GET …/shape: its change
// regions and changed-line lengths), hunked at the current context the way
// git hunks it. Both count wrapped lines at the pane's width. The section's
// measured height replaces either once it renders.
import { SHAPE_LENGTH_BUCKET, type DiffFile, type DiffShapeFile } from "@purr/api-types";

import { whitespaceMarks, splitPairs, effectiveView } from "./diff.ts";
import { ROW_HEIGHT } from "./sectionVirtualizer.ts";
import { splitRowLines, unifiedRowLines, type WrapChars } from "./wrapEstimate.ts";

/**
 * Context past a hunk's last change is only known up to the file's end,
 * which the shape does not carry: counted in full for the narrow settings,
 * not at all for Full context (whose tail it cannot know).
 */
const TRAILING_CONTEXT_MAX = 25;

/** A shape's rendered rows at `context` (hunk headers apart) and its hunk count. */
export const shapeRows = (
  file: DiffShapeFile,
  context: number,
  view: "unified" | "split",
): { rows: number; heads: number } => {
  const trailing = context <= TRAILING_CONTEXT_MAX ? context : 0;
  let rows = 0;
  let heads = 0;
  // The last old line the previous region covered (or followed, for an insertion).
  let previousEnd: number | null = null;
  for (let index = 0; index + 3 < file.regions.length; index += 4) {
    const oldStart = file.regions[index] ?? 0;
    const oldCount = file.regions[index + 1] ?? 0;
    const newCount = file.regions[index + 3] ?? 0;
    // The unchanged old lines before this region, and the last old line it touches.
    const before = oldCount > 0 ? oldStart - 1 : oldStart;
    const end = oldCount > 0 ? oldStart + oldCount - 1 : oldStart;
    const changed = view === "split" ? Math.max(oldCount, newCount) : oldCount + newCount;
    const gap = previousEnd === null ? null : before - previousEnd;
    if (gap !== null && gap <= 2 * context) {
      rows += gap + changed;
    } else {
      if (previousEnd !== null) rows += trailing;
      heads++;
      rows += Math.min(context, before - (previousEnd ?? 0)) + changed;
    }
    previousEnd = end;
  }
  if (previousEnd !== null) rows += trailing;
  return { rows, heads };
};

/**
 * The visual lines a line of length bucket `bucket` takes at `perLine` characters a line, on
 * average over the bucket's lengths (taken as evenly spread). Not the bucket's middle alone: a
 * column a few characters narrower wraps the bucket's longer lines, which the middle may not show.
 */
const bucketLines = (bucket: number, perLine: number): number => {
  let sum = 0;
  for (let offset = 0; offset < SHAPE_LENGTH_BUCKET; offset++) {
    sum += Math.max(1, Math.ceil((bucket * SHAPE_LENGTH_BUCKET + offset) / perLine));
  }
  return sum / SHAPE_LENGTH_BUCKET;
};

/** `rows` rows' visual lines, weighted by the shape's changed-line lengths at `perLine` characters a line. */
export const shapeLines = (file: DiffShapeFile, rows: number, perLine: number | null): number => {
  if (perLine === null) return rows;
  let lines = 0;
  let counted = 0;
  file.lengths.forEach((count, bucket) => {
    if (count === 0) return;
    lines += count * bucketLines(bucket, Math.max(1, perLine));
    counted += count;
  });
  return counted === 0 ? rows : (rows * lines) / counted;
};

/** A section body's estimated height from its shape. */
export const shapeBodyHeight = (
  file: DiffShapeFile,
  context: number,
  view: "unified" | "split",
  chars: WrapChars | null,
): number => {
  const effective = effectiveView(view, file);
  const { rows, heads } = shapeRows(file, context, effective);
  const perLine = chars
    ? effective === "split"
      ? Math.min(chars.left, chars.right)
      : chars.unified
    : null;
  // Whole pixels: a fractional placeholder puts every row below it off the
  // pixel grid the pane scrolls in, where no correction can hold a row exactly.
  return Math.round((heads + shapeLines(file, rows, perLine)) * ROW_HEIGHT);
};

const diffHeights = new WeakMap<DiffFile, Map<string, number>>();

/**
 * A section body's estimated height from its cached diff's own rows (kept per diff object), and
 * the `roomRows` pinned opening lines above its hunks.
 */
export const diffBodyHeight = (
  file: DiffFile,
  view: "unified" | "split",
  chars: WrapChars | null,
  roomRows = 0,
): number => {
  const effective = effectiveView(view, file);
  const key = `${effective}|${roomRows}|${chars ? `${chars.unified},${chars.left},${chars.right}` : "-"}`;
  let perFile = diffHeights.get(file);
  const cached = perFile?.get(key);
  if (cached !== undefined) return cached;
  let lines = roomRows;
  for (const hunk of file.hunks) {
    lines += 1;
    if (effective === "split") {
      for (const pair of splitPairs(hunk.lines, whitespaceMarks(file))) {
        lines += splitRowLines(pair, chars);
      }
    } else {
      for (const line of hunk.lines) lines += unifiedRowLines(line, chars);
    }
  }
  const height = lines * ROW_HEIGHT;
  if (!perFile) {
    perFile = new Map();
    diffHeights.set(file, perFile);
  }
  perFile.set(key, height);
  return height;
};
