// A file as one stop of a walkthrough shows it: the stop's own changed lines, those of other stops
// close to them, and one row for each run of the others, which opens them. Which line is whose is
// found by its number, so the cut follows any context, whitespace or expansion.
import type {
  ChangedSymbol,
  DiffHunk,
  DiffLine,
  DiffShapeFile,
  FileView,
  MarkChange,
  MarksPayload,
  Side,
  Walkthrough,
  WalkFile,
  WalkStop,
  WhitespaceMode,
} from "@purr/api-types";

import { stretches } from "./reviewProgress.ts";
import { filesProgress, ownerOf, stopsOf, type OwnerOf, type WalkCoverage } from "./walkPath.ts";
import { isSameRevs } from "./walkState.ts";

/** Another stop's changed line this many rows from an own one, or closer, is in sight with it. */
const NEAR_ROWS = 3;

interface LineRange {
  readonly start: number;
  readonly end: number;
}

export interface StopCut {
  /** The id of the stop shown. */
  readonly stop: string;
  readonly ownerOf: OwnerOf;
  /** The keys of the folded rows the reader opened (`DiffHunk.elsewhere`). */
  readonly opened: readonly string[];
  /** The lines of context around each change: what is left of a folded change's own goes with it. */
  readonly context: number;
  /** New lines shown whoever's they are: symbols the reader expanded. */
  readonly expanded?: readonly LineRange[];
}

/** A stop as a page shows it, with the walkthrough that says whose the other lines are. */
export interface StopView {
  readonly walk: Walkthrough;
  readonly stop: WalkStop;
}

/** A stop with the whitespace setting its lines are of: other lines are changes in the other one. */
export interface ShownStop extends StopView {
  readonly ws: WhitespaceMode;
}

/** The side and number a changed line has; null for a row that is no change. */
const changeOf = (line: DiffLine): { side: Side; number: number } | null => {
  if (line.type === "add" && line.newNumber !== null) {
    return { side: "RIGHT", number: line.newNumber };
  }
  if (line.type === "del" && line.oldNumber !== null) {
    return { side: "LEFT", number: line.oldNumber };
  }
  return null;
};

const SIDES = ["LEFT", "RIGHT"] as const;

/** Names a folded run by the changed lines it holds, which are the same at every context. */
const keyOf = (rows: readonly DiffLine[]): string =>
  SIDES.flatMap((side) => {
    const numbers = rows.flatMap((row) => {
      const change = changeOf(row);
      return change?.side === side ? [change.number] : [];
    });
    return numbers.length === 0 ? [] : [`${side}:${String(numbers[0])}-${String(numbers.at(-1))}`];
  }).join("|");

const KEY_PART = /(LEFT|RIGHT):(\d+)-(\d+)/g;

/** Whether a row stands in one of the runs `keys` name. */
const inRuns = (keys: readonly string[]): ((row: DiffLine) => boolean) => {
  const ranges = keys.flatMap((key) =>
    [...key.matchAll(KEY_PART)].map((part) => ({
      side: part[1],
      start: Number(part[2]),
      end: Number(part[3]),
    })),
  );
  if (ranges.length === 0) return () => false;
  return ({ oldNumber, newNumber }) =>
    ranges.some(({ side, start, end }) => {
      const number = side === "LEFT" ? oldNumber : newNumber;
      return number !== null && number >= start && number <= end;
    });
};

const TAGGED = new WeakMap<DiffLine, DiffLine>();

/** `line` as another stop's, the same object every time: rows are memoized by it. */
const tagged = (line: DiffLine, stop: string): DiffLine => {
  const known = TAGGED.get(line);
  if (known?.elsewhere === stop) return known;
  const copy = { ...line, elsewhere: stop };
  TAGGED.set(line, copy);
  return copy;
};

/** For each row, how many rows away the nearest one is that `is` holds for. */
const distances = (length: number, is: (index: number) => boolean): number[] => {
  const out = Array.from({ length }, () => Infinity);
  for (const [first, step] of [
    [0, 1],
    [length - 1, -1],
  ] as const) {
    let away = Infinity;
    for (let index = first; index >= 0 && index < length; index += step) {
      away = is(index) ? 0 : away + 1;
      out[index] = Math.min(out[index]!, away);
    }
  }
  return out;
};

/**
 * Of changes other than the stop's, which are close to one of its own: up to `NEAR_ROWS` away, and
 * the rest of a run of changes that is, unless more than that is left of it. A replaced line would
 * be torn in two, to fold a row into one no smaller.
 */
const nearOwn = (isOther: readonly boolean[], toOwn: readonly number[]): boolean[] => {
  const near = isOther.map((is, index) => is && toOwn[index]! <= NEAR_ROWS);
  for (let from = 0; from < isOther.length;) {
    let to = from;
    while (isOther[to]) to++;
    const far = near.slice(from, to).filter((is) => !is).length;
    if (far > 0 && far < to - from && far <= NEAR_ROWS) near.fill(true, from, to);
    from = to + 1;
  }
  return near;
};

/** A hunk's rows with the others' tagged, and which of them stay. */
const judge = (
  hunk: DiffHunk,
  { stop, ownerOf: owns, context, expanded = [] }: StopCut,
  isOpened: (row: DiffLine) => boolean,
): { rows: DiffLine[]; kept: boolean[]; isWhole: boolean } => {
  const changed = hunk.lines.map((line) => changeOf(line) !== null);
  const rows = hunk.lines.map((line) => {
    const change = changeOf(line);
    if (change === null) return line;
    const owner = owns(change.side, change.number);
    return owner?.id === stop ? line : tagged(line, owner?.id ?? "");
  });
  const isOwn = (index: number): boolean => changed[index]! && rows[index]!.elsewhere === undefined;
  if (!changed.includes(true) || rows.every((_, index) => !changed[index]! || isOwn(index))) {
    return { rows: hunk.lines, kept: rows.map(() => true), isWhole: true };
  }

  let newBefore = -Infinity;
  const isAsked = rows.map((row) => {
    const at = row.newNumber ?? newBefore;
    // A removed line has no new number: it is inside when the line before it is, but for the last.
    const inSymbol = expanded.some(
      ({ start, end }) => at >= start && (row.newNumber === null ? at < end : at <= end),
    );
    newBefore = at;
    return inSymbol || isOpened(row);
  });
  const near = nearOwn(
    rows.map(({ elsewhere }) => elsewhere !== undefined),
    distances(rows.length, isOwn),
  );
  const stays = (index: number): boolean => isOwn(index) || near[index]! || isAsked[index]!;
  const toKept = distances(rows.length, (index) => changed[index]! && stays(index));
  const toFolded = distances(rows.length, (index) => changed[index]! && !stays(index));
  const kept: boolean[] = [];
  rows.forEach((row, index) => {
    if (changed[index]!) kept.push(stays(index));
    // "No newline at end of file" is about the line before it.
    else if (row.type === "meta") kept.push(kept.at(-1) ?? true);
    else {
      const isOnlyOfFolded = toFolded[index]! <= context && toKept[index]! > context;
      kept.push(!isOnlyOfFolded || isAsked[index]!);
    }
  });
  // Context that a row the reader asked for keeps apart from its folded change stays with that row:
  // a fold of it alone would have nothing to say or to open.
  for (let from = 0; from < kept.length;) {
    let to = from + 1;
    while (to < kept.length && kept[to] === kept[from]) to++;
    if (!changed.slice(from, to).includes(true)) kept.fill(true, from, to);
    from = to;
  }
  return { rows, kept, isWhole: false };
};

/** The first line of `rows` on each side; one with none there is after line `before`, as in git. */
const startsOf = (
  rows: readonly DiffLine[],
  before: { old: number; new: number },
): Pick<DiffHunk, "oldStart" | "newStart"> => ({
  oldStart: rows.find(({ oldNumber }) => oldNumber !== null)?.oldNumber ?? before.old,
  newStart: rows.find(({ newNumber }) => newNumber !== null)?.newNumber ?? before.new,
});

/**
 * `hunks` of a whole file as `cut.stop` shows them. Own rows are the very objects given. A changed
 * row of another stop is tagged with it; those far from every own one leave, with the context that
 * was only theirs, and a hunk without rows stands for each run (`DiffHunk.elsewhere`). A hunk
 * without a change, which is there for a thread, stays: it is of no stop. The array given comes
 * back when there is nothing of another stop in it.
 */
export const partOf = (hunks: readonly DiffHunk[], cut: StopCut): readonly DiffHunk[] => {
  const isOpened = inRuns(cut.opened);
  const out: DiffHunk[] = [];
  let folded: DiffLine[] = [];
  let foldedStarts = { oldStart: 0, newStart: 0 };
  let isWhole = true;

  const closeFold = (): void => {
    if (folded.length === 0) return;
    const others = folded.flatMap(({ elsewhere }) => (elsewhere === undefined ? [] : [elsewhere]));
    out.push({
      header: "",
      ...foldedStarts,
      lines: [],
      elsewhere: {
        lines: others.length,
        stops: [...new Set(others)].filter((id) => id !== ""),
        key: keyOf(folded),
        rows: folded,
      },
    });
    folded = [];
  };

  for (const hunk of hunks) {
    const judged = judge(hunk, cut, isOpened);
    if (judged.isWhole) {
      closeFold();
      out.push(hunk);
      continue;
    }
    isWhole = false;
    const { rows, kept } = judged;
    const before = { old: hunk.oldStart, new: hunk.newStart };
    for (let from = 0; from < rows.length;) {
      let to = from + 1;
      while (to < rows.length && kept[to] === kept[from]) to++;
      const run = rows.slice(from, to);
      const starts = from === 0 ? hunk : startsOf(run, before);
      const { oldStart, newStart } = starts;
      if (kept[from]!) {
        closeFold();
        // Git's words after the `@@` are about where the hunk starts.
        out.push({
          ...hunk,
          header: from === 0 ? hunk.header : "",
          oldStart,
          newStart,
          lines: run,
        });
      } else {
        if (folded.length === 0) foldedStarts = { oldStart, newStart };
        folded.push(...run);
      }
      for (const { oldNumber, newNumber } of run) {
        before.old = oldNumber ?? before.old;
        before.new = newNumber ?? before.new;
      }
      from = to;
    }
  }
  closeFold();
  return isWhole ? hunks : out;
};

/** The folded run `side` `line` is in, by its key: null for a line that has a row, or none at all. */
export const foldAt = (hunks: readonly DiffHunk[], side: Side, line: number): string | null =>
  hunks.find(({ elsewhere }) =>
    elsewhere?.rows.some(
      (row) =>
        (side === "LEFT" ? row.oldNumber : row.newNumber) === line &&
        (row.type === "context" || changeOf(row)?.side === side),
    ),
  )?.elsewhere?.key ?? null;

/** Whether both are one stop, with the same lines: of one answer, for one whitespace setting. */
export const isSameStop = (a: ShownStop, b: ShownStop): boolean =>
  a.walk === b.walk && a.stop.id === b.stop.id && a.ws === b.ws;

/** Whether the lines of `at` are numbered as in a diff between `revs`. */
export const isOfRevs = (
  { walk }: Pick<StopView, "walk">,
  revs: { left: string; right: string },
): boolean => isSameRevs(walk.revs, revs);

/** What `at` shows of the file `path`; null for a file the stop is not about. */
export const stopFile = ({ stop }: StopView, path: string): WalkFile | null =>
  stop.files.find((file) => file.path === path) ?? null;

/** Whether other stops have lines of `path` too, so that `at` shows only a part of it. */
export const isShared = ({ walk, stop }: StopView, path: string): boolean =>
  stopsOf(walk).some(
    (other) => other.id !== stop.id && other.files.some((file) => file.path === path),
  );

/** What is reviewed of `file` alone. */
export const coverageOf = (
  file: Pick<FileView, "reviewed" | "coverage">,
  marks: MarksPayload | undefined,
): WalkCoverage => ({
  marks,
  isReviewed: () => file.reviewed,
  isStillOpen: () => (file.coverage?.outstanding ?? 0) > 0,
});

/** Whether `file` is reviewed as far as `at` goes: its lines of the stop, whatever is left in others. */
export const isDoneIn = (
  at: StopView,
  file: Pick<FileView, "path" | "reviewed" | "coverage">,
  marks: MarksPayload | undefined,
): boolean => {
  const part = stopFile(at, file.path);
  return part === null ? file.reviewed : filesProgress([part], coverageOf(file, marks)).isDone;
};

/** Names the folds of `path` in a stop, for what the reader opened of them. */
export const foldsKey = ({ walk, stop }: StopView, path: string): string =>
  [walk.conversation, walk.revs.left, walk.revs.right, stop.id, path].join("\0");

const PARTS = new WeakMap<
  readonly DiffHunk[],
  WeakMap<Walkthrough, Map<string, readonly DiffHunk[]>>
>();

/**
 * `partOf` for the file `path` in `at`: the same array for the same question, as the rows, find and
 * the review keys all ask it and compare what they get.
 */
export const partIn = (
  at: StopView,
  path: string,
  hunks: readonly DiffHunk[],
  {
    opened,
    context,
    expanded = [],
  }: Pick<StopCut, "opened" | "context"> & { expanded?: readonly LineRange[] },
): readonly DiffHunk[] => {
  if (!isShared(at, path)) return hunks;
  let ofWalk = PARTS.get(hunks);
  if (ofWalk === undefined) PARTS.set(hunks, (ofWalk = new WeakMap()));
  let known = ofWalk.get(at.walk);
  if (known === undefined) ofWalk.set(at.walk, (known = new Map()));
  const symbols = expanded.map(({ start, end }) => `${String(start)}-${String(end)}`);
  const question = [at.stop.id, path, context, opened.join(","), symbols.join(",")].join("\0");
  let part = known.get(question);
  if (part === undefined) {
    part = partOf(hunks, {
      stop: at.stop.id,
      ownerOf: ownerOf(at.walk, path),
      opened,
      context,
      expanded,
    });
    known.set(question, part);
  }
  return part;
};

/** `shape` with only the changes the stop has lines in, for how tall its part of the file is. */
export const shapeIn = (at: StopView, path: string, shape: DiffShapeFile): DiffShapeFile => {
  const lines = stopFile(at, path)?.lines;
  if (lines === undefined || !isShared(at, path)) return shape;
  const has = (ranges: readonly LineRange[], start: number, count: number): boolean =>
    ranges.some((range) => range.start < start + count && range.end >= start);
  const regions: number[] = [];
  for (let index = 0; index + 3 < shape.regions.length; index += 4) {
    const region = shape.regions.slice(index, index + 4);
    const [oldStart = 0, oldCount = 0, newStart = 0, newCount = 0] = region;
    if (has(lines.before, oldStart, oldCount) || has(lines.after, newStart, newCount)) {
      regions.push(...region);
    }
  }
  return { ...shape, regions };
};

/** The parts of `ranges` that are in one of `own`. */
const within = (
  ranges: readonly (readonly [number, number])[],
  own: readonly LineRange[],
): [number, number][] =>
  ranges.flatMap(([start, end]) =>
    own.flatMap((range): [number, number][] => {
      const [from, to] = [Math.max(start, range.start), Math.min(end, range.end)];
      return from > to ? [] : [[from, to]];
    }),
  );

const sizeOf = (ranges: readonly (readonly [number, number])[]): number =>
  ranges.reduce((sum, [start, end]) => sum + end - start + 1, 0);

/** Of the symbols that changed in `path`, those with a line of the stop, each with its own only. */
export const symbolsIn = (
  at: StopView,
  path: string,
  changed: readonly ChangedSymbol[],
): readonly ChangedSymbol[] => {
  const lines = stopFile(at, path)?.lines;
  if (lines === undefined || !isShared(at, path)) return changed;
  return changed.flatMap((symbol) => {
    const changedOld = within(symbol.changedOld, lines.before);
    const changedNew = within(symbol.changedNew, lines.after);
    const [additions, deletions] = [sizeOf(changedNew), sizeOf(changedOld)];
    return additions + deletions === 0
      ? []
      : [{ ...symbol, additions, deletions, changedOld, changedNew }];
  });
};

/**
 * The marks for all of the stop's lines in `path`, or for taking them back. As for a hunk
 * (`reviewWrite`), a span goes on over lines that did not change, where whitespace may have, up to
 * the next line of another stop.
 */
export const stopMarks = (at: StopView, path: string, on: boolean): MarkChange[] => {
  const lines = stopFile(at, path)?.lines;
  if (lines === undefined) return [];
  const owner = ownerOf(at.walk, path);
  return (
    [
      ["RIGHT", lines.after],
      ["LEFT", lines.before],
    ] as const
  ).flatMap(([side, ranges]) => {
    const [first, last] = [ranges[0], ranges.at(-1)];
    if (first === undefined || last === undefined) return [];
    const others: number[] = [];
    for (let line = first.start; line <= last.end; line++) {
      const stop = owner(side, line);
      if (stop !== null && stop.id !== at.stop.id) others.push(line);
    }
    return stretches({ start: first.start, end: last.end }, others).map(
      ({ start, end }): MarkChange => ({ path, side, start, end, on }),
    );
  });
};
