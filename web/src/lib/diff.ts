import type { DiffFile, DiffLine } from "@purr/api-types";

import { diffBlock, type Segment, type WhitespaceMarks } from "./blockDiff.ts";

export const CONTEXT_STEPS = [3, 12, 100000];

export const contextLabel = (context: number): string =>
  context >= 100000 ? "full file" : `${context} lines`;

export const nextContext = (context: number): number =>
  CONTEXT_STEPS[(CONTEXT_STEPS.indexOf(context) + 1) % CONTEXT_STEPS.length] ?? context;

export interface LinePair {
  left: DiffLine | null;
  right: DiffLine | null;
}

/** A hunk's split-view rows, and each changed line's intraline marks. */
export interface HunkLayout {
  pairs: LinePair[];
  /** Marked segments per del/add line; a line with none is absent. */
  marks: Map<DiffLine, readonly Segment[]>;
}

/**
 * Which whitespace changes a file's intraline marks show, from how the
 * server says the reader's whitespace toggle treated it (`DiffFile.whitespace`):
 * none where every whitespace change was hidden, all but trailing where only
 * trailing whitespace was (indentation kept), all when whitespace is shown.
 * Marking what the toggle hid would contradict it.
 */
export const whitespaceMarks = (file: Pick<DiffFile, "whitespace">): WhitespaceMarks =>
  file.whitespace === "hidden"
    ? "none"
    : file.whitespace === "indentation"
      ? "except-trailing"
      : "all";

/**
 * Per lines array and whitespace setting, with the length the array had:
 * thread placement builds merged hunks by pushing onto a fresh array, so a
 * length change means the layout is stale.
 */
const layouts: Record<
  WhitespaceMarks,
  WeakMap<readonly DiffLine[], { length: number; layout: HunkLayout }>
> = { all: new WeakMap(), "except-trailing": new WeakMap(), none: new WeakMap() };

/**
 * Lays out one hunk. Context lines pair with themselves; each change block
 * (a run of dels, then the adds right after it) goes through `diffBlock`,
 * which decides both which old line sits beside which new line and what gets
 * marked. Split view, unified view and the section height estimate all read
 * this one answer, and the cache hands every re-render the same pair and
 * marks references (the rows' memo props must stay stable).
 */
export const hunkLayout = (
  lines: readonly DiffLine[],
  whitespace: WhitespaceMarks = "all",
): HunkLayout => {
  const cache = layouts[whitespace];
  const cached = cache.get(lines);
  if (cached && cached.length === lines.length) return cached.layout;
  const pairs: LinePair[] = [];
  const marks = new Map<DiffLine, readonly Segment[]>();
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    if (line.type === "context") {
      pairs.push({ left: line, right: line });
      index += 1;
      continue;
    }
    if (line.type === "meta") {
      index += 1;
      continue;
    }
    const dels: DiffLine[] = [];
    const adds: DiffLine[] = [];
    while (index < lines.length && lines[index]!.type === "del") dels.push(lines[index++]!);
    while (index < lines.length && lines[index]!.type === "add") adds.push(lines[index++]!);
    if (dels.length === 0 || adds.length === 0) {
      for (const del of dels) pairs.push({ left: del, right: null });
      for (const add of adds) pairs.push({ left: null, right: add });
      continue;
    }
    const block = diffBlock(
      dels.map((del) => del.text),
      adds.map((add) => add.text),
      { whitespace },
    );
    for (const [o, n] of block.rows) {
      pairs.push({ left: o === null ? null : dels[o]!, right: n === null ? null : adds[n]! });
    }
    block.oldMarks.forEach((segments, k) => {
      if (segments.length > 0) marks.set(dels[k]!, segments);
    });
    block.newMarks.forEach((segments, k) => {
      if (segments.length > 0) marks.set(adds[k]!, segments);
    });
  }
  const layout = { pairs, marks };
  cache.set(lines, { length: lines.length, layout });
  return layout;
};

/** Split view's rows for one hunk (see `hunkLayout`). */
export const splitPairs = (
  lines: readonly DiffLine[],
  whitespace: WhitespaceMarks = "all",
): LinePair[] => hunkLayout(lines, whitespace).pairs;
