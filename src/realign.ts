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
 * The repair keeps git's matches that identify something: a line with a word
 * in it whose text, whitespace aside, occurs once on each side of the file, or a
 * line of `SAYS_ENOUGH` words that occurs once between two of git's
 * identifying matches. Between them it aligns the lines again ignoring
 * whitespace, and takes the result only where at least `MIN_GAIN` more lines
 * read as unchanged with whitespace hidden, each a removed and an added row
 * fewer. Every other region, and so nearly every file, stays exactly as git
 * has it.
 *
 * What this does not promise: when a long run of code moves past a line that
 * identifies nothing (`}`, or the `run() {` of one class of several), the run
 * is what stays in place.
 *
 * The result is an ordinary diff: a context row is byte-identical on both
 * sides, and a re-indented line is a deletion and an addition.
 *
 * Pure. `shownDiff.ts` decides where it runs.
 */

import type { DiffFile, DiffLine } from "@purr/api-types";
import type { Match } from "@purr/diff";
import { BLOCK_LIMITS, isUnpairable, pairBlock, pairingKeys } from "./blockPairs.ts";
import { countRows, isChange, recut, unitsOf, type Unit } from "./diffHunks.ts";

/** How many more lines a region's new alignment must pair, by the hidden view, to replace git's. */
export const MIN_GAIN = 10;

/**
 * The work one file may take in each of the two steps, `mayRealign` and
 * `realign`, in the matcher's `D × (n + m)` steps. Fixed, so a file's rows
 * never depend on its neighbours or on the request; a file past it stays as
 * git has it.
 */
const MAX_WORK = 24_000_000;
/** What reading one line of a region costs in those steps. */
const LINE_WORK = 64;

/** A side's whole text as lines, and whether its last line ends in a newline. */
export interface SideText {
  lines: readonly string[];
  finalNewline: boolean;
}

/** Each old line's partner on the new side, or -1. Partners only increase. */
type Alignment = Int32Array;

/** The old lines `[oldFrom, oldTo)` against the new lines `[newFrom, newTo)`. */
interface Region {
  oldFrom: number;
  oldTo: number;
  newFrom: number;
  newTo: number;
}

/** Both sides' lines by whitespace-free text, and what of their bytes the repair asks for. */
interface Sides {
  olds: readonly string[];
  news: readonly string[];
  same: (o: number, n: number) => boolean;
  /** An old line as it is written. */
  text: (o: number) => string;
}

/** Thrown when a file's work passes `MAX_WORK`; never leaves this module. */
class OverBudget extends Error {}

/** The block matcher and line reads of one file, charged to one budget. */
const meter = () => {
  let left = MAX_WORK;
  const spend = (work: number): void => {
    left -= work;
    if (left < 0) throw new OverBudget();
  };
  return {
    read: (lines: number): void => spend(lines * LINE_WORK),
    pair: (olds: readonly string[], news: readonly string[]): Match[] => {
      // Nothing to match, and nothing spent: a file may add any amount of code.
      if (olds.length === 0 || news.length === 0) return [];
      const size = olds.length + news.length;
      const pairs = pairBlock(olds, news);
      const edits = pairs ? size - 2 * pairs.length : BLOCK_LIMITS.maxEdits;
      spend(Math.min(edits * size, BLOCK_LIMITS.maxWork));
      return pairs ?? [];
    },
  };
};
type Meter = ReturnType<typeof meter>;

/** `run`'s answer, or `fallback` when it takes more than the budget. */
const withinBudget = <T>(fallback: T, run: (work: Meter) => T): T => {
  try {
    return run(meter());
  } catch (error) {
    if (error instanceof OverBudget) return fallback;
    throw error;
  }
};

/**
 * Whether realigning `file` could keep `MIN_GAIN` more lines: enough removed
 * lines equal an added one that no block of the diff pairs already. Reads the
 * changed rows only, which are the same at every context, so each diff of one
 * file gets the same answer, and only a file that passes has its text read.
 */
export const mayRealign = (file: DiffFile): boolean => {
  const blocks: { olds: string[]; news: string[] }[] = [];
  for (const hunk of file.hunks) {
    let inBlock = false;
    for (const unit of unitsOf(hunk)) {
      if (isChange(unit)) {
        if (!inBlock) blocks.push({ olds: [], news: [] });
        const block = blocks.at(-1)!;
        (unit.row.type === "del" ? block.olds : block.news).push(unit.row.text);
      }
      inBlock = isChange(unit);
    }
  }
  const keyed = blocks.map(({ olds, news }) => ({
    olds: pairingKeys(olds, "all", "old"),
    news: pairingKeys(news, "all", "new"),
  }));
  const unpaired = countOf(keyed.flatMap((block) => block.olds));
  let common = 0;
  for (const key of keyed.flatMap((block) => block.news)) {
    const left = unpaired.get(key) ?? 0;
    if (left === 0) continue;
    unpaired.set(key, left - 1);
    common += 1;
  }
  if (common < MIN_GAIN) return false;
  return withinBudget(false, (work) => {
    let paired = 0;
    for (const { olds, news } of keyed) paired += work.pair(olds, news).length;
    return common - paired >= MIN_GAIN;
  });
};

const countOf = (keys: readonly string[]): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  return counts;
};

const WORD = /[\p{L}\p{N}_]{3}/u;

/**
 * The lines of `region` that identify something, as `[old, new]`: a word in
 * them, and their text once on each side. In old-side order.
 */
const identifying = ({ olds, news }: Sides, region: Region, work: Meter): Match[] => {
  const { oldFrom, oldTo, newFrom, newTo } = region;
  work.read(oldTo - oldFrom + newTo - newFrom);
  // The line that holds a text, or -1 for a text on several lines.
  const placed = (keys: readonly string[], from: number, to: number): Map<string, number> => {
    const at = new Map<string, number>();
    for (let i = from; i < to; i += 1) at.set(keys[i]!, at.has(keys[i]!) ? -1 : i);
    return at;
  };
  const newAt = placed(news, newFrom, newTo);
  const pairs: Match[] = [];
  for (const [key, o] of placed(olds, oldFrom, oldTo)) {
    const n = newAt.get(key) ?? -1;
    if (o >= 0 && n >= 0 && WORD.test(key)) pairs.push([o, n]);
  }
  return pairs.toSorted(([a], [b]) => a - b);
};

/** The gaps `anchors` leave in `region`, skipping those with nothing on either side. */
const gapsOf = (region: Region, anchors: readonly Match[]): Region[] => {
  const gaps: Region[] = [];
  let { oldFrom, newFrom } = region;
  for (const [o, n] of [...anchors, [region.oldTo, region.newTo] as const]) {
    if (o > oldFrom && n > newFrom) gaps.push({ oldFrom, oldTo: o, newFrom, newTo: n });
    oldFrom = o + 1;
    newFrom = n + 1;
  }
  return gaps;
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
 * Patience alignment of `region`, written to `out`: its identifying lines
 * anchor it, each gap between them is aligned the same way, and the block
 * matcher aligns a gap with none.
 */
const patience = (sides: Sides, whole: Region, out: Alignment, work: Meter): void => {
  const { olds, news } = sides;
  const open = [whole];
  for (let region = open.pop(); region; region = open.pop()) {
    let { oldFrom, oldTo, newFrom, newTo } = region;
    while (oldFrom < oldTo && newFrom < newTo && olds[oldFrom] === news[newFrom]) {
      out[oldFrom++] = newFrom++;
    }
    while (oldFrom < oldTo && newFrom < newTo && olds[oldTo - 1] === news[newTo - 1]) {
      out[--oldTo] = --newTo;
    }
    if (oldFrom === oldTo || newFrom === newTo) continue;
    const rest = { oldFrom, oldTo, newFrom, newTo };
    const anchors = longestAscending(identifying(sides, rest, work));
    for (const [o, n] of anchors) out[o] = n;
    if (anchors.length > 0) {
      for (const gap of gapsOf(rest, anchors)) open.push(gap);
      continue;
    }
    const pairs = work.pair(olds.slice(oldFrom, oldTo), news.slice(newFrom, newTo));
    for (const [o, n] of pairs) out[oldFrom + o] = newFrom + n;
  }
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

/**
 * How many lines of `region` read as unchanged under `partner` with whitespace
 * hidden: its context rows, and what the hidden view pairs in the change
 * blocks between them.
 */
const keptIn = (sides: Sides, region: Region, partner: Alignment, work: Meter): number => {
  const context: Match[] = [];
  for (let o = region.oldFrom; o < region.oldTo; o += 1) {
    const n = partner[o]!;
    if (n >= 0 && sides.same(o, n)) context.push([o, n]);
  }
  let kept = context.length;
  for (const block of gapsOf(region, context)) {
    const olds = sides.olds.slice(block.oldFrom, block.oldTo);
    kept += work.pair(olds, sides.news.slice(block.newFrom, block.newTo)).length;
  }
  return kept;
};

/** How many words a line needs to identify something by being unique in its region only. */
const SAYS_ENOUGH = 4;
const WORDS = /[\p{L}\p{N}_]{3,}/gu;

/**
 * The regions of the file between git's identifying matches: first those whose
 * text is unique in the file, then, region by region until none is left, those
 * unique within one. In a region `return (` or `await Promise.all([` is easily
 * unique and says nothing, so there a line needs `SAYS_ENOUGH` words.
 */
const regionsOf = (sides: Sides, git: Alignment, work: Meter): Region[] => {
  const { olds, news } = sides;
  const regions: Region[] = [];
  // Git matched a line that never pairs by its text because its bytes are
  // equal, so it stays where git put it.
  const fixed = olds.flatMap((key, o): Match[] =>
    git[o]! >= 0 && isUnpairable(key) ? [[o, git[o]!]] : [],
  );
  const whole = { oldFrom: 0, oldTo: olds.length, newFrom: 0, newTo: news.length };
  const unique = identifying(sides, whole, work).filter(([o, n]) => git[o] === n);
  const open = gapsOf(
    whole,
    [...fixed, ...unique].toSorted(([a], [b]) => a - b),
  );
  for (let region = open.pop(); region; region = open.pop()) {
    const anchors = identifying(sides, region, work).filter(
      ([o, n]) => git[o] === n && (sides.text(o).match(WORDS)?.length ?? 0) >= SAYS_ENOUGH,
    );
    if (anchors.length === 0) regions.push(region);
    else for (const gap of gapsOf(region, anchors)) open.push(gap);
  }
  return regions;
};

/** `git` with its misaligned regions aligned again, or null when it has none. */
const repaired = (sides: Sides, git: Alignment, work: Meter): Alignment | null => {
  const proposal = new Int32Array(git.length).fill(-1);
  const out = git.slice();
  let changed = false;
  for (const region of regionsOf(sides, git, work)) {
    const { oldFrom, oldTo } = region;
    if (!git.subarray(oldFrom, oldTo).includes(-1)) continue;
    patience(sides, region, proposal, work);
    const gain = keptIn(sides, region, proposal, work) - keptIn(sides, region, git, work);
    if (gain < MIN_GAIN) continue;
    changed = true;
    out.set(proposal.subarray(oldFrom, oldTo), oldFrom);
  }
  return changed ? out : null;
};

/** Whether line `i` is the last of a side that has no final newline. */
const isOpen = (side: SideText, i: number): boolean =>
  i === side.lines.length - 1 && !side.finalNewline;

/** Every row of the file under `partner`, each change block's removals before its additions. */
const unitsUnder = (
  partner: Alignment,
  { same }: Sides,
  before: SideText,
  after: SideText,
): Unit[] => {
  const units: Unit[] = [];
  let removed: Unit[] = [];
  let added: Unit[] = [];
  const flush = () => {
    for (const unit of removed) units.push(unit);
    for (const unit of added) units.push(unit);
    removed = [];
    added = [];
  };
  const unit = (row: DiffLine, unterminated: boolean): Unit => ({
    row,
    marker: unterminated
      ? { type: "meta", oldNumber: null, newNumber: null, text: "No newline at end of file" }
      : null,
  });
  const remove = (o: number) => {
    const text = before.lines[o]!;
    removed.push(unit({ type: "del", oldNumber: o + 1, newNumber: null, text }, isOpen(before, o)));
  };
  const add = (n: number) => {
    const text = after.lines[n]!;
    added.push(unit({ type: "add", oldNumber: null, newNumber: n + 1, text }, isOpen(after, n)));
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
    if (same(o, n)) {
      flush();
      units.push(
        unit({ type: "context", oldNumber: o + 1, newNumber: n + 1, text }, isOpen(after, n)),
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
  const sides: Sides = {
    olds: pairingKeys(before.lines, "all", "old"),
    news: pairingKeys(after.lines, "all", "new"),
    same: (o, n) => before.lines[o] === after.lines[n] && isOpen(before, o) === isOpen(after, n),
    text: (o) => before.lines[o]!,
  };
  const git = alignmentOf(file, before.lines.length);
  const partner = withinBudget(null, (work) => repaired(sides, git, work));
  if (partner === null) return file;
  const whole = { header: "", oldStart: 1, newStart: 1, lines: [] };
  // Git's section label comes from the lines above a hunk, so a hunk that
  // starts where one of git's did keeps that one's.
  const labels = new Map(file.hunks.map((h) => [`${h.oldStart}:${h.newStart}`, h.header]));
  const hunks = recut(whole, unitsUnder(partner, sides, before, after), context).map((hunk) => ({
    ...hunk,
    header: labels.get(`${hunk.oldStart}:${hunk.newStart}`) ?? "",
  }));
  return {
    ...file,
    hunks,
    additions: countRows(hunks, "add"),
    deletions: countRows(hunks, "del"),
  };
};
