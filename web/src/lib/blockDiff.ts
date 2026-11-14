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
 * old and new whole-word/symbol tokens paired in order, each pair either
 * exact (a token match) or a partial-word replacement (`word`, the character
 * slices within each word that changed after matching shared affixes or
 * `camelCase` / `PascalCase` / `snake_case` subwords). What a pair keeps is
 * the one measure of surviving structure: it picks between candidate
 * alignments, decides whether the block was rewritten, which lines are plain
 * insertions or deletions, what gets marked (all that is not kept), and which
 * old and new lines share a split row.
 *
 * Steps:
 * 1. Tokenize both sides into whole words (`[\p{L}\p{N}_]+`) and single
 *    non-space characters, capping each word's structural weight at
 *    `MAX_WORD_WEIGHT` so replacing one long identifier or string literal
 *    weighs the same as replacing a short one. Whitespace is never a token,
 *    so line breaks and indentation don't stop text from matching.
 * 2. Match the token streams with Myers' diff. Where lines repeat a shape,
 *    equal edits can tie; a second diff anchored on lines unique to both
 *    sides wins when it keeps at least as much text (`chooseMatches`).
 * 3. Slide each one-sided change to line boundaries (and within a line, to
 *    merge adjacent edit gaps), and drop short runs stranded between changes
 *    on one line via a linear stack pass (diff-match-patch's semantic cleanup).
 * 4. Build `align`: exact token matches plus memoized subword/affix `Pair`s
 *    inside unaligned gaps (`compareWords`). Mark what `align` does not keep.
 * 5. Mark whitespace that changed around aligned tokens and leading
 *    indentation on paired non-rewrapped rows, filtered by `WhitespaceMarks`.
 * 6. Leave marks off lines that kept nothing when they are plain insertions
 *    or deletions, and off lines where both sides changed almost everything
 *    around a tiny coincidental match (`/parser@5.2.6:` vs a long comment).
 * 7. Bail out (no marks, positional rows) when too little structural weight
 *    survived (counting aligned line-edge brackets whose partner lies outside
 *    the change block, such as a trailing `(` or `{` whose body sits on
 *    unchanged context lines).
 *
 * Every step is bounded (the `MAX_` budgets below); blocks past the token
 * diff's budget pair lines in O(N + M) per pair by token-multiset overlap and
 * diff paired rows within a total token budget, falling back to positional rows.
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
 * Below this share of the smaller side's non-edge structural weight, the
 * block counts as rewritten: no marks, positional rows.
 */
const MIN_SURVIVING = 0.4;

/**
 * Minimum share a line must keep when its matched counterpart on the other
 * side also changed (so a single coincidental word or `}` cannot mark a long
 * unrelated line, while `"return ok;"` growing into a long conjunction still
 * marks the appended clause because `"return ok;"` survived whole).
 */
const MIN_MUTUAL_LINE_SURVIVING = 0.15;

/**
 * An old and a new line sit beside each other in split view when the
 * structural weight they share is at least this share of the shorter one.
 */
const MIN_ROW_SHARE = 0.5;

/**
 * Cap on one word's structural weight: punctuation weighs 1 while every word
 * of >=4 characters weighs 4, so replacing one 30-char identifier or string
 * literal does not drown out its surrounding statement.
 */
const MAX_WORD_WEIGHT = 4;

/**
 * Shared weight added to both numerator and line denominators when an aligned
 * line-edge bracket (`(`, `{`, `[` at line end, or `)`, `}`, `]` at line start)
 * has no matching partner inside the change block on either side — representing
 * the unchanged body outside the block.
 */
const CONTINUATION_WEIGHT = 5;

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

/** Total token budget across per-row diffs in `fallbackDiff` so huge lockfile/minified blocks never stall. */
const MAX_FALLBACK_DIFF_TOKENS = 20_000;

/** Words past this length (base64, hashes, minified blobs) skip subword splitting and only check O(N) affixes. */
const MAX_SUBWORD_WORD_LENGTH = 128;

/** Unaligned gaps with at most this many token pairs on one line search for a shared subword word-pair (`gracefulCleanup` ↔ `onCleanup`). */
const MAX_GAP_WORD_PAIRS = 36;

interface Token {
  text: string;
  line: number;
  /** Offsets within the token's own line. */
  start: number;
  end: number;
  /** Structural weight (`Math.min(text.length, MAX_WORD_WEIGHT)` for words, `1` for symbols). */
  weight: number;
  /** True for word tokens (`[\p{L}\p{N}_]+`), false for single-symbol tokens. */
  isWord: boolean;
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
 * Whole words (letters, digits, `_`) or one non-space code point; whitespace
 * is skipped. With the `u` flag, `\S` matches a whole code point, so an emoji
 * is one token, never half a surrogate pair.
 */
const TOKEN_RE = /([\p{L}\p{N}_]+)|\S/gu;

/**
 * Subwords within a single word token: uppercase acronyms before a capitalized
 * word (`DOM` in `DOMParser`), capitalized or lowercase words with optional
 * trailing digits (`User`, `get`, `v2`), all-caps/digit runs (`MAX`, `UTF8`),
 * other letter/digit runs, or `_`.
 */
const SUBWORD_RE = /(\p{Lu}+(?=\p{Lu}\p{Ll})|\p{Lu}?\p{Ll}+\p{N}*|\p{Lu}+\p{N}*|[\p{L}\p{N}]+)|_/gu;

const tokenize = (lines: readonly string[]): Token[] => {
  const tokens: Token[] = [];
  lines.forEach((text, line) => {
    for (const match of text.matchAll(TOKEN_RE)) {
      const raw = match[0];
      const isWord = match[1] !== undefined;
      tokens.push({
        text: raw,
        line,
        start: match.index,
        end: match.index + raw.length,
        weight: isWord ? Math.min(raw.length, MAX_WORD_WEIGHT) : 1,
        isWord,
      });
    }
  });
  return tokens;
};

const texts = (tokens: readonly Token[]): string[] => tokens.map((token) => token.text);

const totalWeight = (tokens: readonly Token[]): number =>
  tokens.reduce((sum, token) => sum + token.weight, 0);

const matchingOpen = (closer: string): string | null => {
  if (closer === ")") return "(";
  if (closer === "}") return "{";
  if (closer === "]") return "[";
  return null;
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

const openBracketSlot = (text: string): number => {
  if (text === "(") return 0;
  if (text === "{") return 1;
  if (text === "[") return 2;
  return -1;
};

/**
 * Flags line-edge continuation brackets on non-edge lines whose matching
 * partner lies outside this change block: an unclosed `(`, `{`, `[` at the end
 * of a line, or an unmatched `)`, `}`, `]` at the start of a line. Open-bracket
 * counts keep the backward scan strictly O(N) even on thousands of mismatched
 * brackets, and restricting to line edges keeps stray brackets inside mid-line
 * strings or regexes from masquerading as block continuations.
 */
const continuationBrackets = (
  tokens: readonly Token[],
  lineCount: number,
  edge: Uint8Array,
): Uint8Array => {
  const starts = lineStarts(tokens, lineCount);
  const unmatched = new Uint8Array(tokens.length);
  const stack: number[] = [];
  const openCounts = [0, 0, 0];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (edge[token.line]) continue;
    const text = token.text;
    const slot = openBracketSlot(text);
    if (slot >= 0) {
      stack.push(i);
      openCounts[slot]! += 1;
      continue;
    }
    const expected = matchingOpen(text);
    if (expected === null) continue;
    const expectedSlot = openBracketSlot(expected);
    let found = -1;
    if (openCounts[expectedSlot]! > 0) {
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (tokens[stack[s]!]!.text === expected) {
          found = s;
          break;
        }
      }
    }
    if (found >= 0) {
      for (let s = found; s < stack.length; s += 1) {
        const idx = stack[s]!;
        openCounts[openBracketSlot(tokens[idx]!.text)]! -= 1;
        if (s > found && idx === starts[tokens[idx]!.line + 1]! - 1) unmatched[idx] = 1;
      }
      stack.length = found;
    } else if (i === starts[token.line]!) {
      unmatched[i] = 1;
    }
  }
  for (const idx of stack) {
    if (idx === starts[tokens[idx]!.line + 1]! - 1) unmatched[idx] = 1;
  }
  return unmatched;
};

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
 * two matches) to where it lines up best with line breaks — or within the
 * same line, merges with an adjacent same-line edit gap (`onCleanup('db', () =>`
 * vs `gracefulCleanup = () =>` keeps `() =>` whole without disturbing
 * multi-line insertions or deletions). Score: +4 for starting a line, +4 for
 * ending one, +1 for merging into an adjacent same-line edit gap; ties keep
 * the position closest to where Myers put it.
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
    const sameLineGapBefore = (matchIdx: number): boolean => {
      const m = out[matchIdx]!;
      const prevO = matchIdx > 0 ? out[matchIdx - 1]![0] : -1;
      const prevN = matchIdx > 0 ? out[matchIdx - 1]![1] : -1;
      const oLine = oldTokens[m[0]]!.line;
      const nLine = newTokens[m[1]]!.line;
      return (
        (m[0] <= prevO + 1 || oldTokens[prevO + 1]!.line === oLine) &&
        (m[1] <= prevN + 1 || newTokens[prevN + 1]!.line === nLine)
      );
    };
    const sameLineGapAfter = (matchIdx: number): boolean => {
      const m = out[matchIdx]!;
      const nextO = matchIdx + 1 < out.length ? out[matchIdx + 1]![0] : oldTokens.length;
      const nextN = matchIdx + 1 < out.length ? out[matchIdx + 1]![1] : newTokens.length;
      const oLine = oldTokens[m[0]]!.line;
      const nLine = newTokens[m[1]]!.line;
      return (
        (nextO <= m[0] + 1 || oldTokens[nextO - 1]!.line === oLine) &&
        (nextN <= m[1] + 1 || newTokens[nextN - 1]!.line === nLine)
      );
    };
    const leftMerges =
      left > 0 &&
      tokens[start - left]!.line === tokens[end - 1]!.line &&
      sameLineGapBefore(q - left) &&
      (q - left === 0
        ? out[0]![0] > 0 || out[0]![1] > 0
        : !contiguous(out[q - left - 1]!, out[q - left]!));
    const rightMerges =
      right > 0 &&
      tokens[start]!.line === tokens[end - 1 + right]!.line &&
      sameLineGapAfter(q + right - 1) &&
      (q + right === out.length
        ? out[out.length - 1]![0] < oldTokens.length - 1 ||
          out[out.length - 1]![1] < newTokens.length - 1
        : !contiguous(out[q + right - 1]!, out[q + right]!));
    const mergesGap = (shift: number): number =>
      (shift === -left && leftMerges) || (shift === right && rightMerges) ? 1 : 0;
    const score = (shift: number): number =>
      4 * (startsLine(start + shift) + endsLine(end - 1 + shift)) + mergesGap(shift);
    let best = 0;
    for (let shift = -left; shift <= right; shift += 1) {
      if ((score(shift) - score(best) || Math.abs(best) - Math.abs(shift)) > 0) best = shift;
    }
    for (let u = 1; u <= -best; u += 1) out[q - u]![side] += length;
    for (let u = 0; u < best; u += 1) out[q + u]![side] -= length;
  }
  return out;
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

interface Subword {
  text: string;
  start: number;
  end: number;
  alnum: boolean;
}

const needsSubwords = (word: string): boolean => {
  if (word.length <= 1 || word.length > MAX_SUBWORD_WORD_LENGTH) return false;
  for (let i = 0; i < word.length; i += 1) {
    const code = word.charCodeAt(i);
    if (code === 95 || code > 127 || (code >= 65 && code <= 90) || (code >= 48 && code <= 57)) {
      return true;
    }
  }
  return false;
};

const splitSubwords = (word: string): Subword[] => {
  const out: Subword[] = [];
  for (const match of word.matchAll(SUBWORD_RE)) {
    const text = match[0];
    out.push({
      text,
      start: match.index,
      end: match.index + text.length,
      alnum: match[1] !== undefined,
    });
  }
  return out;
};

/** Changed segments of `word` complementing `kept` subword ranges. */
const invertKept = (wordLength: number, kept: readonly Segment[]): Segment[] => {
  const changed: Segment[] = [];
  let cursor = 0;
  for (const { start, end } of kept) {
    if (start > cursor) changed.push({ start: cursor, end: start });
    cursor = Math.max(cursor, end);
  }
  if (cursor < wordLength) changed.push({ start: cursor, end: wordLength });
  return changed;
};

interface WordComparison {
  keptChars: number;
  /** Changed offsets within `oldWord` (relative to `0..oldWord.length`). */
  oldChanged: Segment[];
  /** Changed offsets within `newWord` (relative to `0..newWord.length`). */
  newChanged: Segment[];
}

/**
 * Compares two replaced whole words (`oldWord` vs `newWord`):
 * 1. When both words split into `camelCase` / `PascalCase` / `snake_case`
 *    subwords (`<= MAX_SUBWORD_WORD_LENGTH`), tries subword Myers first so
 *    edits respect subword boundaries (`firstUserAccount` → `nextUserAccount`
 *    marks `[first]`/`[next]` without stealing `t`), requiring a >=5-char
 *    subword, a >=4-char subword covering >=1/5 of the longer word (blocking
 *    random 1-char hash collisions in `sha512` strings), or >=1/3 of a <=16-char
 *    word in >=2-char subwords (`userId` → `orderId`), and keeping `_` only
 *    right beside a matched alphanumeric subword.
 * 2. Falls back to character `commonAffixes` when they cover at least half of
 *    the shorter word (`value1` → `value2`, `firstName` → `lastName`,
 *    `results` → `orderedResults`, `foobar` → `foo_bar`, `v2beta1` → `v2beta1_test`).
 */
const compareWords = (oldWord: string, newWord: string): WordComparison => {
  const minLen = Math.min(oldWord.length, newWord.length);
  const maxLen = Math.max(oldWord.length, newWord.length);

  if (needsSubwords(oldWord) && needsSubwords(newWord)) {
    const oldSubs = splitSubwords(oldWord);
    const newSubs = splitSubwords(newWord);
    if (oldSubs.length > 1 && newSubs.length > 1) {
      const rawMatches = matchTokens(
        oldSubs.map((s) => s.text),
        newSubs.map((s) => s.text),
      );
      if (rawMatches && rawMatches.length > 0) {
        const alnumPair = new Uint8Array(rawMatches.length);
        rawMatches.forEach(([o, n], idx) => {
          if (oldSubs[o]!.alnum && newSubs[n]!.alnum && oldSubs[o]!.text.length >= 2) {
            alnumPair[idx] = 1;
          }
        });
        const filtered = rawMatches.filter(([o, n], idx) => {
          if (alnumPair[idx]) return true;
          if (oldSubs[o]!.alnum) return false;
          const prevAdj =
            idx > 0 &&
            alnumPair[idx - 1] &&
            rawMatches[idx - 1]![0] === o - 1 &&
            rawMatches[idx - 1]![1] === n - 1;
          const nextAdj =
            idx + 1 < rawMatches.length &&
            alnumPair[idx + 1] &&
            rawMatches[idx + 1]![0] === o + 1 &&
            rawMatches[idx + 1]![1] === n + 1;
          return Boolean(prevAdj || nextAdj);
        });
        let alnumKept = 0;
        let totalKept = 0;
        let maxSubLen = 0;
        for (const [o] of filtered) {
          const len = oldSubs[o]!.text.length;
          totalKept += len;
          if (oldSubs[o]!.alnum) {
            alnumKept += len;
            if (len > maxSubLen) maxSubLen = len;
          }
        }
        // Only prefer subwords over character affixes when character affixes
        // don't strictly keep more (`firstName` → `lastName` keeps `stName` = 6
        // via affixes vs `Name` = 4 via subwords; `firstUserAccount` →
        // `nextUserAccount` keeps `UserAccount` = 11 vs `tUserAccount` = 12 by
        // only 1 stolen boundary letter, so subwords win whenever they already
        // clear >= half or >= 4-char subword without losing >=2 real letters).
        const affixes = commonAffixes(oldWord, newWord);
        const sharedAffix = affixes.prefix + affixes.suffix;
        const subwordsValid =
          maxSubLen >= 5 ||
          (maxSubLen >= 4 && 5 * totalKept >= maxLen) ||
          (alnumKept > 0 && 2 * totalKept >= minLen) ||
          (maxSubLen >= 2 && 3 * alnumKept >= minLen && maxLen <= 16);
        if (subwordsValid && sharedAffix - totalKept < 2) {
          return {
            keptChars: totalKept,
            oldChanged: invertKept(
              oldWord.length,
              filtered.map(([o]) => ({ start: oldSubs[o]!.start, end: oldSubs[o]!.end })),
            ),
            newChanged: invertKept(
              newWord.length,
              filtered.map(([, n]) => ({ start: newSubs[n]!.start, end: newSubs[n]!.end })),
            ),
          };
        }
      }
    }
  }

  const affixes = commonAffixes(oldWord, newWord);
  const sharedAffix = affixes.prefix + affixes.suffix;
  if (sharedAffix > 0 && 2 * sharedAffix >= minLen) {
    const oldEnd = oldWord.length - affixes.suffix;
    const newEnd = newWord.length - affixes.suffix;
    return {
      keptChars: sharedAffix,
      oldChanged: oldEnd > affixes.prefix ? [{ start: affixes.prefix, end: oldEnd }] : [],
      newChanged: newEnd > affixes.prefix ? [{ start: affixes.prefix, end: newEnd }] : [],
    };
  }

  return {
    keptChars: 0,
    oldChanged: [{ start: 0, end: oldWord.length }],
    newChanged: [{ start: 0, end: newWord.length }],
  };
};

type WordCache = Map<number, WordComparison>;

const cachedCompareWords = (
  cache: WordCache,
  o: number,
  n: number,
  newTokenCount: number,
  oldWord: string,
  newWord: string,
): WordComparison => {
  const key = o * newTokenCount + n;
  const hit = cache.get(key);
  if (hit !== undefined) return hit;
  const computed = compareWords(oldWord, newWord);
  cache.set(key, computed);
  return computed;
};

/**
 * One aligned pair of tokens, old index `o` and new index `n`. An exact pair
 * is a token match (`keptChars === token.text.length`). A replacement pairs two
 * unaligned tokens (`word` stores their `WordComparison`).
 */
interface Pair {
  o: number;
  n: number;
  exact: boolean;
  word: WordComparison | null;
}

/**
 * Finds a replacement `Pair` in the unaligned gap `(from, to)`:
 * - 1-for-1 token replacement: always emits a `Pair` (with `compareWords` when
 *   both tokens are words), preserving `adjacent` token positions for
 *   `whitespacePieces`.
 * - Small same-line multi-token gap (`<= MAX_GAP_WORD_PAIRS`): symmetrically
 *   pairs the single unambiguous best word-to-word match when two words share
 *   >=4 kept characters (`const gracefulCleanup =` ↔ `onCleanup('db',`).
 */
const replacementAt = (
  from: Match,
  to: Match,
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  cache: WordCache,
): Pair | null => {
  const oldCount = to[0] - from[0] - 1;
  const newCount = to[1] - from[1] - 1;
  if (oldCount <= 0 || newCount <= 0) return null;
  if (oldCount === 1 && newCount === 1) {
    const o = from[0] + 1;
    const n = from[1] + 1;
    const ot = oldTokens[o]!;
    const nt = newTokens[n]!;
    const word =
      ot.isWord && nt.isWord
        ? cachedCompareWords(cache, o, n, newTokens.length, ot.text, nt.text)
        : null;
    return { o, n, exact: false, word };
  }
  if (oldCount * newCount > MAX_GAP_WORD_PAIRS) return null;
  const oldLine = oldTokens[from[0] + 1]!.line;
  const newLine = newTokens[from[1] + 1]!.line;
  if (oldTokens[to[0] - 1]!.line !== oldLine || newTokens[to[1] - 1]!.line !== newLine) {
    return null;
  }
  let best: Pair | null = null;
  let bestScore = -1;
  let bestDist = Infinity;
  let tied = false;
  for (let o = from[0] + 1; o < to[0]; o += 1) {
    const ot = oldTokens[o]!;
    if (!ot.isWord || ot.text.length < 4) continue;
    for (let n = from[1] + 1; n < to[1]; n += 1) {
      const nt = newTokens[n]!;
      if (!nt.isWord || nt.text.length < 4 || ot.text === nt.text) continue;
      const word = cachedCompareWords(cache, o, n, newTokens.length, ot.text, nt.text);
      if (word.keptChars < 4) continue;
      const dist = o - from[0] + (n - from[1]);
      if (word.keptChars > bestScore || (word.keptChars === bestScore && dist < bestDist)) {
        bestScore = word.keptChars;
        bestDist = dist;
        best = { o, n, exact: false, word };
        tied = false;
      } else if (word.keptChars === bestScore && dist === bestDist) {
        tied = true;
      }
    }
  }
  return tied ? null : best;
};

/** Visits every aligned `Pair` for `matches` in order without allocating an array. */
const forEachPair = (
  matches: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  cache: WordCache,
  visit: (pair: Pair) => void,
): void => {
  for (let b = 0; b <= matches.length; b += 1) {
    const from: Match = b === 0 ? [-1, -1] : matches[b - 1]!;
    const to: Match = b === matches.length ? [oldTokens.length, newTokens.length] : matches[b]!;
    const replacement = replacementAt(from, to, oldTokens, newTokens, cache);
    if (replacement) visit(replacement);
    if (b < matches.length) visit({ o: to[0], n: to[1], exact: true, word: null });
  }
};

/** Structural weight and character count of tokens before `first` in `(from, first)` on `first`'s line. */
const statsBefore = (
  tokens: readonly Token[],
  from: number,
  first: number,
): { weight: number; chars: number } => {
  const line = tokens[first]!.line;
  let weight = 0;
  let chars = 0;
  for (let index = first - 1; index > from && tokens[index]!.line === line; index -= 1) {
    weight += tokens[index]!.weight;
    chars += tokens[index]!.text.length;
  }
  return { weight, chars };
};

/** Structural weight and character count of tokens after `last` in `(last, to)` on `last`'s line. */
const statsAfter = (
  tokens: readonly Token[],
  last: number,
  to: number,
): { weight: number; chars: number } => {
  const line = tokens[last]!.line;
  let weight = 0;
  let chars = 0;
  for (let index = last + 1; index < to && tokens[index]!.line === line; index += 1) {
    weight += tokens[index]!.weight;
    chars += tokens[index]!.text.length;
  }
  return { weight, chars };
};

/** Maximal runs of consecutive matches (both indices step by one), as [start, end) into `matches`. */
const equalRuns = (matches: readonly Match[]): Array<[number, number]> => {
  if (matches.length === 0) return [];
  const runs: Array<[number, number]> = [];
  let start = 0;
  for (let index = 1; index <= matches.length; index += 1) {
    const current = matches[index];
    if (current && contiguous(matches[index - 1]!, current)) continue;
    runs.push([start, index]);
    start = index;
  }
  return runs;
};

/**
 * Drops a matched run when both its structural weight and its character length
 * are no greater than the change on each side of it on the same line — using a
 * single O(M) stack pass (Neil Fraser's `diff_cleanupSemantic` algorithm) so
 * blocks with 200,000 matches never rescan or re-slice from the front.
 */
const cleanup = (
  matches: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  cache: WordCache,
): Match[] => {
  if (matches.length === 0) return [];
  const adjacentPartlyKeptBefore = (previous: Match, first: Match): boolean => {
    const rep = replacementAt(previous, first, oldTokens, newTokens, cache);
    return (
      rep !== null &&
      (rep.word?.keptChars ?? 0) > 0 &&
      rep.o === first[0] - 1 &&
      rep.n === first[1] - 1
    );
  };
  const adjacentPartlyKeptAfter = (last: Match, next: Match): boolean => {
    const rep = replacementAt(last, next, oldTokens, newTokens, cache);
    return (
      rep !== null &&
      (rep.word?.keptChars ?? 0) > 0 &&
      rep.o === last[0] + 1 &&
      rep.n === last[1] + 1
    );
  };
  const shouldDrop = (first: Match, last: Match, previous: Match, next: Match): boolean => {
    if (
      oldTokens[first[0]]!.line !== oldTokens[last[0]]!.line ||
      newTokens[first[1]]!.line !== newTokens[last[1]]!.line
    ) {
      return false;
    }
    if (adjacentPartlyKeptBefore(previous, first) || adjacentPartlyKeptAfter(last, next)) {
      return false;
    }
    const oldBefore = statsBefore(oldTokens, previous[0], first[0]);
    const newBefore = statsBefore(newTokens, previous[1], first[1]);
    const oldAfter = statsAfter(oldTokens, last[0], next[0]);
    const newAfter = statsAfter(newTokens, last[1], next[1]);
    const beforeWeight = Math.max(oldBefore.weight, newBefore.weight);
    const afterWeight = Math.max(oldAfter.weight, newAfter.weight);
    if (beforeWeight === 0 || afterWeight === 0) return false;
    const beforeChars = Math.max(oldBefore.chars, newBefore.chars);
    const afterChars = Math.max(oldAfter.chars, newAfter.chars);
    let weight = 0;
    let chars = 0;
    for (let index = first[0]; index <= last[0]; index += 1) {
      weight += oldTokens[index]!.weight;
      chars += oldTokens[index]!.text.length;
    }
    return (
      weight <= beforeWeight && weight <= afterWeight && chars <= beforeChars && chars <= afterChars
    );
  };

  const sourceRuns = equalRuns(matches);
  const stack: Array<[number, number]> = [];
  const endBound: Match = [oldTokens.length, newTokens.length];

  for (let r = 0; r <= sourceRuns.length; r += 1) {
    const nextFirst: Match = r < sourceRuns.length ? matches[sourceRuns[r]![0]]! : endBound;
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const prevLast: Match =
        stack.length > 1 ? matches[stack[stack.length - 2]![1] - 1]! : [-1, -1];
      if (shouldDrop(matches[top[0]]!, matches[top[1] - 1]!, prevLast, nextFirst)) {
        stack.pop();
      } else {
        break;
      }
    }
    if (r < sourceRuns.length) stack.push(sourceRuns[r]!);
  }

  const kept: Match[] = [];
  for (const [start, end] of stack) {
    for (let i = start; i < end; i += 1) kept.push(matches[i]!);
  }
  return kept;
};

/** The block's alignment for a set of matches. */
const align = (
  matches: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  cache: WordCache,
): Pair[] => {
  const pairs: Pair[] = [];
  forEachPair(matches, oldTokens, newTokens, cache, (pair) => pairs.push(pair));
  return pairs;
};

/** Characters a pair keeps: all of an exact pair, the kept characters of a word replacement. */
const keptChars = (pair: Pair, oldTokens: readonly Token[]): number =>
  pair.exact ? oldTokens[pair.o]!.text.length : (pair.word?.keptChars ?? 0);

/** Structural weight a pair keeps, scaled proportionally for partial-word replacements. */
const keptWeight = (
  pair: Pair,
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
): number => {
  if (pair.exact) return Math.min(oldTokens[pair.o]!.weight, newTokens[pair.n]!.weight);
  const shared = pair.word?.keptChars ?? 0;
  if (shared === 0) return 0;
  const ot = oldTokens[pair.o]!;
  const nt = newTokens[pair.n]!;
  return Math.min((ot.weight * shared) / ot.text.length, (nt.weight * shared) / nt.text.length);
};

/** How much text (in characters) the alignment of a set of matches keeps, for `chooseMatches`. */
const keptText = (
  matches: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  cache: WordCache,
): number => {
  let kept = 0;
  forEachPair(matches, oldTokens, newTokens, cache, (pair) => {
    kept += keptChars(pair, oldTokens);
  });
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
 * lines.
 */
const heaviestChain = (candidates: readonly Candidate[], newCount: number): Match[] => {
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

/** Structural weight of tokens per line. */
const lineWeights = (tokens: readonly Token[], count: number): Float64Array => {
  const weights = new Float64Array(count);
  for (const token of tokens) weights[token.line] = (weights[token.line] ?? 0) + token.weight;
  return weights;
};

const coreWeight = (weights: Float64Array, edge: Uint8Array): number => {
  let sum = 0;
  for (let line = 0; line < weights.length; line += 1) {
    if (!edge[line]) sum += weights[line]!;
  }
  return sum;
};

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
 * rest of the side's weight is on lines that kept nothing, every such line.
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
  let keptLineWeight = 0;
  let unkeptLineWeight = 0;
  for (const token of tokens) {
    if (edge[token.line]) continue;
    if (hasMatch[token.line]) keptLineWeight += token.weight;
    else unkeptLineWeight += token.weight;
  }
  if (unkeptLineWeight <= keptLineWeight) return edge;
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

/** Marks a whole token or its changed slices from `WordComparison`. */
const markToken = (into: Segment[][], token: Token, slices?: readonly Segment[]): void => {
  if (!slices) {
    into[token.line]!.push({ start: token.start, end: token.end });
    return;
  }
  for (const slice of slices) {
    into[token.line]!.push({ start: token.start + slice.start, end: token.start + slice.end });
  }
};

/** Which kind of whitespace a piece is (see `whitespacePieces`). */
type PieceKind = "inline" | "indent" | "trailing";

/**
 * All whitespace pieces to compare across the alignment:
 * - `inline`: spacing between two adjacent aligned tokens on the same line.
 * - `indent`: leading indentation of paired rows (`pairedLines`, which all
 *   cleared `MIN_ROW_SHARE`) where neither line is a wrap continuation of an
 *   earlier line (i.e. neither line's kept tokens also span onto an earlier
 *   line via the other side). Single owner of all indentation marks.
 * - `trailing`: whitespace after aligned tokens that end a line on both sides.
 */
function* whitespacePieces(
  pairs: readonly Pair[],
  rows: readonly BlockRow[],
  sharedWeight: ReadonlyMap<number, number>,
  oldLines: readonly string[],
  newLines: readonly string[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
): Generator<{ kind: PieceKind; old: Piece; new: Piece }> {
  const minNewLineForOld = new Int32Array(oldLines.length).fill(newLines.length);
  const maxNewLineForOld = new Int32Array(oldLines.length).fill(-1);
  const minOldLineForNew = new Int32Array(newLines.length).fill(oldLines.length);
  const maxOldLineForNew = new Int32Array(newLines.length).fill(-1);
  for (let index = 0; index < pairs.length; index += 1) {
    const pair = pairs[index]!;
    const { o, n } = pair;
    const previous = index > 0 ? pairs[index - 1]! : null;
    const adjacent = previous ? contiguous([previous.o, previous.n], [o, n]) : o === 0 && n === 0;
    const oldGap = gapBefore(oldLines, oldTokens, o);
    const newGap = gapBefore(newLines, newTokens, n);
    if (keptChars(pair, oldTokens) > 0) {
      const oLine = oldTokens[o]!.line;
      const nLine = newTokens[n]!.line;
      if (nLine < minNewLineForOld[oLine]!) minNewLineForOld[oLine] = nLine;
      if (nLine > maxNewLineForOld[oLine]!) maxNewLineForOld[oLine] = nLine;
      if (oLine < minOldLineForNew[nLine]!) minOldLineForNew[nLine] = oLine;
      if (oLine > maxOldLineForNew[nLine]!) maxOldLineForNew[nLine] = oLine;
    }
    if (oldGap.sameLine && newGap.sameLine) {
      if (adjacent) yield { kind: "inline", old: oldGap, new: newGap };
    } else if (!oldGap.sameLine && !newGap.sameLine) {
      if (adjacent && oldGap.trailing && newGap.trailing) {
        yield { kind: "trailing", old: oldGap.trailing, new: newGap.trailing };
      }
    }
  }

  const oldContinuesMidLine = flags(oldLines.length);
  const newContinuesMidLine = flags(newLines.length);
  const oldSawKept = flags(oldLines.length);
  const newSawKept = flags(newLines.length);
  const oldStarts = lineStarts(oldTokens, oldLines.length);
  const newStarts = lineStarts(newTokens, newLines.length);
  for (const pair of pairs) {
    if (keptChars(pair, oldTokens) === 0) continue;
    const oLine = oldTokens[pair.o]!.line;
    const nLine = newTokens[pair.n]!.line;
    const firstOnOld = !oldSawKept[oLine];
    const firstOnNew = !newSawKept[nLine];
    if (firstOnOld && (!firstOnNew || maxOldLineForNew[nLine]! > minOldLineForNew[nLine]!)) {
      oldContinuesMidLine[oLine] = 1;
    }
    if (firstOnNew && (!firstOnOld || maxNewLineForOld[oLine]! > minNewLineForOld[oLine]!)) {
      newContinuesMidLine[nLine] = 1;
    }
    oldSawKept[oLine] = 1;
    newSawKept[nLine] = 1;
  }

  for (const [oldLine, newLine] of rows) {
    if (oldLine === null || newLine === null) continue;
    if (!sharedWeight.has(oldLine * newLines.length + newLine)) continue;
    if (oldContinuesMidLine[oldLine] || newContinuesMidLine[newLine]) continue;
    if (minNewLineForOld[oldLine]! < newLine || minOldLineForNew[newLine]! < oldLine) continue;
    const oFirst = oldStarts[oldLine]!;
    const nFirst = newStarts[newLine]!;
    if (oFirst >= oldStarts[oldLine + 1]! || nFirst >= newStarts[newLine + 1]!) continue;
    yield {
      kind: "indent",
      old: { line: oldLine, start: 0, text: oldLines[oldLine]!.slice(0, oldTokens[oFirst]!.start) },
      new: { line: newLine, start: 0, text: newLines[newLine]!.slice(0, newTokens[nFirst]!.start) },
    };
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
 * keeps at least as much text, both after sliding.
 */
const chooseMatches = (
  plain: readonly Match[],
  oldTokens: readonly Token[],
  newTokens: readonly Token[],
  oldCount: number,
  newCount: number,
  cache: WordCache,
): Match[] => {
  const slidPlain = slide(plain, oldTokens, newTokens);
  const anchored = anchoredMatches(oldTokens, newTokens, oldCount, newCount, plain);
  if (anchored === null) return slidPlain;
  const slidAnchored = slide(anchored, oldTokens, newTokens);
  const kept = (matches: readonly Match[]): number =>
    keptText(matches, oldTokens, newTokens, cache);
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
  if (plain === null) return fallbackDiff(oldLines, newLines, oldTokens, newTokens, whitespace);
  const wordCache: WordCache = new Map();
  const raw = chooseMatches(
    plain,
    oldTokens,
    newTokens,
    oldLines.length,
    newLines.length,
    wordCache,
  );
  const pairs = align(
    slide(cleanup(raw, oldTokens, newTokens, wordCache), oldTokens, newTokens),
    oldTokens,
    newTokens,
    wordCache,
  );

  const oldKept = flags(oldTokens.length);
  const newKept = flags(newTokens.length);
  for (const pair of pairs) {
    if (keptChars(pair, oldTokens) === 0) continue;
    oldKept[pair.o] = 1;
    newKept[pair.n] = 1;
  }
  const oldEdge = edgeLines(oldTokens, oldKept, oldLines.length);
  const newEdge = edgeLines(newTokens, newKept, newLines.length);
  const oldCont = continuationBrackets(oldTokens, oldLines.length, oldEdge);
  const newCont = continuationBrackets(newTokens, newLines.length, newEdge);
  const oldW = lineWeights(oldTokens, oldLines.length);
  const newW = lineWeights(newTokens, newLines.length);
  let oldCore = coreWeight(oldW, oldEdge);
  let newCore = coreWeight(newW, newEdge);

  // Surviving weight is measured BEFORE semantic island cleanup (`raw`) so
  // merging transposed words (`alpha beta gamma` → `beta alpha gamma`) does
  // not tip a mostly-shared line into "rewritten".
  let rawSurviving = 0;
  forEachPair(raw, oldTokens, newTokens, wordCache, (pair) => {
    let weight = keptWeight(pair, oldTokens, newTokens);
    if (weight === 0) return;
    const oldLine = oldTokens[pair.o]!.line;
    const newLine = newTokens[pair.n]!.line;
    if (oldEdge[oldLine] || newEdge[newLine]) return;
    if (pair.exact && oldCont[pair.o] && newCont[pair.n]) {
      weight += CONTINUATION_WEIGHT;
      oldCore += CONTINUATION_WEIGHT;
      newCore += CONTINUATION_WEIGHT;
    }
    rawSurviving += weight;
  });

  const smallerCore = Math.min(oldCore, newCore);
  if (smallerCore === 0 || rawSurviving / smallerCore < MIN_SURVIVING) {
    return {
      rows: positionalRows(oldLines.length, newLines.length),
      oldMarks: noMarks(oldLines.length),
      newMarks: noMarks(newLines.length),
    };
  }

  // Per-line kept weight & per-line-pair shared weight: if a line keeps less
  // than `MIN_MUTUAL_LINE_SURVIVING` of its own weight AND every line on the
  // other side that it matched ALSO lost tokens of its own (neither side
  // survived whole — e.g. `/parser@5.2.6:` vs a 15-word comment, or a long
  // line vs a lone `}`), suppress those coincidental matches.
  const oldLineKept = new Float64Array(oldLines.length);
  const newLineKept = new Float64Array(newLines.length);
  for (const pair of pairs) {
    let weight = keptWeight(pair, oldTokens, newTokens);
    if (weight === 0) continue;
    const oldLine = oldTokens[pair.o]!.line;
    const newLine = newTokens[pair.n]!.line;
    if (pair.exact && oldCont[pair.o] && newCont[pair.n]) {
      weight += CONTINUATION_WEIGHT;
      oldW[oldLine] = (oldW[oldLine] ?? 0) + CONTINUATION_WEIGHT;
      newW[newLine] = (newW[newLine] ?? 0) + CONTINUATION_WEIGHT;
    }
    oldLineKept[oldLine] = (oldLineKept[oldLine] ?? 0) + weight;
    newLineKept[newLine] = (newLineKept[newLine] ?? 0) + weight;
  }

  const weakMutualPair = (pair: Pair): boolean => {
    const oLine = oldTokens[pair.o]!.line;
    const nLine = newTokens[pair.n]!.line;
    const oShare = oldLineKept[oLine]! / Math.max(1, oldW[oLine]!);
    const nShare = newLineKept[nLine]! / Math.max(1, newW[nLine]!);
    if (oShare >= MIN_MUTUAL_LINE_SURVIVING && nShare >= MIN_MUTUAL_LINE_SURVIVING) return false;
    // When one line survived 100% intact with >=2 weight (`return ok;` growing
    // into a long conjunction), keep the match; bare 1-char `}` (`oldW === 1`)
    // or lines that also lost tokens (`oShare < 1 && nShare < 1`) drop.
    const oldIntact = oldW[oLine]! >= 2 && oldLineKept[oLine]! >= oldW[oLine]! - 1e-9;
    const newIntact = newW[nLine]! >= 2 && newLineKept[nLine]! >= newW[nLine]! - 1e-9;
    return !oldIntact && !newIntact;
  };

  const oldSuppressedLine = flags(oldLines.length);
  const newSuppressedLine = flags(newLines.length);
  const effectivePairs = pairs.map((pair): Pair => {
    if (keptChars(pair, oldTokens) > 0 && weakMutualPair(pair)) {
      oldSuppressedLine[oldTokens[pair.o]!.line] = 1;
      newSuppressedLine[newTokens[pair.n]!.line] = 1;
      return {
        o: pair.o,
        n: pair.n,
        exact: false,
        word: {
          keptChars: 0,
          oldChanged: [{ start: 0, end: oldTokens[pair.o]!.text.length }],
          newChanged: [{ start: 0, end: newTokens[pair.n]!.text.length }],
        },
      };
    }
    return pair;
  });

  const finalOldKept = flags(oldTokens.length);
  const finalNewKept = flags(newTokens.length);
  const finalOldHasMatch = flags(oldLines.length);
  const finalNewHasMatch = flags(newLines.length);
  const sharedWeight = new Map<number, number>();
  const sharedChars = new Map<number, number>();
  let anyKept = false;
  for (const pair of effectivePairs) {
    let weight = keptWeight(pair, oldTokens, newTokens);
    if (weight === 0) continue;
    anyKept = true;
    finalOldKept[pair.o] = 1;
    finalNewKept[pair.n] = 1;
    const oldLine = oldTokens[pair.o]!.line;
    const newLine = newTokens[pair.n]!.line;
    finalOldHasMatch[oldLine] = 1;
    finalNewHasMatch[newLine] = 1;
    const chars = keptChars(pair, oldTokens);
    if (pair.exact && oldCont[pair.o] && newCont[pair.n]) weight += CONTINUATION_WEIGHT;
    const key = oldLine * newLines.length + newLine;
    sharedWeight.set(key, (sharedWeight.get(key) ?? 0) + weight);
    sharedChars.set(key, (sharedChars.get(key) ?? 0) + chars);
  }

  if (!anyKept) {
    return {
      rows: positionalRows(oldLines.length, newLines.length),
      oldMarks: noMarks(oldLines.length),
      newMarks: noMarks(newLines.length),
    };
  }

  const finalOldEdge = edgeLines(oldTokens, finalOldKept, oldLines.length);
  const finalNewEdge = edgeLines(newTokens, finalNewKept, newLines.length);

  const candidates: Candidate[] = [];
  for (const [key, weight] of sharedWeight) {
    const oldLine = Math.floor(key / newLines.length);
    const newLine = key % newLines.length;
    if (weight >= MIN_ROW_SHARE * Math.min(oldW[oldLine]!, newW[newLine]!)) {
      candidates.push([oldLine, newLine, sharedChars.get(key) ?? weight]);
    }
  }
  candidates.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const pairedLines = heaviestChain(candidates, newLines.length);
  const rows = rowsFromPairs(pairedLines, oldLines.length, newLines.length);

  // Marks: every token the alignment does not keep, whole, except the
  // kept slices of a word replacement.
  const oldSegments = noMarks(oldLines.length);
  const newSegments = noMarks(newLines.length);
  const oldMarkedHandled = flags(oldTokens.length);
  const newMarkedHandled = flags(newTokens.length);
  for (const pair of effectivePairs) {
    oldMarkedHandled[pair.o] = 1;
    newMarkedHandled[pair.n] = 1;
    if (pair.exact) continue;
    markToken(oldSegments, oldTokens[pair.o]!, pair.word?.oldChanged);
    markToken(newSegments, newTokens[pair.n]!, pair.word?.newChanged);
  }
  oldTokens.forEach((token, index) => {
    if (!oldMarkedHandled[index]) markToken(oldSegments, token);
  });
  newTokens.forEach((token, index) => {
    if (!newMarkedHandled[index]) markToken(newSegments, token);
  });

  // Whitespace that changed, of the kinds the reader did not hide.
  const kinds = MARKED_KINDS[whitespace];
  const pieces =
    kinds.size > 0
      ? whitespacePieces(
          effectivePairs,
          rows,
          sharedWeight,
          oldLines,
          newLines,
          oldTokens,
          newTokens,
        )
      : [];
  for (const piece of pieces) {
    if (!kinds.has(piece.kind) || piece.old.text === piece.new.text) continue;
    const { prefix, suffix } = commonAffixes(piece.old.text, piece.new.text);
    const { old: a, new: b } = piece;
    oldSegments[a.line]!.push({ start: a.start + prefix, end: a.start + a.text.length - suffix });
    newSegments[b.line]!.push({ start: b.start + prefix, end: b.start + b.text.length - suffix });
  }

  const oldUnmarked = plainLines(oldTokens, finalOldKept, oldLines.length, finalOldEdge);
  const newUnmarked = plainLines(newTokens, finalNewKept, newLines.length, finalNewEdge);
  for (let line = 0; line < oldLines.length; line += 1) {
    if (oldSuppressedLine[line] && !finalOldHasMatch[line]) oldUnmarked[line] = 1;
  }
  for (let line = 0; line < newLines.length; line += 1) {
    if (newSuppressedLine[line] && !finalNewHasMatch[line]) newUnmarked[line] = 1;
  }
  const finish = (
    lines: readonly string[],
    segments: Segment[][],
    unmarked: Uint8Array,
  ): Segment[][] =>
    segments.map((line, index) => (unmarked[index] ? [] : mergeSegments(lines[index]!, line)));
  return {
    rows,
    oldMarks: finish(oldLines, oldSegments, oldUnmarked),
    newMarks: finish(newLines, newSegments, newUnmarked),
  };
};

/** Per-line token slice from a block's already-tokenized stream. */
const sliceByLine = (tokens: readonly Token[], lineCount: number): Token[][] => {
  const starts = lineStarts(tokens, lineCount);
  return Array.from({ length: lineCount }, (_, line) =>
    tokens.slice(starts[line], starts[line + 1]),
  );
};

/**
 * O(N + M) symmetric multiset token overlap (both structural weight and
 * character count) between an old line's frequency map and a new line's tokens.
 */
const multisetOverlap = (
  oldFreq: ReadonlyMap<string, { count: number; weight: number; chars: number }>,
  newLineTokens: readonly Token[],
  used: Map<string, number>,
): { weight: number; chars: number } => {
  if (oldFreq.size === 0 || newLineTokens.length === 0) return { weight: 0, chars: 0 };
  used.clear();
  let weight = 0;
  let chars = 0;
  for (const token of newLineTokens) {
    const entry = oldFreq.get(token.text);
    if (!entry) continue;
    const seen = used.get(token.text) ?? 0;
    if (seen < entry.count) {
      used.set(token.text, seen + 1);
      weight += entry.weight;
      chars += entry.chars;
    }
  }
  return { weight, chars };
};

/**
 * Blocks past the token diff's budget: pair lines in O(N + M) per pair by
 * token-multiset overlap (weighting `heaviestChain` by shared characters so
 * `}` never beats a real call), and diff paired rows up to
 * `MAX_FALLBACK_DIFF_TOKENS` so giant lockfile/minified blocks never stall.
 */
const fallbackDiff = (
  oldLines: readonly string[],
  newLines: readonly string[],
  oldAllTokens: readonly Token[],
  newAllTokens: readonly Token[],
  whitespace: WhitespaceMarks,
): BlockDiff => {
  if (oldLines.length <= 1 && newLines.length <= 1) {
    return {
      rows: positionalRows(oldLines.length, newLines.length),
      oldMarks: noMarks(oldLines.length),
      newMarks: noMarks(newLines.length),
    };
  }
  const oldByLine = sliceByLine(oldAllTokens, oldLines.length);
  const newByLine = sliceByLine(newAllTokens, newLines.length);
  let rows: BlockRow[];
  let diffablePairs: ReadonlySet<number> | null = null;

  const pairWork = oldLines.length * newAllTokens.length + newLines.length * oldAllTokens.length;
  if (oldLines.length * newLines.length <= MAX_SCORED_PAIRS && pairWork <= 2_000_000) {
    const oldTotals = oldByLine.map(totalWeight);
    const newTotals = newByLine.map(totalWeight);
    const oldFreqs = oldByLine.map((lineTokens) => {
      const freq = new Map<string, { count: number; weight: number; chars: number }>();
      for (const token of lineTokens) {
        const cur = freq.get(token.text);
        if (cur) cur.count += 1;
        else freq.set(token.text, { count: 1, weight: token.weight, chars: token.text.length });
      }
      return freq;
    });
    const candidates: Candidate[] = [];
    const used = new Map<string, number>();
    oldFreqs.forEach((freq, oldLine) => {
      const oTotal = oldTotals[oldLine]!;
      newByLine.forEach((nTokens, newLine) => {
        const nTotal = newTotals[newLine]!;
        const denom = oTotal + nTotal;
        if (denom === 0 || 2 * Math.min(oTotal, nTotal) < MIN_ROW_SHARE * denom) return;
        const overlap = multisetOverlap(freq, nTokens, used);
        if ((2 * overlap.weight) / denom >= MIN_ROW_SHARE) {
          candidates.push([oldLine, newLine, overlap.chars]);
        }
      });
    });
    const chosen = heaviestChain(candidates, newLines.length);
    diffablePairs = new Set(chosen.map(([o, n]) => o * newLines.length + n));
    rows = rowsFromPairs(chosen, oldLines.length, newLines.length);
  } else {
    rows = positionalRows(oldLines.length, newLines.length);
  }

  const oldMarks = noMarks(oldLines.length);
  const newMarks = noMarks(newLines.length);
  let tokenBudget = MAX_FALLBACK_DIFF_TOKENS;
  for (const [o, n] of rows) {
    if (o === null || n === null) continue;
    const rowTokens = oldByLine[o]!.length + newByLine[n]!.length;
    if (diffablePairs !== null && !diffablePairs.has(o * newLines.length + n) && rowTokens > 40) {
      continue;
    }
    if (tokenBudget - rowTokens < 0) continue;
    tokenBudget -= rowTokens;
    const pair = diffBlock([oldLines[o]!], [newLines[n]!], { whitespace });
    oldMarks[o] = pair.oldMarks[0]!;
    newMarks[n] = pair.newMarks[0]!;
  }
  return { rows, oldMarks, newMarks };
};
