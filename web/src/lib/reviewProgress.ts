// Which displayed lines are lines to review, which of them are reviewed, and
// what a review write covers: the one owner the gutter ✓, the hunk checkbox,
// line, range, drag and hunk marks all read.

import type {
  DiffHunk,
  DiffLine,
  FileCoveragePayload,
  MarkChange,
  MarksPayload,
  Side,
} from "@purr/api-types";

/** A file's covered line numbers: new-side numbers of additions, old-side of deletions. */
export interface Coverage {
  readonly coveredNew: ReadonlySet<number>;
  readonly coveredOld: ReadonlySet<number>;
}

/** Nothing covered (marks for other revisions, or none yet). */
export const NO_COVERAGE: Coverage = { coveredNew: new Set(), coveredOld: new Set() };

/**
 * Whether `line` is a line to review: an addition with its new-side number or
 * a deletion with its old-side number, the only rows a mark can cover, unless
 * the server marked it outside review (`DiffLine.outsideReview`: a change a
 * whitespace-hidden diff shows that the diff review reads does not have).
 */
export const isReviewLine = (line: DiffLine | null): line is DiffLine =>
  line !== null &&
  ((line.type === "add" && line.newNumber !== null) ||
    (line.type === "del" && line.oldNumber !== null)) &&
  line.outsideReview !== true;

const reviewNumbers = (hunks: readonly DiffHunk[], type: "add" | "del"): Set<number> => {
  const out = new Set<number>();
  for (const h of hunks) {
    for (const l of h.lines) {
      if (l.type === type && isReviewLine(l)) out.add(type === "add" ? l.newNumber! : l.oldNumber!);
    }
  }
  return out;
};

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

/** How many of a hunk's lines to review there are, and how many are still unreviewed. */
export const hunkProgress = (
  hunk: DiffHunk,
  coverage: Coverage,
): { changed: number; left: number } => {
  let changed = 0;
  let left = 0;
  for (const l of hunk.lines) {
    if (!isReviewLine(l)) continue;
    changed++;
    if (!isLineCovered(l, coverage)) left++;
  }
  return { changed, left };
};

/** A write's extent on one side: the first and last line number it spans. */
export interface WriteBounds {
  start: number;
  end: number;
}

/**
 * The review write a gesture makes. It spans the gesture's bounds per side,
 * as marks always have (the server clips a span to the lines it changed,
 * whitespace-only changes the view hides included): `bounds` for a
 * selection, else the first to last line to review in `rows` (a hunk). Rows
 * in `rows` that are changes but not lines to review cut a span. Marked or
 * unmarked by an explicit `intent`, or by the toggle rule (`toggleOn`) over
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
    const own = lines.filter((l) => l.type === type).map((l) => numberOf(l)!);
    const span =
      bounds[side] ??
      (own.length > 0 ? { start: Math.min(...own), end: Math.max(...own) } : undefined);
    if (!span) continue;
    const cuts = rows
      .filter((l) => l.type === type && !isReviewLine(l))
      .map((l) => numberOf(l))
      .filter((n): n is number => n !== null && n >= span.start && n <= span.end)
      .toSorted((a, b) => a - b);
    let start = span.start;
    for (const cut of [...cuts, span.end + 1]) {
      if (cut > start) changes.push({ path, side, start, end: cut - 1, on });
      start = cut + 1;
    }
  }
  return { on, changes };
};
