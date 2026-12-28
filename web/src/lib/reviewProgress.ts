// Which displayed lines are lines to review, which of them are reviewed, what
// a review write covers, and in what order a reader meets the rest: the one
// owner the gutter ✓, the hunk checkbox and its "N left" slot, every mark
// write and review navigation all read.

import type {
  DiffFile,
  DiffHunk,
  DiffLine,
  FileCoveragePayload,
  MarkChange,
  MarksPayload,
  Side,
  WhitespaceMode,
} from "@purr/api-types";

import type { WhitespaceMarks } from "./blockDiff.ts";
import {
  hasOldText,
  isMark,
  linesLeft,
  placedInPairs,
  type FileRemovals,
  type ShownSpot,
  type TakenLines,
} from "./removals.ts";
import { effectiveView, splitPairs, whitespaceMarks } from "./diff.ts";

/** A file's covered line numbers: new-side numbers of additions, old-side of deletions. */
export interface Coverage {
  readonly coveredNew: ReadonlySet<number>;
  readonly coveredOld: ReadonlySet<number>;
}

/** Nothing covered (marks for other revisions, or none yet). */
export const NO_COVERAGE: Coverage = { coveredNew: new Set(), coveredOld: new Set() };

/** Whether a file counts towards review progress and totals (design 2026-10-07). */
export const countsForReview = (file: { nothingToReview?: true }): boolean =>
  file.nothingToReview !== true;

/**
 * Whether `line` is a line to review: an addition or deletion, the only rows
 * a mark can cover.
 */
export const isReviewLine = (line: DiffLine | null): line is DiffLine =>
  line !== null && (line.type === "add" || line.type === "del");

const reviewNumbers = (hunks: readonly DiffHunk[], type: "add" | "del"): Set<number> => {
  const out = new Set<number>();
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.type === type && isReviewLine(l)) out.add(type === "add" ? l.newNumber! : l.oldNumber!);
    }
  }
  return out;
};

/**
 * Whether `file` is reviewed as to every line of the rows `marks` are for. A verdict `counted` with
 * whitespace hidden says nothing of lines that differ in whitespace alone, which only rows that
 * show it have.
 */
export const isWhollyReviewed = (
  file: { reviewed?: boolean } | null | undefined,
  counted: { mode?: WhitespaceMode } | null | undefined,
  marks: { mode?: WhitespaceMode } | null | undefined,
): boolean => file?.reviewed === true && (counted?.mode !== "hidden" || marks?.mode === "hidden");

/** A file the marks list with nothing covered. */
const NOTHING: FileCoveragePayload = { newLines: [], oldLines: [] };

/**
 * What a file's review covers, before any rows are known: the marks' own
 * lines when the marks list the file (under any of `paths`, its current and
 * old names), else every line to review when the file is reviewed (an
 * acknowledgement, a reviewed rename), else nothing. The precedence every
 * reader shares: the diff rows here, a move comparison's endpoints in
 * moveReview.ts. `lines` is the marks' own payload (or a shared empty one),
 * so its identity changes only when that file's coverage does.
 */
export const fileCoverage = (
  marks: MarksPayload | undefined,
  paths: readonly string[],
  fileReviewed: boolean,
): { kind: "lines"; lines: FileCoveragePayload } | { kind: "all" } => {
  for (const path of paths) {
    const own = path ? marks?.coverage?.[path] : undefined;
    if (own) return { kind: "lines", lines: own };
  }
  return fileReviewed ? { kind: "all" } : { kind: "lines", lines: NOTHING };
};

type Ready = { state: "ready"; coverage: Coverage };

/**
 * Each answer kept by what it derives from (a file's own coverage payload, or
 * the rows a reviewed file's every line comes from), so a write to another
 * file, which replaces the marks payload but not this file's entry, hands
 * every row the same coverage and re-renders none of them.
 */
const fromLines = new WeakMap<FileCoveragePayload, Ready>();
const fromRows = new WeakMap<readonly DiffHunk[], Ready>();
const READY_NOTHING: Ready = { state: "ready", coverage: NO_COVERAGE };

/**
 * A file's coverage at its diff's revisions (`fileCoverage` over its rows).
 * `mismatch` (marks at other revisions, or none yet) is not "nothing
 * covered": rows paint it so.
 */
export const effectiveCoverage = (input: {
  revs: { left: string; right: string } | undefined;
  marks: MarksPayload | undefined;
  fileReviewed: boolean;
  path: string;
  hunks: readonly DiffHunk[];
}): Ready | { state: "mismatch" } => {
  const { revs, marks } = input;
  if (!revs || !marks || marks.base !== revs.left || marks.head !== revs.right) {
    return { state: "mismatch" };
  }
  const own = fileCoverage(marks, [input.path], input.fileReviewed);
  if (own.kind === "all") {
    let ready = fromRows.get(input.hunks);
    if (!ready) {
      ready = {
        state: "ready",
        coverage: {
          coveredNew: reviewNumbers(input.hunks, "add"),
          coveredOld: reviewNumbers(input.hunks, "del"),
        },
      };
      fromRows.set(input.hunks, ready);
    }
    return ready;
  }
  if (own.lines === NOTHING) return READY_NOTHING;
  let ready = fromLines.get(own.lines);
  if (!ready) {
    ready = {
      state: "ready",
      coverage: {
        coveredNew: new Set(own.lines.newLines),
        coveredOld: new Set(own.lines.oldLines),
      },
    };
    fromLines.set(own.lines, ready);
  }
  return ready;
};

/** The toggle rule every review toggle uses: mark unless all `total` lines are covered. */
export const toggleOn = (covered: number, total: number): boolean =>
  !(total > 0 && covered === total);

/** Whether `line` is a line to review that `coverage` covers. */
export const isLineCovered = (line: DiffLine, coverage: Coverage): boolean =>
  isReviewLine(line) &&
  (line.type === "add"
    ? coverage.coveredNew.has(line.newNumber!)
    : coverage.coveredOld.has(line.oldNumber!));

/**
 * How many of a hunk's lines to review there are, how many are still unreviewed, and how many
 * `removed` and `restored` lines are left to review in the spots that belong to it (`owned`).
 */
export const hunkProgress = (
  hunk: DiffHunk,
  coverage: Coverage,
  owned: readonly ShownSpot[] = [],
): { changed: number; left: number } & TakenLines => {
  let changed = 0;
  let left = 0;
  for (const l of hunk.lines) {
    if (!isReviewLine(l)) continue;
    changed++;
    if (!isLineCovered(l, coverage)) left++;
  }
  return {
    changed,
    left,
    removed: linesLeft(owned.filter(({ form }) => hasOldText(form))),
    restored: linesLeft(owned.filter(({ form }) => !hasOldText(form))),
  };
};

/**
 * How many lines to review a symbol's changed ranges (`changedOld` / `changedNew`)
 * hold, and how many are still unreviewed (§2).
 */
export const symbolProgress = (
  symbol: {
    readonly changedOld: ReadonlyArray<readonly [number, number]>;
    readonly changedNew: ReadonlyArray<readonly [number, number]>;
  },
  coverage:
    | Coverage
    | { readonly kind: "lines"; readonly lines: FileCoveragePayload }
    | { readonly kind: "all" },
): { changed: number; left: number } => {
  let resolved: Coverage | null;
  if ("kind" in coverage) {
    if (coverage.kind === "all") {
      resolved = null;
    } else if (coverage.lines === NOTHING) {
      resolved = NO_COVERAGE;
    } else {
      let ready = fromLines.get(coverage.lines);
      if (!ready) {
        ready = {
          state: "ready",
          coverage: {
            coveredNew: new Set(coverage.lines.newLines),
            coveredOld: new Set(coverage.lines.oldLines),
          },
        };
        fromLines.set(coverage.lines, ready);
      }
      resolved = ready.coverage;
    }
  } else {
    resolved = coverage;
  }

  let changed = 0;
  let left = 0;
  for (const [start, end] of symbol.changedOld) {
    for (let line = start; line <= end; line++) {
      changed++;
      if (resolved !== null && !resolved.coveredOld.has(line)) left++;
    }
  }
  for (const [start, end] of symbol.changedNew) {
    for (let line = start; line <= end; line++) {
      changed++;
      if (resolved !== null && !resolved.coveredNew.has(line)) left++;
    }
  }
  return { changed, left };
};

/** A write's extent on one side: the first and last line number it spans. */
export interface WriteBounds {
  start: number;
  end: number;
}

/** From the first to the last of `own` in each unbroken run of the ascending `numbers`. */
const spansOver = (
  numbers: readonly (number | null)[],
  own: ReadonlySet<number>,
): WriteBounds[] => {
  const spans: WriteBounds[] = [];
  let last: number | null = null;
  let span: WriteBounds | null = null;
  for (const n of numbers) {
    if (n === null) continue;
    if (last !== null && n > last + 1) span = null;
    last = n;
    if (!own.has(n)) continue;
    if (span) span.end = n;
    else spans.push((span = { start: n, end: n }));
  }
  return spans;
};

/**
 * The review write a gesture makes. It spans the gesture's bounds per side,
 * as marks always have (the server clips a span to the lines it changed,
 * whitespace-only changes the view hides included): `bounds` for a
 * selection, else the first to last line to review in `rows` (a hunk), in
 * parts where `rows` leave out a line between them. Marked
 * or unmarked by an explicit `intent`, or by the toggle rule (`toggleOn`) over
 * `rows`' lines to review under a known `coverage`. A side with nothing to
 * span writes nothing.
 */
export const reviewWrite = (
  path: string,
  rows: readonly DiffLine[],
  decide: { coverage: Coverage } | { intent: boolean },
  bounds: Partial<Record<Side, WriteBounds>> = {},
): { on: boolean; changes: MarkChange[] } => {
  const lines = rows.filter(isReviewLine);
  const on =
    "intent" in decide
      ? decide.intent
      : toggleOn(lines.filter((l) => isLineCovered(l, decide.coverage)).length, lines.length);
  const changes: MarkChange[] = [];
  for (const side of ["RIGHT", "LEFT"] as const) {
    const type = side === "RIGHT" ? "add" : "del";
    const numberOf = (l: DiffLine) => (side === "RIGHT" ? l.newNumber : l.oldNumber);
    const own = new Set(lines.filter((l) => l.type === type).map((l) => numberOf(l)!));
    const spans = bounds[side] ? [bounds[side]] : spansOver(rows.map(numberOf), own);
    for (const { start, end } of spans) changes.push({ path, side, start, end, on });
  }
  return { on, changes };
};

/* ------------------------------------------------- review navigation */

/** One line to review, by the side its number lives on. */
export interface LineTarget {
  side: Side;
  line: number;
}

const targetOf = (l: DiffLine): LineTarget =>
  l.type === "add" ? { side: "RIGHT", line: l.newNumber! } : { side: "LEFT", line: l.oldNumber! };

/** A hunk's changed lines in the order the view shows them (spec §2.3). */
const orderedChanged = (
  hunk: DiffHunk,
  view: "unified" | "split",
  whitespace: WhitespaceMarks,
): DiffLine[] => {
  if (view === "unified") return hunk.lines.filter(isReviewLine);
  const out: DiffLine[] = [];
  for (const pair of splitPairs(hunk.lines, whitespace)) {
    // A context pair holds the same line on both sides: never changed.
    if (isReviewLine(pair.left)) out.push(pair.left);
    if (isReviewLine(pair.right)) out.push(pair.right);
  }
  return out;
};

/** One hunk's unreviewed changed lines, in displayed order. */
export const hunkTargets = (
  hunk: DiffHunk,
  coverage: Coverage,
  view: "unified" | "split",
  whitespace: WhitespaceMarks = "all",
): LineTarget[] =>
  orderedChanged(hunk, view, whitespace)
    .filter((l) => !isLineCovered(l, coverage))
    .map(targetOf);

/** A file's unreviewed changed lines, in displayed order. */
export const lineTargets = (
  file: Pick<DiffFile, "hunks"> & Partial<Pick<DiffFile, "whitespace">>,
  coverage: Coverage,
  view: "unified" | "split",
): LineTarget[] => {
  const effective = effectiveView(view, file);
  const whitespace = whitespaceMarks({ whitespace: file.whitespace });
  return file.hunks.flatMap((h) => hunkTargets(h, coverage, effective, whitespace));
};

/** A row's gutter key, as DiffPane stamps it (`data-line-key` and the row fallbacks). */
const rowKey = (l: DiffLine): string | null => {
  if (l.type === "del") return l.oldNumber === null ? null : `LEFT:${String(l.oldNumber)}`;
  if (l.type === "add" || l.type === "context")
    return l.newNumber === null ? null : `RIGHT:${String(l.newNumber)}`;
  return null;
};

type RowsFile = Pick<DiffFile, "hunks"> & Partial<Pick<DiffFile, "whitespace">>;

type RowKeys = [first: string | null, second: string | null];

/** Visits a hunk's rows as the view shows them, by their lines' keys. Split: a pair's LEFT, then its RIGHT. */
const forEachRow = (
  { lines }: DiffHunk,
  view: "unified" | "split",
  whitespace: WhitespaceMarks,
  visit: (...keys: RowKeys) => void,
): void => {
  if (view === "unified") {
    for (const line of lines) visit(rowKey(line), null);
    return;
  }
  for (const { left, right } of splitPairs(lines, whitespace)) {
    visit(
      left && left.oldNumber !== null ? `LEFT:${String(left.oldNumber)}` : null,
      right && right.newNumber !== null ? `RIGHT:${String(right.newNumber)}` : null,
    );
  }
};

/**
 * Every displayed row a reader's place can sit on, in display order: context
 * rows included, so a start on any row (a context line, a covered line) has a
 * position among the targets. Unified: one key per line. Split: each pair's
 * LEFT row, then its RIGHT row.
 */
export const rowOrder = (file: RowsFile, view: "unified" | "split"): string[] => {
  const effective = effectiveView(view, file);
  const whitespace = whitespaceMarks({ whitespace: file.whitespace });
  const out: string[] = [];
  for (const hunk of file.hunks) {
    forEachRow(hunk, effective, whitespace, (first, second) => {
      if (first !== null) out.push(first);
      if (second !== null) out.push(second);
    });
  }
  return out;
};

/**
 * `rowOrder` and `targetKeys` with the spots a later push took code from among them, each a stop
 * while it has lines left. One right beside a line still to review, in a hunk whose tick covers
 * both, is reached with that line.
 */
export const removalRows = (
  file: RowsFile,
  view: "unified" | "split",
  { inHunk, inGap }: FileRemovals,
  coverage: Coverage,
): { rows: string[]; targets: string[] } => {
  const effective = effectiveView(view, file);
  const whitespace = whitespaceMarks({ whitespace: file.whitespace });
  const isTarget = new Set(targetKeys(file, coverage, view));
  const rows: string[] = [];
  const addSpots = (
    spots: readonly ShownSpot[] | undefined,
    beside: readonly (string | null)[] = [],
  ): void => {
    if (!spots) return;
    const isReachedBeside = beside.some((key) => key !== null && isTarget.has(key));
    for (const spot of spots) {
      if (isMark(spot.form)) continue;
      rows.push(spot.key);
      if (linesLeft([spot]) > 0 && !(spot.owned && isReachedBeside)) isTarget.add(spot.key);
    }
  };
  file.hunks.forEach((hunk, index) => {
    addSpots(inGap.get(index));
    const placed = inHunk.get(index);
    const spots =
      placed && effective === "split"
        ? placedInPairs(hunk.lines, splitPairs(hunk.lines, whitespace), placed)
        : placed;
    let row = 0;
    let before: RowKeys = [null, null];
    forEachRow(hunk, effective, whitespace, (...keys) => {
      addSpots(spots?.get(row), [...before, ...keys]);
      for (const key of keys) if (key !== null) rows.push(key);
      before = keys;
      row += 1;
    });
    addSpots(spots?.get(row), before);
  });
  addSpots(inGap.get(file.hunks.length));
  return { rows, targets: rows.filter((key) => isTarget.has(key)) };
};

/** A file's unreviewed changed lines as `SIDE:number` keys, in displayed order. */
export const targetKeys = (
  file: Pick<DiffFile, "hunks"> & Partial<Pick<DiffFile, "whitespace">>,
  coverage: Coverage,
  view: "unified" | "split",
): string[] => lineTargets(file, coverage, view).map((t) => `${t.side}:${String(t.line)}`);

/** The slot's label (spec §2.8). */
export const progressLabel = (left: number): string =>
  left > 999 ? "999+ left" : `${String(left)} left`;
