/**
 * Repairs a shown diff whose unchanged lines are the wrong ones.
 *
 * Git matches lines byte for byte. When code is re-indented (handlers wrapped
 * in a builder, a body moved into a callback) none of it matches, and Myers
 * keeps whatever still does: blank lines, brackets and boilerplate, often from
 * unrelated functions. Those matches split the diff into blocks that pair the
 * wrong code, and the hidden-whitespace view, which never pairs across an
 * unchanged line (hideWhitespace.ts), cannot recover.
 *
 * The repair keeps every match that identifies something: a line with a word
 * in it whose text, whitespace aside, occurs once on each side. Between two of
 * those, the lines are aligned again ignoring whitespace, and the new
 * alignment is taken only where it keeps at least `MIN_GAIN` more lines than
 * git's does. Every other region, and so nearly every file, stays exactly as
 * git has it. Extracting a helper is safe by construction: the caller's own
 * lines identify it, so the moved body cannot pull the diff away from them.
 *
 * The result is an ordinary diff: a context row is byte-identical on both
 * sides, and a re-indented line is a deletion and an addition.
 *
 * Pure. `shownDiff.ts` decides where it runs.
 */

import type { DiffFile, DiffLine } from "@purr/api-types";
import { matchSequences, type Match } from "@purr/diff";
import { comparisonKey, HIDE_LIMITS, recut, type Unit } from "./hideWhitespace.ts";

/** How many more lines a region's new alignment must keep to replace git's. */
export const MIN_GAIN = 10;

/** A side's whole text as lines, and whether its last line ends in a newline. */
export interface SideText {
  lines: readonly string[];
  finalNewline: boolean;
}

/** Each old line's partner on the new side, or -1. Partners only increase. */
type Alignment = Int32Array;

const WORD = /[\p{L}\p{N}_]{3}/u;

const countOf = (keys: readonly string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
};

/** Lines by whitespace-free text. A line that must never pair gets a key of its own. */
const keysOf = (lines: readonly string[], side: "old" | "new"): string[] =>
  lines.map((text, i) => comparisonKey(text, "all") ?? `\n${side}${i}`);

/**
 * Whether realigning `file` could keep `MIN_GAIN` more lines: enough removed
 * lines equal an added one that no block of the diff pairs already. Reads the
 * changed rows only, which are the same at every context, so each diff of one
 * file gets the same answer, and only a file that passes has its text read.
 */
export const mayRealign = (file: DiffFile): boolean => {
  const unpaired = new Map<string, number>();
  let common = 0;
  let paired = 0;
  const rows = file.hunks.flatMap((hunk) => hunk.lines);
  for (const row of rows) {
    if (row.type !== "del") continue;
    const key = comparisonKey(row.text, "all");
    if (key !== null) unpaired.set(key, (unpaired.get(key) ?? 0) + 1);
  }
  for (const row of rows) {
    if (row.type !== "add") continue;
    const key = comparisonKey(row.text, "all");
    const left = key === null ? 0 : (unpaired.get(key) ?? 0);
    if (key === null || left === 0) continue;
    unpaired.set(key, left - 1);
    common += 1;
  }
  if (common < MIN_GAIN) return false;
  for (const hunk of file.hunks) {
    let olds: string[] = [];
    let news: string[] = [];
    const flush = () => {
      paired += matchSequences(olds, news, HIDE_LIMITS)?.length ?? 0;
      olds = [];
      news = [];
    };
    for (const row of hunk.lines) {
      if (row.type === "del") olds.push(comparisonKey(row.text, "all") ?? `\no${olds.length}`);
      else if (row.type === "add") news.push(comparisonKey(row.text, "all") ?? `\nn${news.length}`);
      else if (row.type === "context") flush();
    }
    flush();
  }
  return common - paired >= MIN_GAIN;
};

/** The longest run of `pairs` (ascending on the old side) that also ascends on the new side. */
const longestAscending = (pairs: readonly Match[]): Match[] => {
  const tails: number[] = [];
  const previous = new Int32Array(pairs.length).fill(-1);
  pairs.forEach(([, target], i) => {
    let low = 0;
    let high = tails.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (pairs[tails[middle]!]![1] < target) low = middle + 1;
      else high = middle;
    }
    if (low > 0) previous[i] = tails[low - 1]!;
    tails[low] = i;
  });
  const chain: Match[] = [];
  for (let i = tails.at(-1) ?? -1; i >= 0; i = previous[i]!) chain.push(pairs[i]!);
  return chain.toReversed();
};

/**
 * Patience alignment of `olds` and `news`: the lines with a word that occur
 * once on each side anchor it, each gap between them is aligned the same way,
 * and Myers aligns a gap with no such line.
 */
const patience = (olds: readonly string[], news: readonly string[]): Match[] => {
  const out: Match[] = [];
  const align = (oldFrom: number, oldTo: number, newFrom: number, newTo: number): void => {
    let [o, n, oEnd, nEnd] = [oldFrom, newFrom, oldTo, newTo];
    while (o < oEnd && n < nEnd && olds[o] === news[n]) out.push([o++, n++]);
    while (o < oEnd && n < nEnd && olds[oEnd - 1] === news[nEnd - 1]) {
      oEnd -= 1;
      nEnd -= 1;
    }
    if (o < oEnd && n < nEnd) {
      const a = olds.slice(o, oEnd);
      const b = news.slice(n, nEnd);
      const oldCounts = countOf(a);
      const newCounts = countOf(b);
      const at = new Map(b.map((key, j) => [key, j]));
      const unique = a.flatMap((key, i): Match[] =>
        WORD.test(key) && oldCounts.get(key) === 1 && newCounts.get(key) === 1
          ? [[i, at.get(key)!]]
          : [],
      );
      const anchors = longestAscending(unique);
      if (anchors.length === 0) {
        for (const [i, j] of matchSequences(a, b, HIDE_LIMITS) ?? []) out.push([o + i, n + j]);
      } else {
        let oldNext = o;
        let newNext = n;
        for (const [i, j] of anchors) {
          align(oldNext, o + i, newNext, n + j);
          out.push([o + i, n + j]);
          oldNext = o + i + 1;
          newNext = n + j + 1;
        }
        align(oldNext, oEnd, newNext, nEnd);
      }
    }
    for (; oEnd < oldTo; oEnd += 1, nEnd += 1) out.push([oEnd, nEnd]);
  };
  align(0, olds.length, 0, news.length);
  return out;
};

/** Git's own alignment: the diff's context rows, and every line outside its hunks. */
const alignmentOf = (file: DiffFile, oldCount: number): Alignment => {
  const partner = new Int32Array(oldCount).fill(-1);
  let o = 0;
  let n = 0;
  for (const row of file.hunks.flatMap((hunk) => hunk.lines)) {
    if (row.type === "meta") continue;
    // Unchanged lines above this row, outside the hunks, pair one to one.
    while (row.oldNumber !== null ? o < row.oldNumber - 1 : n < row.newNumber! - 1) {
      partner[o++] = n++;
    }
    if (row.type === "context") partner[o] = n;
    if (row.type !== "add") o += 1;
    if (row.type !== "del") n += 1;
  }
  while (o < oldCount) partner[o++] = n++;
  return partner;
};

/** How many lines `partner` keeps in a region, with each change block paired as the hidden view pairs it. */
const keptIn = (
  partner: Alignment,
  olds: readonly string[],
  news: readonly string[],
  [oldFrom, oldTo, newFrom, newTo]: readonly [number, number, number, number],
): number => {
  let kept = 0;
  let o = oldFrom;
  let n = newFrom;
  for (let i = oldFrom; i <= oldTo; i += 1) {
    if (i < oldTo && partner[i]! < 0) continue;
    const j = i < oldTo ? partner[i]! : newTo;
    kept += matchSequences(olds.slice(o, i), news.slice(n, j), HIDE_LIMITS)?.length ?? 0;
    if (i < oldTo) kept += 1;
    o = i + 1;
    n = j + 1;
  }
  return kept;
};

/** `partner` with its misaligned regions aligned again, or null when it has none. */
const repaired = (
  partner: Alignment,
  olds: readonly string[],
  news: readonly string[],
): Alignment | null => {
  const oldCounts = countOf(olds);
  const newCounts = countOf(news);
  const identifies = (i: number): boolean => {
    const key = olds[i]!;
    // A line that never pairs by text is kept where git put it.
    if (key.startsWith("\n")) return true;
    return WORD.test(key) && oldCounts.get(key) === 1 && newCounts.get(key) === 1;
  };
  const out = partner.slice();
  let changed = false;
  let oldFrom = 0;
  let newFrom = 0;
  let hasRemoved = false;
  for (let i = 0; i <= olds.length; i += 1) {
    if (i < olds.length && partner[i]! < 0) hasRemoved = true;
    if (i < olds.length && (partner[i]! < 0 || !identifies(i))) continue;
    const newTo = i < olds.length ? partner[i]! : news.length;
    if (hasRemoved && newTo > newFrom) {
      const matches = patience(olds.slice(oldFrom, i), news.slice(newFrom, newTo));
      const kept = keptIn(partner, olds, news, [oldFrom, i, newFrom, newTo]);
      if (matches.length - kept >= MIN_GAIN) {
        changed = true;
        out.fill(-1, oldFrom, i);
        for (const [o, n] of matches) out[oldFrom + o] = newFrom + n;
      }
    }
    oldFrom = i + 1;
    newFrom = newTo + 1;
    hasRemoved = false;
  }
  return changed ? out : null;
};

/** Every row of the file under `partner`, each change block's removals before its additions. */
const unitsUnder = (partner: Alignment, before: SideText, after: SideText): Unit[] => {
  const units: Unit[] = [];
  let removed: Unit[] = [];
  let added: Unit[] = [];
  const flush = () => {
    for (const unit of removed) units.push(unit);
    for (const unit of added) units.push(unit);
    removed = [];
    added = [];
  };
  const open = (side: SideText, i: number): boolean =>
    i === side.lines.length - 1 && !side.finalNewline;
  const unit = (row: DiffLine, unterminated: boolean): Unit => ({
    row,
    marker: unterminated
      ? { type: "meta", oldNumber: null, newNumber: null, text: "\\ No newline at end of file" }
      : null,
  });
  const remove = (o: number) => {
    const text = before.lines[o]!;
    removed.push(unit({ type: "del", oldNumber: o + 1, newNumber: null, text }, open(before, o)));
  };
  const add = (n: number) => {
    const text = after.lines[n]!;
    added.push(unit({ type: "add", oldNumber: null, newNumber: n + 1, text }, open(after, n)));
  };
  let n = 0;
  for (let o = 0; o < before.lines.length; o += 1) {
    const partnerLine = partner[o]!;
    if (partnerLine < 0) {
      remove(o);
      continue;
    }
    while (n < partnerLine) add(n++);
    const text = after.lines[n]!;
    if (before.lines[o] === text && open(before, o) === open(after, n)) {
      flush();
      units.push(
        unit({ type: "context", oldNumber: o + 1, newNumber: n + 1, text }, open(after, n)),
      );
    } else {
      remove(o);
      add(n);
    }
    n += 1;
  }
  while (n < after.lines.length) add(n++);
  flush();
  return units;
};

/**
 * `file`, a git diff of `before` and `after` at `context`, with its misaligned
 * regions repaired; `file` itself when it has none.
 */
export const realign = (
  file: DiffFile,
  before: SideText,
  after: SideText,
  context: number,
): DiffFile => {
  const olds = keysOf(before.lines, "old");
  const news = keysOf(after.lines, "new");
  const partner = repaired(alignmentOf(file, olds.length), olds, news);
  if (partner === null) return file;
  const whole = { header: "", oldStart: 1, newStart: 1, lines: [] };
  // Git's section label comes from the lines above a hunk, so a hunk that
  // starts where one of git's did keeps that one's.
  const labels = new Map(file.hunks.map((h) => [`${h.oldStart}:${h.newStart}`, h.header]));
  const hunks = recut(whole, unitsUnder(partner, before, after), context).map((hunk) => ({
    ...hunk,
    header: labels.get(`${hunk.oldStart}:${hunk.newStart}`) ?? "",
  }));
  const count = (type: DiffLine["type"]): number =>
    hunks.reduce((sum, h) => sum + h.lines.filter((row) => row.type === type).length, 0);
  return { ...file, hunks, additions: count("add"), deletions: count("del") };
};
