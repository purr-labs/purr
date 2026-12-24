/**
 * The hide-whitespace view, derived from the shown diff (design 2026-12-09
 * §§2–3). Hiding whitespace never realigns: every pair the shown diff keeps
 * unchanged stays unchanged and paired the same way, and within each change
 * block a removed and an added line equal under the whitespace policy become
 * one context row. Hiding only removes changes; the hidden view's changed
 * lines are a subset of the shown view's.
 *
 * Pure: one parsed file of the shown diff in, the hidden file out.
 */

import type { DiffFile, DiffHunk, DiffLine } from "@purr/api-types";
import { matchSequences } from "@purr/diff";

/**
 * Which whitespace a policy ignores: `all` every whitespace character (`git
 * diff -w`), `eol` only trailing whitespace (files where indentation is syntax).
 */
export type WhitespacePolicy = "all" | "eol";

/**
 * What the derivation did to a file: `unchanged` (nothing paired), `reduced`
 * (some rows paired, changes remain), `emptied` (every change paired).
 */
export type HiddenOutcome = "unchanged" | "reduced" | "emptied";

export interface HiddenFile {
  /**
   * The hidden view of the file; null exactly when it is suppressed: an
   * emptied plain text modification has nothing left to show, as `-w` leaves
   * it out. A rename or mode change is kept, with no hunks.
   */
  file: DiffFile | null;
  outcome: HiddenOutcome;
}

/**
 * The matcher's budget for one change block. Fixed, so a file's hidden view
 * never depends on its neighbours or on the request; a block past it stays as
 * the shown diff has it.
 */
export const HIDE_LIMITS = { maxEdits: 2000, maxWork: 8_000_000 } as const;

/** Git's whitespace (its `isspace`): space, tab, CR, LF. Not VT, FF or NBSP. */
const GIT_SPACE_ALL = /[ \t\r\n]+/g;
const GIT_SPACE_TRAILING = /[ \t\r\n]+$/;

/**
 * The text two lines are compared by under `policy`, or null for a line that
 * never pairs: one containing U+FFFD, which is also what an undecodable byte
 * becomes in the parsed diff, so two different lines could look equal.
 */
export const comparisonKey = (text: string, policy: WhitespacePolicy): string | null => {
  if (text.includes("�")) return null;
  return policy === "all" ? text.replace(GIT_SPACE_ALL, "") : text.replace(GIT_SPACE_TRAILING, "");
};

/** A row and the "No newline at end of file" marker that qualifies it, if any. */
export interface Unit {
  row: DiffLine;
  marker: DiffLine | null;
}

const isChange = (unit: Unit): boolean => unit.row.type === "add" || unit.row.type === "del";

const unitsOf = (hunk: DiffHunk): Unit[] => {
  const units: Unit[] = [];
  for (const row of hunk.lines) {
    const owner = units.at(-1);
    if (row.type === "meta" && owner) owner.marker = row;
    else units.push({ row, marker: null });
  }
  return units;
};

/**
 * One change block with its whitespace-only pairs turned into context, or
 * null when nothing pairs. Unmatched rows keep git's order around each pair:
 * the deletions before it, then the additions before it, then the pair.
 */
const pairBlock = (block: Unit[], policy: WhitespacePolicy): Unit[] | null => {
  const olds = block.filter((u) => u.row.type === "del");
  const news = block.filter((u) => u.row.type === "add");
  if (olds.length === 0 || news.length === 0) return null;
  // Disjoint namespaces: a valid key never equals an unpairable line's.
  const keys = (units: Unit[], side: string) =>
    units.map((u, i) => {
      const key = comparisonKey(u.row.text, policy);
      return key === null ? `${side}${i}` : `k${key}`;
    });
  const matches = matchSequences(keys(olds, "o"), keys(news, "n"), HIDE_LIMITS);
  if (matches === null || matches.length === 0) return null;
  const out: Unit[] = [];
  let o = 0;
  let n = 0;
  for (const [mo, mn] of matches) {
    while (o < mo) out.push(olds[o++]!);
    while (n < mn) out.push(news[n++]!);
    const old = olds[o++]!;
    const added = news[n++]!;
    out.push({
      row: {
        type: "context",
        oldNumber: old.row.oldNumber,
        newNumber: added.row.newNumber,
        text: added.row.text,
        // The old side still shows its own text (its own indentation).
        ...(old.row.text === added.row.text ? {} : { oldText: old.row.text }),
      },
      // The marker follows the new side, as git prints `-w` context.
      marker: added.marker,
    });
  }
  while (o < olds.length) out.push(olds[o++]!);
  while (n < news.length) out.push(news[n++]!);
  return out;
};

/** A hunk's units with each change block paired; `paired` says whether any pair formed. */
const pairHunk = (units: Unit[], policy: WhitespacePolicy): { units: Unit[]; paired: boolean } => {
  const out: Unit[] = [];
  let paired = false;
  let block: Unit[] = [];
  const flush = () => {
    const result = pairBlock(block, policy);
    if (result) paired = true;
    // A loop, not a spread: a block can hold more rows than a call takes arguments.
    for (const unit of result ?? block) out.push(unit);
    block = [];
  };
  for (const unit of units) {
    if (isChange(unit)) {
      block.push(unit);
    } else {
      flush();
      out.push(unit);
    }
  }
  flush();
  return { units: out, paired };
};

/**
 * Where one side of a hunk starts, by git's convention: its first line on that
 * side, or, for a side with no lines in the hunk, the line before it.
 */
const startOf = (units: Unit[], before: number, side: "oldNumber" | "newNumber"): number =>
  units.find((u) => u.row[side] !== null)?.row[side] ?? before;

/**
 * The shown hunk `units` (already paired) cut again around its remaining
 * changes at context `c`: `c` rows before the first change and after the
 * last, split where more than `2c` context rows separate two changes, dropped
 * when no change remains. Only the hunk that starts where the shown hunk
 * started keeps git's section label: git derives it from lines above the
 * hunk, which purr does not reproduce.
 */
export const recut = (shown: DiffHunk, units: Unit[], c: number): DiffHunk[] => {
  const changes = units.flatMap((u, i) => (isChange(u) ? [i] : []));
  const hunks: DiffHunk[] = [];
  // The line before the next slice on each side: the last numbered row above
  // it, else the shown hunk's own convention. Slices only move forward, so one
  // pass over the rows above them keeps both.
  let oldBefore = Math.max(shown.oldStart - 1, 0);
  let newBefore = Math.max(shown.newStart - 1, 0);
  let above = 0;
  let first = 0;
  for (let k = 1; k <= changes.length; k += 1) {
    if (k < changes.length && changes[k]! - changes[k - 1]! - 1 <= 2 * c) continue;
    const from = Math.max(0, changes[first]! - c);
    const to = Math.min(units.length - 1, changes[k - 1]! + c);
    for (; above < from; above += 1) {
      const row = units[above]!.row;
      if (row.oldNumber !== null) oldBefore = row.oldNumber;
      if (row.newNumber !== null) newBefore = row.newNumber;
    }
    const slice = units.slice(from, to + 1);
    hunks.push({
      header: from === 0 ? shown.header : "",
      oldStart: startOf(slice, oldBefore, "oldNumber"),
      newStart: startOf(slice, newBefore, "newNumber"),
      lines: slice.flatMap((u) => (u.marker ? [u.row, u.marker] : [u.row])),
    });
    first = k;
  }
  return hunks;
};

const count = (hunks: readonly DiffHunk[], type: "add" | "del"): number =>
  hunks.reduce((sum, h) => sum + h.lines.filter((l) => l.type === type).length, 0);

/**
 * The hidden view of `shown` under `policy`, at the context `context` the
 * caller asked git for (at least 1). See `HiddenFile` for what it returns.
 */
export const hideWhitespace = (
  shown: DiffFile,
  policy: WhitespacePolicy,
  context: number,
): HiddenFile => {
  const whitespace = policy === "all" ? "hidden" : "indentation";
  let paired = false;
  const hunks: DiffHunk[] = [];
  // Every pair's old text where it differs, by new line number: the cut keeps
  // some as context rows (carrying `oldText`); the rest the file carries for
  // context spliced in later (`DiffFile.pairedOldText`).
  const oldTexts = new Map<number, string>();
  for (const hunk of shown.hunks) {
    const result = pairHunk(unitsOf(hunk), policy);
    paired ||= result.paired;
    for (const { row } of result.units) {
      if (row.oldText !== undefined && row.newNumber !== null)
        oldTexts.set(row.newNumber, row.oldText);
    }
    for (const cut of recut(hunk, result.units, context)) hunks.push(cut);
  }
  if (!paired) return { file: { ...shown, whitespace }, outcome: "unchanged" };
  for (const hunk of hunks) {
    for (const row of hunk.lines) if (row.newNumber !== null) oldTexts.delete(row.newNumber);
  }
  const plainModification =
    shown.status === "modified" &&
    shown.oldPath === shown.path &&
    shown.oldMode === shown.newMode &&
    !shown.binary;
  if (hunks.length === 0 && plainModification) return { file: null, outcome: "emptied" };
  const file: DiffFile = {
    ...shown,
    hunks,
    additions: count(hunks, "add"),
    deletions: count(hunks, "del"),
    whitespace,
    ...(oldTexts.size === 0 ? {} : { pairedOldText: Object.fromEntries(oldTexts) }),
  };
  return { file, outcome: hunks.length > 0 ? "reduced" : "emptied" };
};
