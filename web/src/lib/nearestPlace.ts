// Where the reader goes when a file's diff is drawn anew: the same rows, where a push numbered them
// differently; and where it loses every row they had on screen (less context, read in a long
// unchanged stretch), the nearest row it still draws.

import type { DiffHunk } from "@purr/api-types";

import type { CapturedContext, VisibleAnchor } from "./panels.ts";
import {
  allSpots,
  codeKeyOf,
  isRemovalKey,
  parseRemovalKey,
  removedLineKey,
  type FileRemovals,
} from "./removals.ts";

/** The key in `hunks` of the line nearest `key`'s: on its own side while that side has any. */
const nearestKey = (key: string, hunks: readonly DiffHunk[]): string | null => {
  const [side, number] = codeKeyOf(key).split(":");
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

/** Added lines that stand together, after the base line `after`. */
interface AddedRun {
  after: number;
  lines: { line: number; text: string }[];
}

const addedRuns = (hunks: readonly DiffHunk[]): AddedRun[] => {
  const runs: AddedRun[] = [];
  for (const { oldStart, lines } of hunks) {
    let run: AddedRun = { after: oldStart - 1, lines: [] };
    for (const { oldNumber, newNumber, text } of lines) {
      if (oldNumber !== null) {
        run = { after: oldNumber, lines: [] };
      } else if (newNumber !== null) {
        if (run.lines.length === 0) runs.push(run);
        run.lines.push({ line: newNumber, text });
      }
    }
  }
  return runs;
};

/** Pairs the lines of two runs: those alike from either end, then each whose text is its own. */
const pairAdded = (
  { lines: from }: AddedRun,
  { lines: to }: AddedRun,
  pair: (from: number, to: number) => void,
): void => {
  let start = 0;
  while (start < from.length && start < to.length && from[start]!.text === to[start]!.text) {
    pair(from[start]!.line, to[start]!.line);
    start++;
  }
  let end = 1;
  while (
    from.length - end >= start &&
    to.length - end >= start &&
    from.at(-end)!.text === to.at(-end)!.text
  ) {
    pair(from.at(-end)!.line, to.at(-end)!.line);
    end++;
  }
  const byText = Map.groupBy(to.slice(start, to.length - end + 1), ({ text }) => text);
  for (const [text, own] of Map.groupBy(
    from.slice(start, from.length - end + 1),
    (line) => line.text,
  )) {
    const theirs = byText.get(text);
    if (own.length === 1 && theirs?.length === 1) pair(own[0]!.line, theirs[0]!.line);
  }
};

/** The line of `after` that each head line of `before` is, by the base line it is or stands after. */
const headLines = (
  before: readonly DiffHunk[],
  after: readonly DiffHunk[],
): ReadonlyMap<number, number> => {
  const lines = new Map<number, number>();
  const byBase = new Map<number, number>();
  for (const { lines: rows } of after) {
    for (const { oldNumber, newNumber } of rows) {
      if (oldNumber !== null && newNumber !== null) byBase.set(oldNumber, newNumber);
    }
  }
  for (const { lines: rows } of before) {
    for (const { oldNumber, newNumber } of rows) {
      const now = oldNumber === null ? undefined : byBase.get(oldNumber);
      if (newNumber !== null && now !== undefined) lines.set(newNumber, now);
    }
  }
  const runs = new Map(addedRuns(after).map((run) => [run.after, run]));
  for (const run of addedRuns(before)) {
    const now = runs.get(run.after);
    if (now) pairAdded(run, now, (from, to) => lines.set(from, to));
  }
  return lines;
};

/** What a file draws: its diff's rows, and the removals among them. */
export interface DrawnRows {
  hunks: readonly DiffHunk[];
  removals: FileRemovals;
}

/**
 * `place` with `path`'s rows named as they are in `after`, `before` being the diff the reader saw
 * against the same base: a push that adds or takes lines above a row changes its number, and gives
 * the old one to another; a line of an open removal is named by where the removal stands. A row that
 * is gone is left out. `place` itself when its rows' names are what they were, or none of them can
 * be followed.
 */
export const followRows = (
  place: CapturedContext,
  path: string,
  before: readonly DiffHunk[],
  after: DrawnRows,
): CapturedContext => {
  const lines = headLines(before, after.hunks);
  const isRenumbered = [...lines].some(([from, to]) => from !== to);
  const removedLine = (key: string): string | null => {
    const parsed = parseRemovalKey(key);
    if (parsed?.kind !== "line") return null;
    for (const { removals } of allSpots(after.removals)) {
      for (const { item, place: at } of removals) {
        if (item.id === parsed.id) return removedLineKey(item.id, at.key, parsed.line);
      }
    }
    return null;
  };
  const drawnBase = new Set(after.hunks.flatMap((hunk) => hunk.lines.map((row) => row.oldNumber)));
  /** The row's key now; null for one that is gone. */
  const keyNow = (key: string): string | null => {
    if (isRemovalKey(key)) return removedLine(key) ?? (isRenumbered ? null : key);
    if (!isRenumbered) return key;
    const [side, number] = key.split(":");
    if (side === "LEFT") return drawnBase.has(Number(number)) ? key : null;
    const line = lines.get(Number(number));
    return line === undefined ? null : `RIGHT:${line}`;
  };
  const isHere = ({ sectionPath }: VisibleAnchor): boolean => (sectionPath ?? path) === path;
  const follow = (row: VisibleAnchor): VisibleAnchor[] => {
    if (!isHere(row)) return [row];
    const key = keyNow(row.key);
    return key === null ? [] : [{ ...row, key }];
  };
  const { focusLine, focusedInView, focusedOffsetTop, focusedSectionPath } = place;
  const focused: VisibleAnchor[] =
    focusLine !== null && focusedInView && focusedOffsetTop !== null
      ? [{ key: focusLine, sectionPath: focusedSectionPath, offsetTop: focusedOffsetTop }]
      : [];
  const seen = [...focused, ...place.anchors];
  if (seen.every((row) => !isHere(row) || keyNow(row.key) === row.key)) return place;
  const anchors = seen.flatMap(follow);
  if (!anchors.some(isHere)) return place;
  // The line in focus is known by its key of before, so it is held as a row.
  return { ...place, focusedInView: focusedInView && focused.length === 0, anchors };
};
