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

import type { DiffFile, DiffHunk } from "@purr/api-types";
import { pairBlock, pairingKeys, type WhitespacePolicy } from "./blockPairs.ts";
import { countRows, isChange, recut, unitsOf, type Unit } from "./diffHunks.ts";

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
 * One change block with its whitespace-only pairs turned into context, or
 * null when nothing pairs. Unmatched rows keep git's order around each pair:
 * the deletions before it, then the additions before it, then the pair.
 */
const hideInBlock = (block: Unit[], policy: WhitespacePolicy): Unit[] | null => {
  const olds = block.filter((u) => u.row.type === "del");
  const news = block.filter((u) => u.row.type === "add");
  if (olds.length === 0 || news.length === 0) return null;
  const textsOf = (units: Unit[]) => units.map((u) => u.row.text);
  const matches = pairBlock(
    pairingKeys(textsOf(olds), policy, "old"),
    pairingKeys(textsOf(news), policy, "new"),
  );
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
    const result = hideInBlock(block, policy);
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
    additions: countRows(hunks, "add"),
    deletions: countRows(hunks, "del"),
    whitespace,
    ...(oldTexts.size === 0 ? {} : { pairedOldText: Object.fromEntries(oldTexts) }),
  };
  return { file, outcome: hunks.length > 0 ? "reduced" : "emptied" };
};
