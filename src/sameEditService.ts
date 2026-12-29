/** Where else a view has the edit just marked: `GET same-edits` over the diff the marks read. */

import type { LineRange, SameEditsPayload, Side, WhitespaceMode } from "@purr/api-types";
import { projectMarks, scopeDiffFailed, scopeDiffLoad } from "./marks.ts";
import type { Session } from "./review.ts";
import { requireLine } from "./routeReads.ts";
import {
  commonSwaps,
  compareEdit,
  editsOf,
  partOf,
  placeOf,
  swapList,
  type Edit,
} from "./sameEdit.ts";
import { BadRequest } from "./scope.ts";
import type { ResolvedScope } from "./scopeResolver.ts";

/** Lines on one side of a file. */
export interface SideRange extends LineRange {
  side: Side;
}

/** Few enough for one write to mark (`MAX_MARK_CHANGES`), which takes two changes for each. */
export const MAX_SAME_EDITS = 10_000;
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

const isEmpty = (range: LineRange | null, covered: ReadonlySet<number> | undefined): boolean => {
  if (range === null) return true;
  for (let line = range.start; line <= range.end; line++) if (!covered?.has(line)) return false;
  return true;
};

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
  // Whitespace as it is, whatever the view hides: a line that is also indented is another edit.
  const load = await scopeDiffLoad(session, { base: revs.left, head: revs.right }, "shown");
  if (scopeDiffFailed(load)) throw new Error(`git diff failed for ${revs.left}..${revs.right}`);
  const marked = load.files.find((file) => (file.path ?? file.oldPath) === path);
  if (marked === undefined) return none;
  const markedPart = (edit: Edit): Edit | null =>
    partOf(
      edit,
      (at, line) =>
        lines === null ||
        lines.some(
          ({ side, start, end }) =>
            side === (at === "before" ? "LEFT" : "RIGHT") && start <= line && line <= end,
        ),
    );
  // Only what is marked says what the edit is: the lines beside it may do something else.
  const swaps = commonSwaps(editsOf(marked).flatMap((edit) => markedPart(edit) ?? []));
  if (swaps === null) return none;

  const covered = await projectMarks(session, scope, mode);
  const isReviewed = ({ path: at, before, after }: Edit): boolean => {
    const file = covered.get(at);
    return isEmpty(before, file?.oldLines) && isEmpty(after, file?.newLines);
  };
  const found = { same: [] as Edit[], near: [] as Edit[] };
  const names = swapList(swaps).map(({ from }) => from);
  const isMarked = (edit: Edit): boolean =>
    edit.path === path && markedPart(edit)?.removed.length === edit.removed.length;
  for (const [index, file] of load.files.entries()) {
    if (index % FILES_AT_ONCE === FILES_AT_ONCE - 1) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    signal?.throwIfAborted();
    for (const edit of editsOf(file)) {
      // Most edits have none of the names: that is told without cutting them into words.
      if (!edit.removed.some((line) => names.some((name) => line.includes(name)))) continue;
      if (isMarked(edit) || isReviewed(edit)) continue;
      const kind = compareEdit(edit, swaps);
      if (kind !== null && found[kind].length < MAX_SAME_EDITS) found[kind].push(edit);
    }
  }
  return {
    revs,
    swaps: swapList(swaps),
    same: found.same.map(placeOf),
    near: found.near.map(placeOf),
  };
};
