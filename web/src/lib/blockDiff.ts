/**
 * Intraline marks for a whole change block: the deleted lines and the added
 * lines git reports between two context runs, diffed as one token stream so
 * text that moved across a line break (a call rewrapped, a paragraph
 * reflowed, an import collapsed onto one line) still matches. Also decides
 * which old line sits beside which new line in split view. Pure and
 * dependency-free: `hunkLayout` (diff.ts) runs it per block, and the diff
 * pane renders the segments as `<mark>` wrappers (see `markRanges.ts`).
 *
 * Everything below reads one model, the block's alignment (`align`): the
 * old and new tokens paired in order, each pair either exact (a match) or a
 * replacement (one token for one token), which keeps the letters the two
 * words share when they share most of them (`value1` → `value2` keeps
 * `value`). What a pair keeps is the one measure of surviving text: it picks
 * between candidate alignments, decides whether the block was rewritten,
 * which lines are plain insertions or deletions, what gets marked (all that
 * is not kept), and which old and new lines share a split row.
 *
 * Steps:
 * 1. Tokenize both sides into words and single non-space characters.
 *    Whitespace is never a token, so line breaks and indentation don't stop
 *    text from matching.
 * 2. Match the token streams with Myers' diff. Where lines repeat a shape,
 *    equal edits can tie; a second diff anchored on lines unique to both
 *    sides wins when it keeps at least as much text (`chooseMatches`).
 * 3. Slide each one-sided change to line up with line breaks, and drop short
 *    matches stranded between changes on one line (diff-match-patch's
 *    semantic cleanup), so a lone `=` or `.` doesn't break a change into
 *    confetti.
 * 4. Mark what the alignment does not keep.
 * 5. Mark whitespace that changed around aligned tokens: spacing inside a
 *    line, the indentation of a line, trailing whitespace. A line break added
 *    or removed is a rewrap and is not marked; the line-level add/del
 *    coloring already shows those lines changed. `WhitespaceMarks` drops the
 *    kinds the reader's whitespace toggle hid.
 * 6. Leave marks off lines that kept nothing when they are plain insertions
 *    or deletions, which the line coloring says on its own: lines at the
 *    block's top or bottom, and every such line of a side that is mostly
 *    new (a few lines replaced by many). A lone new line among kept ones (an
 *    option added while a call is rewrapped) is the change, and is marked.
 *    A fully marked line also loses its syntax colors to the emphasis.
 * 7. Bail out (no marks, positional rows) when little of the block survived:
 *    once most of it is rewritten, inner emphasis is noise.
 *
 * Every step is bounded (the `MAX_` budgets below); blocks past the token
 * diff's budget fall back to pairing lines by similarity and diffing each
 * row's two lines on their own, and past that to positional rows.
 */

export interface Segment {
  /** Start offset, in UTF-16 code units, inclusive. */
  start: number;
  /** End offset, in UTF-16 code units, exclusive. */
  end: number;
}

/** One split-view row: an index into the old lines and one into the new lines; null pads a side. */
export type BlockRow = readonly [number | null, number | null];

/**
 * Which whitespace changes get marks: `all` (the default); `except-trailing`
 * where the reader hid trailing whitespace but kept indentation (files where
 * indentation is syntax); `none` where the reader hid every whitespace change.
 */
export type WhitespaceMarks = "all" | "except-trailing" | "none";

export interface BlockDiffOptions {
  whitespace?: WhitespaceMarks;
}

export interface BlockDiff {
  /** Split-view rows, top to bottom; every line appears in exactly one row. */
  rows: BlockRow[];
  /** Changed segments per old line, as offsets into that line's text. */
  oldMarks: Segment[][];
  /** Changed segments per new line, as offsets into that line's text. */
  newMarks: Segment[][];
}

/**
 * Below this share of the block's surviving text (matched characters over
 * the smaller side's characters, whitespace aside), the block counts as
 * rewritten: no marks, positional rows. 0.4 keeps GitHub's rule of thumb,
 * which drops word emphasis once about three-fifths of a line changed.
 */
const MIN_SURVIVING = 0.4;

/**
 * An old and a new line sit beside each other in split view when the text
 * they share is at least this share of the shorter one.
 */
const MIN_ROW_SHARE = 0.5;

/** Myers gives up past this many token edits, or past this many steps. */
const MAX_EDITS = 1000;
const MAX_DIFF_WORK = 4_000_000;

/**
 * Blocks with more lines than this (both sides together) skip the anchoring
 * pass: it only breaks ties between equal edits, and on a block this large
 * its cost outweighs that.
 */
const MAX_ANCHOR_LINES = 5000;

/** A one-sided change slides at most this many tokens either way, so a long run of repeated tokens can't make sliding quadratic. */
const MAX_SLIDE = 256;

/** The similarity fallback scores every old line against every new line; past this many pairs, rows are positional. */
const MAX_SCORED_PAIRS = 2500;

interface Token {
  text: string;
  line: number;
  /** Offsets within the token's own line. */
  start: number;
  end: number;
}

/** A matched pair of token indices (old, new), or of line indices in the row pairing. */
type Match = readonly [number, number];

/** A candidate row pair: old line, new line, weight. */
type Candidate = readonly [number, number, number];

/** A stretch of whitespace in one line. */
interface Piece {
  line: number;
  start: number;
  text: string;
}

/** Whitespace before a token: within its line, or across a line break. */
type Gap =
  | ({ sameLine: true } & Piece)
  | { sameLine: false; trailing: Piece | null; indent: Piece };

/**
 * Words (letters, digits, `_`) or one non-space code point; whitespace is
 * skipped. With the `u` flag, `\S` matches a whole code point, so an emoji is
 * one token, never half a surrogate pair.
 */
const TOKEN_RE = /[\p{L}\p{N}_]+|\S/gu;

const tokenize = (lines: readonly string[]): Token[] => {
  const tokens: Token[] = [];
  lines.forEach((text, line) => {
    for (const match of text.matchAll(TOKEN_RE)) {
      tokens.push({ text: match[0], line, start: match.index, end: match.index + match[0].length });
    }
  });
  return tokens;
};

const texts = (tokens: readonly Token[]): string[] => tokens.map((token) => token.text);

const totalChars = (tokens: readonly string[]): number =>
  tokens.reduce((sum, token) => sum + token.length, 0);

/**
 * Walks Myers' saved frontiers back from the end, emitting the diagonal
 * (matched) steps. `trace[d]` is the frontier before step `d`, covering
 * diagonals -d-1..d+1 at index `k + d + 1`.
 */
const backtrack = (trace: Int32Array[], n: number, m: number, from: number): Match[] => {
  const out: Match[] = [];
  let x = n;
  let y = m;
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    const frontier = trace[d]!;
    const at = (k: number): number => frontier[k + d + 1]!;
    const k = x - y;
    const prevK = k === -d || (k !== d && at(k - 1) < at(k + 1)) ? k + 1 : k - 1;
    const prevX = at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x -= 1;
      y -= 1;
      out.push([from + x, from + y]);
    }
    if (d > 0) {
      x = prevX;
      y = prevY;
    }
  }
  return out.toReversed();
};

/** Myers' O(ND) diff over `a[from..from+n)` and `b[from..from+m)`; null past the budget. */
const myers = (
  a: readonly string[],
  b: readonly string[],
  from: number,
  n: number,
  m: number,
): Match[] | null => {
  if (n === 0 || m === 0) return [];
  const max = n + m;
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace: Int32Array[] = [];
  for (let d = 0; d <= max; d += 1) {
    if (d > MAX_EDITS || d * max > MAX_DIFF_WORK) return null;
    trace.push(v.slice(offset - d - 1, offset + d + 2));
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[offset + k - 1]! < v[offset + k + 1]!)
          ? v[offset + k + 1]!
          : v[offset + k - 1]! + 1;
      let y = x - k;
      while (x < n && y < m && a[from + x] === b[from + y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) return backtrack(trace, n, m, from);
    }
  }
  return null;
};

/** Matched token index pairs, in order; the shared prefix and suffix match without running Myers over them. */
const matchTokens = (a: readonly string[], b: readonly string[]): Match[] | null => {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (
    suffix < a.length - prefix &&
    suffix < b.length - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  const middle = myers(a, b, prefix, a.length - prefix - suffix, b.length - prefix - suffix);
  if (middle === null) return null;
  const matches: Match[] = [];
  for (let index = 0; index < prefix; index += 1) matches.push([index, index]);
  // Appended one by one: spreading a large middle into push() overflows the call stack.
  for (const match of middle) matches.push(match);
  for (let back = suffix; back > 0; back -= 1) matches.push([a.length - back, b.length - back]);
  return matches;
};

const contiguous = (a: Match, b: Match): boolean => b[0] === a[0] + 1 && b[1] === a[1] + 1;

/**
 * Slides each one-sided change (only insertions, or only deletions, between
 * two matches) to where it lines up best with line breaks. A run whose last
 * token equals the matched token before it can move up one token with the
 * same number of edits (and symmetrically down). Myers picks one of those
 * equal positions arbitrarily, and the wrong one splits an added line from
 * its own first word (`const` matched on the added line instead of on the
 * edited line below it). Score: +1 for starting a line, +1 for ending one;
 * ties keep the position closest to where Myers put it.
 */
const slide = (
  matches: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
): Match[] => {
  const out = matches.map(([o, n]): [number, number] => [o, n]);
  for (let q = 0; q <= out.length; q += 1) {
    const before: Match = q > 0 ? out[q - 1]! : [-1, -1];
    const after: Match = q < out.length ? out[q]! : [oldTokens.length, newTokens.length];
    const deleted = after[0] - before[0] - 1;
    const inserted = after[1] - before[1] - 1;
    if ((deleted === 0) === (inserted === 0)) continue;
    const side = inserted > 0 ? 1 : 0;
    const tokens = side === 1 ? newTokens : oldTokens;
    const start = before[side] + 1;
    const end = after[side];
    const length = end - start;
    const startsLine = (index: number): number =>
      index === 0 || tokens[index - 1]!.line !== tokens[index]!.line ? 1 : 0;
    const endsLine = (index: number): number =>
      index === tokens.length - 1 || tokens[index + 1]!.line !== tokens[index]!.line ? 1 : 0;
    const score = (shift: number): number => startsLine(start + shift) + endsLine(end - 1 + shift);
    let left = 0;
    while (
      left < MAX_SLIDE &&
      q - left - 1 >= 0 &&
      (left === 0 || contiguous(out[q - left - 1]!, out[q - left]!)) &&
      tokens[start - left - 1]!.text === tokens[end - left - 1]!.text
    ) {
      left += 1;
    }
    let right = 0;
    while (
      right < MAX_SLIDE &&
      q + right < out.length &&
      (right === 0 || contiguous(out[q + right - 1]!, out[q + right]!)) &&
      tokens[start + right]!.text === tokens[end + right]!.text
    ) {
      right += 1;
    }
    let best = 0;
    for (let shift = -left; shift <= right; shift += 1) {
      if ((score(shift) - score(best) || Math.abs(best) - Math.abs(shift)) > 0) best = shift;
    }
    for (let u = 1; u <= -best; u += 1) out[q - u]![side] += length;
    for (let u = 0; u < best; u += 1) out[q + u]![side] -= length;
  }
  return out;
};

/** Maximal runs of consecutive matches (both indices step by one), as [start, end) into `matches`. */
const equalRuns = (matches: readonly Match[]): Match[] => {
  if (matches.length === 0) return [];
  const runs: Match[] = [];
  let start = 0;
  for (let index = 1; index <= matches.length; index += 1) {
    const current = matches[index];
    if (current && contiguous(matches[index - 1]!, current)) continue;
    runs.push([start, index]);
    start = index;
  }
  return runs;
};

/** Characters of the tokens in (from, first) on `first`'s line, walking back from it. */
const changedBefore = (tokens: readonly Token[], from: number, first: number): number => {
  let chars = 0;
  for (
    let index = first - 1;
    index > from && tokens[index]!.line === tokens[first]!.line;
    index -= 1
  ) {
    chars += tokens[index]!.text.length;
  }
  return chars;
};

/** Characters of the tokens in (last, to) on `last`'s line, walking on from it. */
const changedAfter = (tokens: readonly Token[], last: number, to: number): number => {
  let chars = 0;
  for (let index = last + 1; index < to && tokens[index]!.line === tokens[last]!.line; index += 1) {
    chars += tokens[index]!.text.length;
  }
  return chars;
};

/**
 * Drops a matched run when it is no longer than the change on each side of
 * it (diff-match-patch's `diff_cleanupSemantic` rule, in visible
 * characters). Only a run within one line can drop, and only changed tokens
 * on that line count as its neighbours: a whole function added on the lines below an edit must not
 * make the edit's closing `);` look stranded. Repeats until nothing more
 * drops: dropping one run merges its neighbours' changes, which can strand
 * the next run.
 */
const cleanup = (
  matches: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
): readonly Match[] => {
  let current = matches;
  for (;;) {
    // A neighbouring replacement that keeps letters is not a change that
    // strands a run (`aa` → `aaa` around a shared `+`).
    const partlyKept = (from: Match, to: Match): boolean => {
      const replacement = replacementAt(from, to, oldTokens, newTokens);
      return replacement !== null && keptChars(replacement, oldTokens) > 0;
    };
    const runs = equalRuns(current);
    let dropped: Match | null = null;
    for (let r = 0; r < runs.length && dropped === null; r += 1) {
      const [start, end] = runs[r]!;
      const first = current[start]!;
      const last = current[end - 1]!;
      // A run that spans a line break is not stranded between changes on one
      // line: the lines it joins really do continue each other.
      if (
        oldTokens[first[0]]!.line !== oldTokens[last[0]]!.line ||
        newTokens[first[1]]!.line !== newTokens[last[1]]!.line
      ) {
        continue;
      }
      const previous: Match = r === 0 ? [-1, -1] : current[runs[r - 1]![1] - 1]!;
      const next: Match =
        r === runs.length - 1 ? [oldTokens.length, newTokens.length] : current[runs[r + 1]![0]]!;
      // A neighbouring word that only partly changed (`aa` → `aaa`) is not a
      // change that strands this run: it keeps most of its letters.
      const before = partlyKept(previous, first)
        ? 0
        : Math.max(
            changedBefore(oldTokens, previous[0], first[0]),
            changedBefore(newTokens, previous[1], first[1]),
          );
      const after = partlyKept(last, next)
        ? 0
        : Math.max(
            changedAfter(oldTokens, last[0], next[0]),
            changedAfter(newTokens, last[1], next[1]),
          );
      if (before === 0 || after === 0) continue;
      let length = 0;
      for (let index = first[0]; index <= last[0]; index += 1)
        length += oldTokens[index]!.text.length;
      if (length <= before && length <= after) dropped = runs[r]!;
    }
    if (dropped === null) return current;
    current = [...current.slice(0, dropped[0]), ...current.slice(dropped[1])];
  }
};

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** Common prefix and suffix lengths of two strings, never splitting a surrogate pair or overlapping. */
const commonAffixes = (a: string, b: string): { prefix: number; suffix: number } => {
  const max = Math.min(a.length, b.length);
  let prefix = 0;
  while (prefix < max && a[prefix] === b[prefix]) prefix += 1;
  if (prefix > 0 && isHighSurrogate(a.charCodeAt(prefix - 1))) prefix -= 1;
  let suffix = 0;
  while (suffix < max - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix])
    suffix += 1;
  if (suffix > 0 && isLowSurrogate(a.charCodeAt(a.length - suffix))) suffix -= 1;
  return { prefix, suffix };
};

/**
 * The letters a one-word-for-one-word replacement keeps: its common prefix
 * and suffix, when those are at least half of the shorter word (`value1` →
 * `value2`, `firstName` → `lastName`); nothing otherwise (`left` → `right`
 * shares only a `t`, and is marked whole).
 */
const keptLetters = (a: string, b: string): { prefix: number; suffix: number } => {
  const affixes = commonAffixes(a, b);
  const shared = affixes.prefix + affixes.suffix;
  return shared > 0 && 2 * shared >= Math.min(a.length, b.length)
    ? affixes
    : { prefix: 0, suffix: 0 };
};

/**
 * One aligned pair of tokens, old index `o` and new index `n`. An exact pair
 * is a match. A replacement is a change of exactly one token on each side;
 * it keeps the letters `keptLetters` finds (`prefix` and `suffix`), which is
 * nothing when the words share too little.
 */
interface Pair {
  o: number;
  n: number;
  exact: boolean;
  prefix: number;
  suffix: number;
}

/**
 * The replacement between two consecutive matches (`from` and `to`, with the
 * block's ends as [-1, -1] and the token counts): one token on each side
 * between them, and the letters the two words keep. Null for any other
 * change. The one place a replacement is recognized and its kept letters
 * decided.
 */
const replacementAt = (
  from: Match,
  to: Match,
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
): Pair | null => {
  if (to[0] - from[0] !== 2 || to[1] - from[1] !== 2) return null;
  const o = from[0] + 1;
  const n = from[1] + 1;
  return { o, n, exact: false, ...keptLetters(oldTokens[o]!.text, newTokens[n]!.text) };
};

/**
 * The block's alignment for a set of matches: every match, plus a
 * replacement for each change of exactly one token on each side, in order on
 * both sides.
 */
const align = (
  matches: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
): Pair[] => {
  const pairs: Pair[] = [];
  for (let b = 0; b <= matches.length; b += 1) {
    const from: Match = b === 0 ? [-1, -1] : matches[b - 1]!;
    const to: Match = b === matches.length ? [oldTokens.length, newTokens.length] : matches[b]!;
    const replacement = replacementAt(from, to, oldTokens, newTokens);
    if (replacement) pairs.push(replacement);
    if (b < matches.length) pairs.push({ o: to[0], n: to[1], exact: true, prefix: 0, suffix: 0 });
  }
  return pairs;
};

/** Characters a pair keeps: all of an exact pair, the shared letters of a replacement. */
const keptChars = (pair: Pair, oldTokens: readonly Token[]): number =>
  pair.exact ? oldTokens[pair.o]!.text.length : pair.prefix + pair.suffix;

/** How much text the alignment of a set of matches keeps, counting only the pairs `counts` accepts. */
const keptText = (
  matches: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  counts: (o: number, n: number) => boolean = () => true,
): number => {
  // Walks the alignment `align` would build, without building it: a block's
  // matches can number in the hundreds of thousands.
  let kept = 0;
  for (let b = 0; b <= matches.length; b += 1) {
    const from: Match = b === 0 ? [-1, -1] : matches[b - 1]!;
    const to: Match = b === matches.length ? [oldTokens.length, newTokens.length] : matches[b]!;
    const replacement = replacementAt(from, to, oldTokens, newTokens);
    if (replacement && counts(replacement.o, replacement.n)) {
      kept += keptChars(replacement, oldTokens);
    }
    if (b < matches.length && counts(to[0], to[1])) kept += oldTokens[to[0]]!.text.length;
  }
  return kept;
};

/** Sorts and merges segments that touch, overlap, or are apart only by whitespace in `text`. */
const mergeSegments = (text: string, segments: readonly Segment[]): Segment[] => {
  const sorted = segments.filter((s) => s.end > s.start).toSorted((a, b) => a.start - b.start);
  const merged: Segment[] = [];
  for (const segment of sorted) {
    const last = merged[merged.length - 1];
    if (last && (segment.start <= last.end || text.slice(last.end, segment.start).trim() === "")) {
      last.end = Math.max(last.end, segment.end);
    } else {
      merged.push({ ...segment });
    }
  }
  return merged;
};

/** Pairs lines by position: row k holds old line k and new line k. */
const positionalRows = (oldCount: number, newCount: number): BlockRow[] =>
  Array.from({ length: Math.max(oldCount, newCount) }, (_, k) => [
    k < oldCount ? k : null,
    k < newCount ? k : null,
  ]);

/**
 * Rows from chosen line pairs (strictly increasing on both sides): each pair
 * shares a row, and the unpaired lines between two pairs share rows by
 * position, so a block with no pairs at all reads as positional rows.
 */
const rowsFromPairs = (pairs: readonly Match[], oldCount: number, newCount: number): BlockRow[] => {
  const rows: BlockRow[] = [];
  let oldNext = 0;
  let newNext = 0;
  for (const [oldLine, newLine] of [...pairs, [oldCount, newCount] as const]) {
    for (const [o, n] of positionalRows(oldLine - oldNext, newLine - newNext)) {
      rows.push([o === null ? null : oldNext + o, n === null ? null : newNext + n]);
    }
    if (oldLine < oldCount && newLine < newCount) rows.push([oldLine, newLine]);
    oldNext = oldLine + 1;
    newNext = newLine + 1;
  }
  return rows;
};

/**
 * The heaviest set of candidate line pairs that keeps both sides in order: a
 * weighted longest increasing chain, O(k log n) with a Fenwick tree over new
 * lines. Candidates arrive sorted by old line, then new line; one old line's
 * candidates are all scored before any of them enters the tree, so a chain
 * never uses the same old line twice.
 */
const heaviestChain = (candidates: readonly Candidate[], newCount: number): Match[] => {
  // treeBest[i] / treeAt[i]: the heaviest chain (and its last candidate)
  // ending on a new line in the Fenwick range that i covers (1-based).
  const treeBest = new Float64Array(newCount + 1);
  const treeAt = new Int32Array(newCount + 1).fill(-1);
  const best = new Float64Array(candidates.length);
  const previous = new Int32Array(candidates.length).fill(-1);
  let top = -1;
  let start = 0;
  while (start < candidates.length) {
    let end = start;
    while (end < candidates.length && candidates[end]![0] === candidates[start]![0]) end += 1;
    for (let k = start; k < end; k += 1) {
      const [, newLine, weight] = candidates[k]!;
      // The heaviest chain ending on a new line before `newLine`.
      let before = 0;
      let at = -1;
      for (let i = newLine; i > 0; i -= i & -i) {
        if (treeBest[i]! > before) {
          before = treeBest[i]!;
          at = treeAt[i]!;
        }
      }
      const score = before + weight;
      best[k] = score;
      previous[k] = at;
      if (top < 0 || score > best[top]!) top = k;
    }
    for (let k = start; k < end; k += 1) {
      const score = best[k]!;
      for (let i = candidates[k]![1] + 1; i <= newCount; i += i & -i) {
        if (score > treeBest[i]!) {
          treeBest[i] = score;
          treeAt[i] = k;
        }
      }
    }
    start = end;
  }
  const chain: Match[] = [];
  for (let k = top; k >= 0; k = previous[k]!) {
    const [oldLine, newLine] = candidates[k]!;
    chain.push([oldLine, newLine]);
  }
  return chain.toReversed();
};

/**
 * Each line's anchor keys: its whole text (tokens only, so indentation and
 * spacing don't count), and its declaration head, the tokens up to the first
 * `=`, `:` or `(` when that falls within the first four and follows a word
 * (`const a =`, `name :`, `def run (`). Null where a line has no such key.
 */
const lineKeys = (
  tokens: readonly Token[],
  lineCount: number,
): { whole: Array<string | null>; head: Array<string | null> } => {
  const words: string[][] = Array.from({ length: lineCount }, () => []);
  for (const token of tokens) words[token.line]!.push(token.text);
  const whole = words.map((line) => (line.length > 0 ? line.join(" ") : null));
  const head = words.map((line) => {
    for (let index = 1; index < Math.min(line.length, 4); index += 1) {
      const text = line[index]!;
      if (text === "=" || text === ":" || text === "(") {
        return /^[\p{L}\p{N}_]/u.test(line[index - 1]!) ? line.slice(0, index + 1).join(" ") : null;
      }
    }
    return null;
  });
  return { whole, head };
};

/** Keys that occur exactly once in `keys`. */
const uniqueKeys = (keys: ReadonlyArray<string | null>): Map<string, number> => {
  const seen = new Map<string, number>();
  keys.forEach((key, line) => {
    if (key !== null) seen.set(key, seen.has(key) ? -1 : line);
  });
  for (const [key, line] of seen) if (line < 0) seen.delete(key);
  return seen;
};

/**
 * Line pairs to anchor the token diff on, in order on both sides: lines
 * whose whole text, or whose declaration head, occurs exactly once on each
 * side (patience diff's idea, applied to lines that did change).
 */
const anchorLines = (
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  oldCount: number,
  newCount: number,
): Match[] => {
  const oldKeys = lineKeys(oldTokens, oldCount);
  const newKeys = lineKeys(newTokens, newCount);
  const candidates: Candidate[] = [];
  const add = (oldUnique: Map<string, number>, newUnique: Map<string, number>, weight: number) => {
    for (const [key, oldLine] of oldUnique) {
      const newLine = newUnique.get(key);
      if (newLine !== undefined) candidates.push([oldLine, newLine, weight]);
    }
  };
  add(uniqueKeys(oldKeys.whole), uniqueKeys(newKeys.whole), 2);
  add(uniqueKeys(oldKeys.head), uniqueKeys(newKeys.head), 1);
  candidates.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  return heaviestChain(candidates, newCount);
};

/** The index of each line's first token, and of the end, per side. */
const lineStarts = (tokens: readonly Token[], lineCount: number): Int32Array => {
  const starts = new Int32Array(lineCount + 1);
  let index = 0;
  for (let line = 0; line <= lineCount; line += 1) {
    while (index < tokens.length && tokens[index]!.line < line) index += 1;
    starts[line] = index;
  }
  return starts;
};

/**
 * The token diff run piecewise between anchored line pairs: each anchored
 * pair's lines only match each other, and the lines between two anchors only
 * match each other. Null when there are no anchors, when `plain` already
 * keeps every match inside its piece (the pieces would find the same), or
 * when a piece is past the budget.
 */
const anchoredMatches = (
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  oldCount: number,
  newCount: number,
  plain: readonly Match[],
): Match[] | null => {
  if (oldCount + newCount > MAX_ANCHOR_LINES) return null;
  const anchors = anchorLines(oldTokens, newTokens, oldCount, newCount);
  if (anchors.length === 0) return null;
  // Piece numbers per line: the gap before anchor k is 2k, anchor k is 2k + 1.
  const oldPiece = new Int32Array(oldCount);
  const newPiece = new Int32Array(newCount);
  let oldAt = 0;
  let newAt = 0;
  anchors.forEach(([o, n], k) => {
    while (oldAt < o) oldPiece[oldAt++] = 2 * k;
    while (newAt < n) newPiece[newAt++] = 2 * k;
    oldPiece[oldAt++] = 2 * k + 1;
    newPiece[newAt++] = 2 * k + 1;
  });
  while (oldAt < oldCount) oldPiece[oldAt++] = 2 * anchors.length;
  while (newAt < newCount) newPiece[newAt++] = 2 * anchors.length;
  if (plain.every(([o, n]) => oldPiece[oldTokens[o]!.line] === newPiece[newTokens[n]!.line])) {
    return null;
  }
  const oldStarts = lineStarts(oldTokens, oldCount);
  const newStarts = lineStarts(newTokens, newCount);
  const oldTexts = texts(oldTokens);
  const newTexts = texts(newTokens);
  const out: Match[] = [];
  const piece = (oldFrom: number, oldTo: number, newFrom: number, newTo: number): boolean => {
    const o = oldStarts[oldFrom]!;
    const n = newStarts[newFrom]!;
    const matches = matchTokens(
      oldTexts.slice(o, oldStarts[oldTo]),
      newTexts.slice(n, newStarts[newTo]),
    );
    if (matches === null) return false;
    for (const [a, b] of matches) out.push([o + a, n + b]);
    return true;
  };
  let oldNext = 0;
  let newNext = 0;
  for (const [oldLine, newLine] of anchors) {
    if (!piece(oldNext, oldLine, newNext, newLine)) return null;
    if (!piece(oldLine, oldLine + 1, newLine, newLine + 1)) return null;
    oldNext = oldLine + 1;
    newNext = newLine + 1;
  }
  return piece(oldNext, oldCount, newNext, newCount) ? out : null;
};

const noMarks = (count: number): Segment[][] => Array.from({ length: count }, () => []);

/** One yes/no flag per index, all no. */
const flags = (count: number): Uint8Array => new Uint8Array(count);

/** Characters of tokens per line. */
const lineChars = (tokens: readonly Token[], count: number): number[] => {
  const chars = Array.from({ length: count }, () => 0);
  for (const token of tokens) chars[token.line] = (chars[token.line] ?? 0) + token.text.length;
  return chars;
};

/** Characters on the lines that are not edge lines. */
const coreChars = (chars: readonly number[], edge: Uint8Array): number =>
  chars.reduce((sum, count, line) => (edge[line] ? sum : sum + count), 0);

/**
 * Lines at the top or bottom of one side that have tokens but kept none
 * (token-less lines are passed over, never edge lines themselves).
 */
const edgeLines = (tokens: readonly Token[], kept: Uint8Array, count: number): Uint8Array => {
  const hasToken = flags(count);
  const hasMatch = flags(count);
  tokens.forEach((token, index) => {
    hasToken[token.line] = 1;
    if (kept[index]) hasMatch[token.line] = 1;
  });
  const edge = flags(count);
  for (let line = 0; line < count && !hasMatch[line]; line += 1) edge[line] = hasToken[line]!;
  for (let line = count - 1; line >= 0 && !hasMatch[line]; line -= 1) edge[line] = hasToken[line]!;
  return edge;
};

/**
 * The lines of one side left unmarked: its edge lines, and, when most of the
 * rest of the side's text is on lines that kept nothing, every such line.
 * Edge lines are left out of that share (like the rewritten-block measure),
 * so a long comment added at the end doesn't hide a change mid-block.
 */
const plainLines = (
  tokens: readonly Token[],
  kept: Uint8Array,
  count: number,
  edge: Uint8Array,
): Uint8Array => {
  const hasMatch = flags(count);
  tokens.forEach((token, index) => {
    if (kept[index]) hasMatch[token.line] = 1;
  });
  let keptLineChars = 0;
  let unkeptLineChars = 0;
  for (const token of tokens) {
    if (edge[token.line]) continue;
    if (hasMatch[token.line]) keptLineChars += token.text.length;
    else unkeptLineChars += token.text.length;
  }
  if (unkeptLineChars <= keptLineChars) return edge;
  const plain = Uint8Array.from(edge);
  for (const token of tokens) if (!hasMatch[token.line]) plain[token.line] = 1;
  return plain;
};

const gapBefore = (lines: readonly string[], tokens: readonly Token[], index: number): Gap => {
  const token = tokens[index]!;
  const previous = index > 0 ? tokens[index - 1]! : null;
  if (previous && previous.line === token.line) {
    return {
      sameLine: true,
      line: token.line,
      start: previous.end,
      text: lines[token.line]!.slice(previous.end, token.start),
    };
  }
  return {
    sameLine: false,
    trailing: previous
      ? {
          line: previous.line,
          start: previous.end,
          text: lines[previous.line]!.slice(previous.end),
        }
      : null,
    indent: { line: token.line, start: 0, text: lines[token.line]!.slice(0, token.start) },
  };
};

/** Marks a token, less the letters it keeps at either end. */
const markToken = (into: Segment[][], token: Token, prefix = 0, suffix = 0): void => {
  into[token.line]!.push({ start: token.start + prefix, end: token.end - suffix });
};

/** Which kind of whitespace a piece is (see `whitespacePieces`). */
type PieceKind = "inline" | "indent" | "trailing";

/**
 * The whitespace around aligned tokens, old piece beside new: spacing inside
 * a line between two tokens aligned to each other, the indentation of a line
 * that starts with an aligned token on both sides, and the trailing
 * whitespace after aligned tokens that end a line on both sides. A gap where
 * one side breaks the line and the other does not is a rewrap and yields
 * nothing.
 */
function* whitespacePieces(
  pairs: readonly Pair[],
  oldLines: readonly string[],
  newLines: readonly string[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
): Generator<{ kind: PieceKind; old: Piece; new: Piece }> {
  for (let index = 0; index < pairs.length; index += 1) {
    const { o, n } = pairs[index]!;
    const previous = index > 0 ? pairs[index - 1]! : null;
    const adjacent = previous ? contiguous([previous.o, previous.n], [o, n]) : o === 0 && n === 0;
    const oldGap = gapBefore(oldLines, oldTokens, o);
    const newGap = gapBefore(newLines, newTokens, n);
    if (oldGap.sameLine && newGap.sameLine) {
      if (adjacent) yield { kind: "inline", old: oldGap, new: newGap };
    } else if (!oldGap.sameLine && !newGap.sameLine) {
      yield { kind: "indent", old: oldGap.indent, new: newGap.indent };
      if (adjacent && oldGap.trailing && newGap.trailing) {
        yield { kind: "trailing", old: oldGap.trailing, new: newGap.trailing };
      }
    }
  }
  const last = pairs[pairs.length - 1];
  if (last && last.o === oldTokens.length - 1 && last.n === newTokens.length - 1) {
    const oldLast = oldTokens[last.o]!;
    const newLast = newTokens[last.n]!;
    yield {
      kind: "trailing",
      old: {
        line: oldLast.line,
        start: oldLast.end,
        text: oldLines[oldLast.line]!.slice(oldLast.end),
      },
      new: {
        line: newLast.line,
        start: newLast.end,
        text: newLines[newLast.line]!.slice(newLast.end),
      },
    };
  }
}

/** The whitespace kinds each `WhitespaceMarks` setting marks. */
const MARKED_KINDS: Record<WhitespaceMarks, ReadonlySet<PieceKind>> = {
  all: new Set(["inline", "indent", "trailing"]),
  "except-trailing": new Set(["inline", "indent"]),
  none: new Set(),
};

/**
 * Picks the matches to align: Myers' own, or the anchored diff's when it
 * keeps at least as much text, both after sliding. Anchors only break ties:
 * equal edits can pair a line with the wrong look-alike (`const a = x` with
 * an inserted `const z = x` rather than its own `const a = xx`), and
 * anchoring on the unique `const a =` picks the right one; a rewrap loses
 * kept text to anchoring (the text that moved to the next line), so there
 * Myers' stands.
 */
const chooseMatches = (
  plain: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  oldCount: number,
  newCount: number,
): Match[] => {
  const slidPlain = slide(plain, oldTokens, newTokens);
  const anchored = anchoredMatches(oldTokens, newTokens, oldCount, newCount, plain);
  if (anchored === null) return slidPlain;
  const slidAnchored = slide(anchored, oldTokens, newTokens);
  const kept = (matches: readonly Match[]): number => keptText(matches, oldTokens, newTokens);
  return kept(slidAnchored) >= kept(slidPlain) ? slidAnchored : slidPlain;
};

/** The whole-block diff: rows for split view and marks for each line (see the module comment). */
export const diffBlock = (
  oldLines: readonly string[],
  newLines: readonly string[],
  { whitespace = "all" }: BlockDiffOptions = {},
): BlockDiff => {
  const oldTokens = tokenize(oldLines);
  const newTokens = tokenize(newLines);
  const plain = matchTokens(texts(oldTokens), texts(newTokens));
  if (plain === null) return fallbackDiff(oldLines, newLines, whitespace);
  const raw = chooseMatches(plain, oldTokens, newTokens, oldLines.length, newLines.length);
  const pairs = align(
    slide(cleanup(raw, oldTokens, newTokens), oldTokens, newTokens),
    oldTokens,
    newTokens,
  );

  // Lines at the edges that kept nothing, and the rewritten-block bail-out.
  // Surviving text is measured on the alignment from BEFORE cleanup:
  // cleanup is about what reads well, not how similar the block is, so
  // dropping a stranded run must not by itself tip a block into "rewritten".
  const oldKept = flags(oldTokens.length);
  const newKept = flags(newTokens.length);
  for (const pair of pairs) {
    if (keptChars(pair, oldTokens) === 0) continue;
    oldKept[pair.o] = 1;
    newKept[pair.n] = 1;
  }
  const oldEdge = edgeLines(oldTokens, oldKept, oldLines.length);
  const newEdge = edgeLines(newTokens, newKept, newLines.length);
  const oldChars = lineChars(oldTokens, oldLines.length);
  const newChars = lineChars(newTokens, newLines.length);
  const smallerCore = Math.min(coreChars(oldChars, oldEdge), coreChars(newChars, newEdge));
  const surviving = keptText(
    raw,
    oldTokens,
    newTokens,
    (o, n) => !oldEdge[oldTokens[o]!.line] && !newEdge[newTokens[n]!.line],
  );
  if (smallerCore === 0 || surviving / smallerCore < MIN_SURVIVING) {
    return {
      rows: positionalRows(oldLines.length, newLines.length),
      oldMarks: noMarks(oldLines.length),
      newMarks: noMarks(newLines.length),
    };
  }

  // Marks: every token the alignment does not keep, whole, except the
  // differing letters of a replacement that kept some.
  const oldSegments = noMarks(oldLines.length);
  const newSegments = noMarks(newLines.length);
  const oldAligned = flags(oldTokens.length);
  const newAligned = flags(newTokens.length);
  for (const pair of pairs) {
    oldAligned[pair.o] = 1;
    newAligned[pair.n] = 1;
    if (pair.exact) continue;
    markToken(oldSegments, oldTokens[pair.o]!, pair.prefix, pair.suffix);
    markToken(newSegments, newTokens[pair.n]!, pair.prefix, pair.suffix);
  }
  oldTokens.forEach((token, index) => {
    if (!oldAligned[index]) markToken(oldSegments, token);
  });
  newTokens.forEach((token, index) => {
    if (!newAligned[index]) markToken(newSegments, token);
  });

  // Whitespace that changed, of the kinds the reader did not hide.
  const kinds = MARKED_KINDS[whitespace];
  const pieces =
    kinds.size > 0 ? whitespacePieces(pairs, oldLines, newLines, oldTokens, newTokens) : [];
  for (const piece of pieces) {
    if (!kinds.has(piece.kind) || piece.old.text === piece.new.text) continue;
    const { prefix, suffix } = commonAffixes(piece.old.text, piece.new.text);
    const { old: a, new: b } = piece;
    oldSegments[a.line]!.push({ start: a.start + prefix, end: a.start + a.text.length - suffix });
    newSegments[b.line]!.push({ start: b.start + prefix, end: b.start + b.text.length - suffix });
  }

  // Rows: an old and a new line share a row when the text they keep between
  // them is enough of the shorter one.
  const shared = new Map<number, number>();
  for (const pair of pairs) {
    const chars = keptChars(pair, oldTokens);
    if (chars === 0) continue;
    const key = oldTokens[pair.o]!.line * newLines.length + newTokens[pair.n]!.line;
    shared.set(key, (shared.get(key) ?? 0) + chars);
  }
  const candidates: Candidate[] = [];
  for (const [key, weight] of shared) {
    const oldLine = Math.floor(key / newLines.length);
    const newLine = key % newLines.length;
    if (weight >= MIN_ROW_SHARE * Math.min(oldChars[oldLine]!, newChars[newLine]!)) {
      candidates.push([oldLine, newLine, weight]);
    }
  }
  candidates.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const finish = (
    lines: readonly string[],
    segments: Segment[][],
    unmarked: Uint8Array,
  ): Segment[][] =>
    segments.map((line, index) => (unmarked[index] ? [] : mergeSegments(lines[index]!, line)));
  return {
    rows: rowsFromPairs(
      heaviestChain(candidates, newLines.length),
      oldLines.length,
      newLines.length,
    ),
    oldMarks: finish(
      oldLines,
      oldSegments,
      plainLines(oldTokens, oldKept, oldLines.length, oldEdge),
    ),
    newMarks: finish(
      newLines,
      newSegments,
      plainLines(newTokens, newKept, newLines.length, newEdge),
    ),
  };
};

/**
 * Blocks past the token diff's budget: pair lines by how much text each
 * pair shares (when there are few enough pairs to score), and diff each
 * row's two lines on their own.
 */
const fallbackDiff = (
  oldLines: readonly string[],
  newLines: readonly string[],
  whitespace: WhitespaceMarks,
): BlockDiff => {
  let rows = positionalRows(oldLines.length, newLines.length);
  // One line each and still past the budget: nothing smaller to diff.
  if (oldLines.length <= 1 && newLines.length <= 1) {
    return { rows, oldMarks: noMarks(oldLines.length), newMarks: noMarks(newLines.length) };
  }
  if (oldLines.length * newLines.length <= MAX_SCORED_PAIRS) {
    const oldTexts = oldLines.map((text) => texts(tokenize([text])));
    const newTexts = newLines.map((text) => texts(tokenize([text])));
    const candidates: Candidate[] = [];
    oldTexts.forEach((oldTokens, oldLine) => {
      newTexts.forEach((newTokens, newLine) => {
        const matches = matchTokens(oldTokens, newTokens);
        if (!matches) return;
        const common = matches.reduce((sum, [o]) => sum + oldTokens[o]!.length, 0);
        const score = (2 * common) / Math.max(1, totalChars(oldTokens) + totalChars(newTokens));
        if (score >= MIN_ROW_SHARE) candidates.push([oldLine, newLine, score]);
      });
    });
    rows = rowsFromPairs(
      heaviestChain(candidates, newLines.length),
      oldLines.length,
      newLines.length,
    );
  }
  const oldMarks = noMarks(oldLines.length);
  const newMarks = noMarks(newLines.length);
  for (const [o, n] of rows) {
    if (o === null || n === null) continue;
    const pair = diffBlock([oldLines[o]!], [newLines[n]!], { whitespace });
    oldMarks[o] = pair.oldMarks[0]!;
    newMarks[n] = pair.newMarks[0]!;
  }
  return { rows, oldMarks, newMarks };
};
