// Where the reader goes when a file's diff is drawn anew: the same rows, where a push numbered them
// differently; and where it loses every row they had on screen (less context, read in a long
// unchanged stretch), the nearest row it still draws.

import type { DiffHunk, DiffLine } from "@purr/api-types";

import type { CapturedContext, VisibleAnchor } from "./panels.ts";
import {
  allSpots,
  codeKeyOf,
  isMark,
  isRemovalKey,
  lineOfMark,
  parseRemovalKey,
  removedLineKey,
  spotOfKey,
  type FileRemovals,
  type ShownRemoval,
  type ShownSpot,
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

/** What a row the reader saw is now. */
export interface RowNow {
  key: string;
  /** It holds what it did. Not a removal that lines, or another removal, joined. */
  isSame: boolean;
}

/** What the row a key named is now; null for one that is gone. */
export type RowsNow = (key: string) => RowNow | null;

/** For another base, whose lines say nothing of the ones before. */
export const noRowsNow: RowsNow = () => null;

const versionsOf = (spot: ShownSpot | undefined): ReadonlyMap<string, string> =>
  new Map(spot?.removals.map(({ item }) => [item.id, item.version]));

/**
 * What a file's rows are in `after`, `before` being what the reader saw against the same base. A
 * push (`isPush`) that adds or takes lines above a row changes its number, and gives the old one to
 * another; one that rewrites a line leaves its number to the new one. A removal's rows are named by
 * where it stands. With no push every line is what it was, drawn or not.
 */
export const rowsNow = (before: DrawnRows, after: DrawnRows, isPush: boolean): RowsNow => {
  const spots = allSpots(after.removals);
  const lines: ReadonlyMap<number, number> = isPush
    ? headLines(before.hunks, after.hunks)
    : new Map();
  const removalNow = (key: string): RowNow | null => {
    const line = parseRemovalKey(key);
    const had = spotOfKey(before.removals, key);
    const known = versionsOf(had);
    /** An item with several places is a thing of its own at each: the others are not it. */
    const isPlace = ({ item: { id, placements }, place }: ShownRemoval): boolean => {
      const was = had?.removals.find(({ item }) => item.id === id);
      if (placements.length === 1 && (was?.item.placements.length ?? 1) === 1) return true;
      const at = was?.place.key ?? line?.at;
      const [side, number] = (at ?? "").split(":");
      const now = isPush && side === "RIGHT" ? `RIGHT:${lines.get(Number(number))}` : at;
      return place.key === now;
    };
    const isIt = (removal: ShownRemoval): boolean =>
      (line?.kind === "line" ? removal.item.id === line.id : known.has(removal.item.id)) &&
      isPlace(removal);
    for (const spot of spots) {
      const found = spot.removals.find(isIt);
      if (!found) continue;
      const onLine = line?.kind === "line" ? null : lineOfMark(spot);
      // Reviewed with that line now, not by itself.
      if (onLine !== null) return { key: onLine, isSame: false };
      return {
        key: line?.kind === "line" ? removedLineKey(line.id, found.place.key, line.line) : spot.key,
        // The keyboard reviews all of a spot, from any row of it, or a mark's changed line.
        isSame:
          had !== undefined &&
          isMark(had.form) === isMark(spot.form) &&
          [...versionsOf(spot)].every(([id, version]) => known.get(id) === version),
      };
    }
    // Reviewed or hidden it leaves its place empty; another's there is not it.
    return isPush || spots.some((spot) => spot.key === key) ? null : { key, isSame: true };
  };
  if (!isPush) return (key) => (isRemovalKey(key) ? removalNow(key) : { key, isSame: true });

  const baseRows = (hunks: readonly DiffHunk[]): ReadonlyMap<number, DiffLine["type"]> =>
    new Map(
      hunks.flatMap((hunk) =>
        hunk.lines.flatMap(({ oldNumber, type }) =>
          oldNumber === null ? [] : [[oldNumber, type]],
        ),
      ),
    );
  const [had, has] = [baseRows(before.hunks), baseRows(after.hunks)];
  return (key) => {
    if (isRemovalKey(key)) return removalNow(key);
    const [side, number] = key.split(":");
    const line = Number(number);
    if (side === "LEFT") {
      // A deleted line that is back is no change of the old side any more.
      const isBack = had.get(line) === "del" && has.get(line) !== "del";
      return has.has(line) && !isBack ? { key, isSame: true } : null;
    }
    const now = lines.get(line);
    return now === undefined ? null : { key: `RIGHT:${now}`, isSame: true };
  };
};

/** The key of the row `key` named, for one to act on: null too for one that holds something else. */
export const sameRow = (rowNow: RowsNow, key: string): string | null => {
  const now = rowNow(key);
  return now?.isSame ? now.key : null;
};

/**
 * `place` with `path`'s rows, and the line in focus, by the keys they go by now. A row that is gone
 * is left out; the rows are left as they were where none can be followed. `place` itself when
 * nothing's key changed.
 */
export const followRows = (
  place: CapturedContext,
  path: string,
  rowNow: RowsNow,
): CapturedContext => {
  const isHere = (sectionPath: string | null): boolean => (sectionPath ?? path) === path;
  const { focusLine, focusedInView, focusedSectionPath } = place;
  const focusNow =
    focusLine !== null && isHere(focusedSectionPath) ? sameRow(rowNow, focusLine) : focusLine;
  const rows = place.anchors.map((row) => ({
    row,
    key: isHere(row.sectionPath) ? (rowNow(row.key)?.key ?? null) : row.key,
  }));
  const isKept = rows.every(({ row, key }) => row.key === key);
  const kept = rows.flatMap(({ row, key }) => (key === null ? [] : [{ ...row, key }]));
  const anchors =
    isKept || !kept.some(({ sectionPath }) => isHere(sectionPath)) ? place.anchors : kept;
  if (focusNow === focusLine && anchors === place.anchors) return place;
  return {
    ...place,
    focusLine: focusNow,
    focusedInView: focusedInView && focusNow !== null,
    anchors,
  };
};
