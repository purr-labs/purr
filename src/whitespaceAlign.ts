/**
 * Lines a whitespace-hidden diff calls changed, put where the real diff has
 * them. `git diff -w` (and `--ignore-space-at-eol`) cannot tell apart lines
 * that are equal once whitespace is ignored, so it may call one of them
 * added (or removed) where the whitespace-sensitive diff calls another one
 * that: adding `    }` above an existing `  }` reads as `  }` added below.
 * Review coverage lives in the whitespace-sensitive diff, so a line shown
 * changed there would never read reviewed.
 *
 * `realignHidden` re-picks, inside each run of rows between the other side's
 * changes, which rows are the changes: exactly the ones the real diff
 * changed. The rows, their texts and the hunk headers keep their places; the
 * run's context rows re-pair the other side's numbers in order. A re-pick
 * stands only when every re-paired line is still equal under the file's
 * whitespace rule, so the view hides no more and no less than before.
 * Where none stands (mostly code moved and re-indented at once, which -w
 * reads as a dedent and the real diff as a removal and an addition), the
 * changes stay as git showed them, marked `outsideReview`.
 */

import type { DiffFile, DiffLine } from "@purr/api-types";

/** The changed lines of one file in the whitespace-sensitive diff. */
export interface RealChanges {
  /** New-side numbers of added lines. */
  adds: ReadonlySet<number>;
  /** Old-side numbers of removed lines, with their text. */
  dels: ReadonlyMap<number, string>;
}

/** The changed lines of a parsed whitespace-sensitive diff file. */
export const realChangesOf = (file: DiffFile): RealChanges => {
  const adds = new Set<number>();
  const dels = new Map<number, string>();
  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      if (line.type === "add" && line.newNumber !== null) adds.add(line.newNumber);
      else if (line.type === "del" && line.oldNumber !== null) dels.set(line.oldNumber, line.text);
    }
  }
  return { adds, dels };
};

// git's whitespace (isspace): space, tab, newline, vertical tab, form feed, CR.
const ALL_SPACE = /[ \t\n\v\f\r]+/g;
const TRAILING_SPACE = /[ \t\n\v\f\r]+$/;

/** A line as the file's whitespace rule compares it. */
const normalizer = (mode: "hidden" | "indentation"): ((text: string) => string) =>
  mode === "hidden"
    ? (text) => text.replace(ALL_SPACE, "")
    : (text) => text.replace(TRAILING_SPACE, "");

/** Whether `line` is a change the real diff does not have. */
const stray = (line: DiffLine, real: RealChanges): boolean =>
  (line.type === "add" && line.newNumber !== null && !real.adds.has(line.newNumber)) ||
  (line.type === "del" && line.oldNumber !== null && !real.dels.has(line.oldNumber));

/**
 * The work one file's re-picks may do: search cells (rows times strays) and
 * characters normalized. A run past what is left keeps its strays, marked
 * `outsideReview`, so a pathological file costs a bounded few milliseconds.
 */
interface Budget {
  cells: number;
  chars: number;
}
const FILE_BUDGET: Budget = { cells: 2_000_000, chars: 500_000 };

/**
 * Which of `rows` give up their place to the run's stray changes: indices
 * of exactly `count` rows `movable` allows, such that the rest, in order,
 * are `paired` under `key` (the lines the run's context rows pair). Null
 * when no choice does. A small dynamic program over (row, rows given up).
 */
const chooseMoved = (
  rows: readonly DiffLine[],
  movable: (row: DiffLine) => boolean,
  key: (row: DiffLine) => string,
  paired: readonly string[],
  count: number,
): Set<number> | null => {
  const n = rows.length;
  if (n - count !== paired.length) return null;
  const keys = rows.map(key);
  const movables = rows.map(movable);
  const width = count + 1;
  // reach[i * width + d]: the first i rows can give up d and keep paired[0, i - d).
  const reach = new Uint8Array((n + 1) * width);
  reach[0] = 1;
  for (let i = 0; i < n; i++) {
    for (let d = 0; d <= count; d++) {
      if (!reach[i * width + d]) continue;
      if (i - d < paired.length && keys[i] === paired[i - d]) reach[(i + 1) * width + d] = 1;
      if (d < count && movables[i]) reach[(i + 1) * width + d + 1] = 1;
    }
  }
  if (!reach[n * width + count]) return null;
  const moved = new Set<number>();
  for (let i = n, d = count; i > 0; i--) {
    const kept =
      i - 1 - d >= 0 &&
      i - 1 - d < paired.length &&
      keys[i - 1] === paired[i - 1 - d] &&
      reach[(i - 1) * width + d] === 1;
    if (!kept) {
      moved.add(i - 1);
      d--;
    }
  }
  return moved;
};

/**
 * One run of context and `side` rows with its stray `side` changes moved
 * onto context rows the real diff changed, every other row's role kept;
 * null when no such move keeps each context row paired with an equal line
 * under `norm`. A context row's text is the new side's (git prints that);
 * its old line is equal to it under `norm`, which is why git paired them.
 */
const repick = (
  run: readonly DiffLine[],
  side: "add" | "del",
  real: RealChanges,
  norm: (text: string) => string,
  budget: Budget,
): DiffLine[] | null => {
  // Real changes stay changes; strays become context rows; context rows on
  // a line the real diff changed may take a stray's place.
  const settled = run.filter((row) => !(row.type === side && !stray(row, real)));
  const strays = settled.filter((row) => row.type === side).length;
  const cells = settled.length * (strays + 1);
  let chars = 0;
  for (const row of settled) chars += row.text.length;
  if (cells > budget.cells || chars > budget.chars) return null;
  budget.cells -= cells;
  budget.chars -= chars;
  const contexts = run.filter((row) => row.type === "context");
  const paired = contexts.map((row) => norm(row.text));
  if (side === "add") {
    const moved = chooseMoved(
      settled,
      (row) => row.type === "context" && real.adds.has(row.newNumber!),
      (row) => norm(row.text),
      paired,
      strays,
    );
    if (moved === null) return null;
    const adds = new Set([...moved].map((i) => settled[i]!.newNumber));
    let next = 0;
    return run.map((row): DiffLine => {
      if (row.type === side && !stray(row, real)) return row;
      return adds.has(row.newNumber)
        ? { type: "add", oldNumber: null, newNumber: row.newNumber, text: row.text }
        : {
            type: "context",
            oldNumber: contexts[next++]!.oldNumber,
            newNumber: row.newNumber,
            text: row.text,
          };
    });
  }
  const moved = chooseMoved(
    settled,
    (row) => row.type === "context" && real.dels.has(row.oldNumber!),
    (row) => norm(row.text),
    paired,
    strays,
  );
  if (moved === null) return null;
  const dels = new Set([...moved].map((i) => settled[i]!.oldNumber));
  let next = 0;
  return run.map((row): DiffLine => {
    if (row.type === side && !stray(row, real)) return row;
    if (dels.has(row.oldNumber)) {
      return {
        type: "del",
        oldNumber: row.oldNumber,
        newNumber: null,
        text: real.dels.get(row.oldNumber!)!,
      };
    }
    const partner = contexts[next++]!;
    return {
      type: "context",
      oldNumber: row.oldNumber,
      newNumber: partner.newNumber,
      text: partner.text,
    };
  });
};

/** A change the real diff does not have, as a row the review leaves out. */
const outside = (line: DiffLine): DiffLine => ({ ...line, outsideReview: true });

/**
 * `lines` with every run holding a stray `side` change re-picked; a run
 * that cannot be keeps its rows, its strays marked `outsideReview`.
 */
const alignSide = (
  lines: readonly DiffLine[],
  side: "add" | "del",
  real: RealChanges,
  norm: (text: string) => string,
  budget: Budget,
): readonly DiffLine[] => {
  if (!lines.some((line) => line.type === side && stray(line, real))) return lines;
  const out: DiffLine[] = [];
  let run: DiffLine[] = [];
  const flush = (): void => {
    if (run.some((line) => line.type === side && stray(line, real))) {
      const picked = repick(run, side, real, norm, budget);
      for (const line of picked ?? run) {
        out.push(picked === null && line.type === side && stray(line, real) ? outside(line) : line);
      }
    } else {
      for (const line of run) out.push(line);
    }
    run = [];
  };
  for (const line of lines) {
    if (line.type === "context" || line.type === side) {
      run.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out;
};

/**
 * `lines` with each block of adjacent changes ordered as git orders one:
 * removals, then additions. A moved removal can land right after an
 * addition, and the view pairs a block's removals with the additions after
 * them.
 */
const blocksInOrder = (lines: readonly DiffLine[]): DiffLine[] => {
  const out: DiffLine[] = [];
  let block: DiffLine[] = [];
  const flush = () => {
    for (const line of block) if (line.type === "del") out.push(line);
    for (const line of block) if (line.type === "add") out.push(line);
    block = [];
  };
  for (const line of lines) {
    if (line.type === "add" || line.type === "del") {
      block.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out;
};

/**
 * `file` (from a whitespace-hidden diff, treated per `mode`) with its
 * changes on the lines the real diff changed. A change no re-pick can place
 * there stays where git put it, marked `outsideReview`: the line is not
 * changed in the diff review reads, so nothing counts or marks it.
 */
export const realignHidden = (
  file: DiffFile,
  real: RealChanges,
  mode: "hidden" | "indentation",
): DiffFile => {
  if (!file.hunks.some((hunk) => hunk.lines.some((line) => stray(line, real)))) return file;
  const norm = normalizer(mode);
  const budget = { ...FILE_BUDGET };
  const hunks = file.hunks.map((hunk) => {
    const adds = alignSide(hunk.lines, "add", real, norm, budget);
    const both = alignSide(adds, "del", real, norm, budget);
    return both === hunk.lines ? hunk : { ...hunk, lines: blocksInOrder(both) };
  });
  return { ...file, hunks };
};
