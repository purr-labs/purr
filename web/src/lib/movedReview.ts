// Code a push moved after its review is asked for once: at its new place, under the marker that
// says where it came from. While that marker shows, the old place's removals are left out.

import type {
  ChangedSinceReviewEntry,
  FileCoveragePayload,
  ItemWrite,
  MarkChange,
  MarksPayload,
  MovedItem,
  MovedSinceReview,
  MovedWrite,
  RemovalItem,
  WhitespaceMode,
} from "@purr/api-types";

import { fileInScope } from "./files.ts";
import { isGated } from "./largeDiff.ts";
import { numbersIn } from "./removals.ts";
import { fileCoverage, isWhollyReviewed } from "./reviewProgress.ts";
import type { SessionWithRanges } from "./scope.ts";

/** What decides whether a move shows: All changes as it is on screen. */
export interface MovesView {
  session: SessionWithRanges;
  /** Of All changes, in the whitespace setting on screen. */
  marks: MarksPayload;
  moves: readonly MovedSinceReview[];
  /** The large diffs loaded so far (`isGated`). */
  loaded: ReadonlySet<string>;
  /** Whether a file is read as source: a rendering has no place for a marker. */
  isSource: (path: string) => boolean;
}

/** The lines of the new place that have to be reviewed in the whitespace setting of `marks`. */
const targetLines = (move: MovedSinceReview, { mode }: MarksPayload): ReadonlySet<number> =>
  numbersIn(mode === "hidden" ? move.changedHidden : move.changed);

/** Whether the lines of `move`'s new place are all reviewed, `also` among them. */
const isCovered = (
  move: MovedSinceReview,
  { session, marks }: Pick<MovesView, "session" | "marks">,
  also?: (line: number) => boolean,
): boolean => {
  const file = fileInScope(session, "head", move.target.path);
  const own = fileCoverage(marks, [move.target.path], isWhollyReviewed(file, session, marks));
  if (own.kind === "all") return true;
  const covered = coveredNew(own.lines);
  return [...targetLines(move, marks)].every((line) => covered.has(line) || also?.(line));
};

/** Whether `marks` count the lines `move` counts: a push gives them others. */
const isOfMarks = ({ allChanges }: MovedSinceReview, { base, head }: MarksPayload): boolean =>
  base === allChanges.base && head === allChanges.head;

const coveredNewOf = new WeakMap<FileCoveragePayload, ReadonlySet<number>>();
const coveredNew = (lines: FileCoveragePayload): ReadonlySet<number> => {
  let covered = coveredNewOf.get(lines);
  if (!covered) coveredNewOf.set(lines, (covered = new Set(lines.newLines)));
  return covered;
};

/**
 * The moves whose marker shows: their new place has a line left to review, and a row to mark. In
 * doubt one does not, so what was removed at the old place shows.
 */
export const shownMoves = (view: MovesView): MovedSinceReview[] => {
  const { session, marks, moves, loaded, isSource } = view;
  return moves.filter((move) => {
    const { target } = move;
    if (!isOfMarks(move, marks)) return false;
    const file = fileInScope(session, "head", target.path);
    return (
      file !== null &&
      file.status !== "removed" &&
      !isGated(file, loaded) &&
      isSource(target.path) &&
      targetLines(move, marks).size > 0 &&
      !isCovered(move, view)
    );
  });
};

/** The first line of `move`'s new place that is to review in the setting `mode`. */
export const newPlaceLine = (
  { changed, changedHidden }: MovedSinceReview,
  mode: WhitespaceMode,
): number | undefined => (mode === "hidden" ? changedHidden : changed)[0]?.[0];

const nameOf = ({ fileId, id }: Pick<ItemWrite, "fileId" | "id">): string => `${fileId}\0${id}`;

/**
 * Whether the move that names `named` still explains all that is left of `item`: a line of it that
 * did not move may have been unreviewed since.
 */
const isExplained = (item: RemovalItem, named: MovedItem): boolean => {
  if (item.version !== named.version) return false;
  if (named.done.length === 0) return true;
  const done = numbersIn(item.done);
  return [...numbersIn(named.done)].every((line) => done.has(line));
};

/** The first of `moves` that has the new place of something of `entry` that is left to review. */
export const moveOfLeft = (
  { fileId, items }: ChangedSinceReviewEntry,
  moves: readonly MovedSinceReview[],
): MovedSinceReview | undefined => {
  const left = new Map(items.flatMap((item) => (item.left > 0 ? [[item.id, item] as const] : [])));
  return moves.find((move) =>
    move.items.some((named) => {
      const item = named.fileId === fileId ? left.get(named.id) : undefined;
      return item !== undefined && isExplained(item, named);
    }),
  );
};

/** `move` with only the items that `drawn`, an answer before or after it, names just as it does. */
export const withItemsOf = (move: MovedSinceReview, drawn: MovedSinceReview): MovedSinceReview => {
  const keyOf = (item: MovedItem): string =>
    JSON.stringify([nameOf(item), item.version, item.done]);
  const known = new Set(drawn.items.map(keyOf));
  return { ...move, items: move.items.filter((item) => known.has(keyOf(item))) };
};

type Entries = readonly ChangedSinceReviewEntry[];

/** The last answer for each list: lists of files are made from it often, and by its identity. */
const lastWithout = new WeakMap<Entries, { moves: readonly MovedSinceReview[]; left: Entries }>();

/** `entries` without the removals that `moves`, the ones whose marker shows, have at their new place. */
export const withoutMoved = (entries: Entries, moves: readonly MovedSinceReview[]): Entries => {
  if (moves.length === 0) return entries;
  const last = lastWithout.get(entries);
  if (last?.moves === moves) return last.left;
  const left = entriesWithout(entries, moves);
  lastWithout.set(entries, { moves, left });
  return left;
};

const entriesWithout = (entries: Entries, moves: readonly MovedSinceReview[]): Entries => {
  const moved = new Map(moves.flatMap(({ items }) => items.map((named) => [nameOf(named), named])));
  if (moved.size === 0) return entries;
  let isChanged = false;
  const left = entries.map((entry) => {
    const items = entry.items.filter((item) => {
      const named = moved.get(nameOf({ fileId: entry.fileId, id: item.id }));
      return !named || !isExplained(item, named);
    });
    if (items.length === entry.items.length) return entry;
    isChanged = true;
    return { ...entry, items };
  });
  return isChanged ? left : entries;
};

/** What a write reviews of All changes: lines, or whole files. */
export interface ReviewedByWrite {
  changes?: readonly MarkChange[];
  /** By path. */
  verdicts?: ReadonlyMap<string, boolean>;
}

/**
 * The moves of `shown` whose new place `write` finishes, each with what was left out of its old
 * place, as it is now.
 */
export const movesFinishedBy = (
  shown: readonly MovedSinceReview[],
  view: Pick<MovesView, "session" | "marks">,
  { changes = [], verdicts }: ReviewedByWrite,
): MovedWrite[] => {
  const entries = view.session.summary.changedSinceReview;
  return shown.flatMap((move) => {
    const { path } = move.target;
    const isFinished =
      verdicts?.get(path) === true ||
      (isOfMarks(move, view.marks) &&
        changes.some((change) => change.on && change.side === "RIGHT" && change.path === path) &&
        isCovered(move, view, (line) =>
          changes.some(
            ({ on, side, path: of, start, end }) =>
              on && side === "RIGHT" && of === path && line >= start && line <= end,
          ),
        ));
    if (!isFinished) return [];
    const items = move.items.flatMap((named): ItemWrite[] => {
      const { fileId, id, version } = named;
      const item = entries
        .find((entry) => entry.fileId === fileId)
        ?.items.find((each) => each.id === id);
      return item && isExplained(item, named) ? [{ fileId, id, version, done: item.done }] : [];
    });
    return items.length === 0 ? [] : [{ id: move.id, items }];
  });
};
