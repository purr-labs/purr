/** Where else a view has the edit just marked: `GET same-edits` over the diff the marks read. */

import type {
  LineRange,
  SameEditPlace,
  SameEditsPayload,
  Side,
  WhitespaceMode,
} from "@purr/api-types";
import {
  changedLinesOf,
  fileKeyOf,
  projectMarks,
  scopeDiffFailed,
  scopeDiffLoad,
  type DiffFileInput,
} from "./marks.ts";
import type { Session } from "./review.ts";
import { requireLine } from "./routeReads.ts";
import {
  commonSwaps,
  compareEdit,
  editsOf,
  linesOf,
  placeOf,
  swapList,
  type EditLine,
  type SideLine,
} from "./sameEdit.ts";
import { BadRequest } from "./scope.ts";
import type { ResolvedScope } from "./scopeResolver.ts";
import { MAX_MARK_CHANGES } from "./writeBodies.ts";

/** Lines on one side of a file. */
export interface SideRange extends LineRange {
  side: Side;
}

/** Few enough for one write to mark, which takes two changes for each. */
export const MAX_SAME_EDITS = MAX_MARK_CHANGES / 2;
/** How many files are compared before other requests get their turn. */
const FILES_AT_ONCE = 50;

/** `?lines=`: ranges such as `LEFT:3-5`, with commas between them. */
export const sideRangesOf = (raw: string): SideRange[] =>
  raw.split(",").map((one) => {
    const [, side, from, to] = /^(LEFT|RIGHT):(\d+)-(\d+)$/.exec(one) ?? [];
    if (side === undefined) throw new BadRequest("lines: expected ranges such as RIGHT:3-5");
    const [start, end] = [requireLine(from, "lines"), requireLine(to, "lines")];
    if (end < start) throw new BadRequest("lines: a range ends before it starts");
    return { side: side === "LEFT" ? "LEFT" : "RIGHT", start, end };
  });

type IsLine = (line: SideLine) => boolean;

/** Whether a line is among those of its side. */
const isAmong =
  (left: ReadonlySet<number> | undefined, right: ReadonlySet<number> | undefined): IsLine =>
  ({ side, line }) =>
    (side === "LEFT" ? left : right)?.has(line) === true;

export const sameEditsFor = async (
  session: Session,
  asked: {
    scope: ResolvedScope;
    path: string;
    /** The lines marked; null for the whole file. */
    lines: readonly SideRange[] | null;
    mode: WhitespaceMode;
    signal?: AbortSignal | undefined;
  },
): Promise<SameEditsPayload> => {
  const { scope, path, lines, mode, signal } = asked;
  const revs = { left: scope.left, right: scope.right };
  const none: SameEditsPayload = { revs, swaps: [], same: [], near: [] };
  const filesOf = async (whitespace: WhitespaceMode) => {
    const load = await scopeDiffLoad(session, { base: revs.left, head: revs.right }, whitespace);
    if (scopeDiffFailed(load)) throw new Error(`git diff failed for ${revs.left}..${revs.right}`);
    return load.files;
  };
  // Whitespace as it is, whatever the view hides: a line that is also indented is another edit.
  const files = await filesOf("shown");
  const marked = files.find((file) => (file.path ?? file.oldPath) === path);
  if (marked === undefined) return none;
  const inView =
    mode === "shown"
      ? null
      : new Map((await filesOf(mode)).map((file) => [fileKeyOf(file), file] as const));
  // What is marked is read as it is drawn: hidden whitespace can part two lines that stand for
  // each other in the whole diff, and nobody has seen or marked them as one edit then.
  const source = inView === null ? marked : inView.get(fileKeyOf(marked));
  if (source === undefined) return none;
  /**
   * Says which lines of `file` the view draws. The others, where all that changes is whitespace it
   * hides, count for nothing.
   */
  const drawnIn = (file: DiffFileInput): IsLine => {
    if (inView === null) return () => true;
    const drawn = inView.get(fileKeyOf(file));
    const { add, del } = drawn ? changedLinesOf(drawn) : {};
    return isAmong(del, add);
  };

  const covered = await projectMarks(session, scope, mode);
  const reviewedIn = (at: string): IsLine =>
    isAmong(covered.get(at)?.oldLines, covered.get(at)?.newLines);
  const isAsked: IsLine = ({ side, line }) =>
    lines === null ||
    lines.some((range) => range.side === side && range.start <= line && line <= range.end);

  // Only what is marked says what the edit is: the lines beside it may do something else.
  const seen = editsOf(source).map((edit) => ({ edit, lines: linesOf(edit) }));
  // A mark that was taken back since, or a part of it, offers nothing.
  const isTakenBack = (line: EditLine): boolean => isAsked(line) && !reviewedIn(path)(line);
  if (seen.some((one) => one.lines.some(isTakenBack))) return none;
  // The mark is on a line, or on the one that stands for it.
  const own = seen.map((one) => ({
    ...one,
    lines: one.lines.filter((line) => isAsked(line) || (line.twin !== null && isAsked(line.twin))),
  }));
  const numbersOn = (on: Side): Set<number> =>
    new Set(own.flatMap((one) => one.lines.flatMap(({ side, line }) => (side === on ? line : []))));
  const isMarked = isAmong(numbersOn("LEFT"), numbersOn("RIGHT"));
  const swaps = commonSwaps(
    own.map((one) => {
      const pairs = one.lines.filter(({ twin }) => twin !== null);
      const textsOn = (on: Side): string[] =>
        pairs.filter(({ side }) => side === on).map(({ text }) => text);
      return { ...one.edit, removed: textsOn("LEFT"), added: textsOn("RIGHT") };
    }),
  );
  if (swaps === null) return none;

  const found = { same: [] as SameEditPlace[], near: [] as SameEditPlace[] };
  const names = swapList(swaps).map(({ from }) => from);
  for (const [index, file] of files.entries()) {
    if (index % FILES_AT_ONCE === FILES_AT_ONCE - 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    signal?.throwIfAborted();
    const isDrawn = drawnIn(file);
    for (const edit of editsOf(file)) {
      // Most edits have none of the names: that is told without cutting them into words.
      if (!edit.removed.some((line) => names.some((name) => line.includes(name)))) continue;
      const drawn = linesOf(edit).filter(isDrawn);
      const goal = drawn.find(({ side }) => side === "RIGHT") ?? drawn[0];
      if (goal === undefined) continue;
      const isReviewed = reviewedIn(edit.path);
      if (drawn.every((line) => isReviewed(line) || (edit.path === path && isMarked(line)))) {
        continue;
      }
      const kind = compareEdit(edit, swaps);
      if (kind === null || found[kind].length >= MAX_SAME_EDITS) continue;
      // A mark in this view covers the drawn lines only: the place would stay open.
      if (kind === "same" && drawn.length < edit.removed.length + edit.added.length) continue;
      found[kind].push(placeOf(edit, goal));
    }
  }
  return { revs, swaps: swapList(swaps), ...found };
};
