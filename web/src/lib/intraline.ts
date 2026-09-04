/**
 * Word-level "intraline" diff: given the old and new text of one paired
 * del/add line, finds which parts of EACH side actually changed — same idea
 * as GitHub's word-diff emphasis (a light line background plus a darker
 * "this part changed" mark). Pure and dependency-free; `DiffPane` renders the
 * segments as `<mark>` wrappers over the syntax-highlighted HTML (see
 * `markRanges.ts`).
 */

export interface Segment {
  /** Start offset, in UTF-16 code units, inclusive. */
  start: number;
  /** End offset, in UTF-16 code units, exclusive. */
  end: number;
}

export interface IntralineResult {
  /** Changed segments within `oldText`. */
  oldSegments: Segment[];
  /** Changed segments within `newText`. */
  newSegments: Segment[];
}

const NO_MARKS: IntralineResult = { oldSegments: [], newSegments: [] };

/**
 * Above this fraction of the shorter line's length changed, GitHub stops
 * drawing word-level emphasis and falls back to plain whole-line add/del
 * coloring — highlighting "the 8% that's the same" isn't useful once most of
 * the line differs, and it's cheaper. 0.6 mirrors that: once three-fifths of
 * the shorter side changed, treat the whole line as changed (no inner marks).
 */
const BAIL_OUT_RATIO = 0.6;

/**
 * Above this many token comparisons, the O(n*m) LCS below gets expensive for
 * no visual benefit (a line this different from its pair is already well
 * past the ratio bail-out in spirit) — bail immediately instead of running
 * the DP table.
 */
const MAX_TOKEN_PRODUCT = 200_000;

const isHighSurrogate = (code: number): boolean => code >= 0xd800 && code <= 0xdbff;
const isLowSurrogate = (code: number): boolean => code >= 0xdc00 && code <= 0xdfff;

/** Common-prefix length in UTF-16 code units, never splitting a surrogate pair. */
const commonPrefixLength = (a: string, b: string): number => {
  const max = Math.min(a.length, b.length);
  let length = 0;
  while (length < max && a[length] === b[length]) length += 1;
  if (length > 0 && isHighSurrogate(a.charCodeAt(length - 1))) length -= 1;
  return length;
};

/** Common-suffix length in UTF-16 code units, bounded so it never overlaps `prefixLength`. */
const commonSuffixLength = (a: string, b: string, prefixLength: number): number => {
  const max = Math.min(a.length, b.length) - prefixLength;
  let length = 0;
  while (length < max && a[a.length - 1 - length] === b[b.length - 1 - length]) {
    length += 1;
  }
  if (length > 0 && isLowSurrogate(b.charCodeAt(b.length - length))) length -= 1;
  return length;
};

/**
 * Splits text into word/whitespace/punctuation tokens, keeping separators as
 * tokens of their own (so e.g. `"foo, bar"` → `["foo", ",", " ", "bar"]`).
 * `.` with the `u`+`s` flags matches one whole code point at a time — a
 * surrogate-pair emoji is one token, never split across two.
 */
const TOKEN_RE = /[\p{L}\p{N}_]+|\s+|./gsu;

interface Token {
  text: string;
  /** Offset within the tokenized substring (not the original line). */
  offset: number;
}

const tokenize = (text: string): Token[] => {
  const tokens: Token[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    tokens.push({ text: match[0], offset: match.index });
  }
  return tokens;
};

/** Longest-common-subsequence over tokens, by exact token text match. */
const lcsMatchedIndices = (
  oldTokens: Token[],
  newTokens: Token[],
): { oldMatched: boolean[]; newMatched: boolean[] } => {
  const oldMatched: boolean[] = Array.from({ length: oldTokens.length }, () => false);
  const newMatched: boolean[] = Array.from({ length: newTokens.length }, () => false);
  const m = oldTokens.length;
  const n = newTokens.length;
  if (m === 0 || n === 0) return { oldMatched, newMatched };
  // dp[i][j] = LCS length of oldTokens[i..] and newTokens[j..]
  const dp: Uint32Array[] = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i]![j] =
        oldTokens[i]!.text === newTokens[j]!.text
          ? dp[i + 1]![j + 1]! + 1
          : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
    }
  }
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldTokens[i]!.text === newTokens[j]!.text && dp[i]![j] === dp[i + 1]![j + 1]! + 1) {
      oldMatched[i] = true;
      newMatched[j] = true;
      i += 1;
      j += 1;
    } else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return { oldMatched, newMatched };
};

/** Groups consecutive unmatched tokens into merged char-offset segments. */
const unmatchedSegments = (tokens: Token[], matched: boolean[], base: number): Segment[] => {
  const segments: Segment[] = [];
  let i = 0;
  while (i < tokens.length) {
    if (matched[i]) {
      i += 1;
      continue;
    }
    const start = base + tokens[i]!.offset;
    let end = start + tokens[i]!.text.length;
    i += 1;
    while (i < tokens.length && !matched[i]) {
      end = base + tokens[i]!.offset + tokens[i]!.text.length;
      i += 1;
    }
    segments.push({ start, end });
  }
  return mergeAdjacent(segments);
};

/** Merges segments that touch or overlap — a safety net; token grouping above already avoids gaps. */
const mergeAdjacent = (segments: Segment[]): Segment[] => {
  if (segments.length === 0) return segments;
  const sorted = segments.toSorted((a, b) => a.start - b.start);
  const merged: Segment[] = [sorted[0]!];
  for (const segment of sorted.slice(1)) {
    const last = merged[merged.length - 1]!;
    if (segment.start <= last.end) last.end = Math.max(last.end, segment.end);
    else merged.push({ ...segment });
  }
  return merged;
};

const segmentsLength = (segments: Segment[]): number =>
  segments.reduce((sum, segment) => sum + (segment.end - segment.start), 0);

/**
 * Computes intraline (word-level) changed segments between one del/add
 * line's old and new text.
 *
 * Algorithm: trim the common prefix/suffix (character-level, surrogate-pair
 * safe), tokenize the remaining middle of each side into words/whitespace/
 * punctuation, and run a word-level LCS over the tokens. Unmatched token runs
 * become changed segments (merged where adjacent). If the changed portion
 * covers more than `BAIL_OUT_RATIO` of the shorter line, or the token count
 * is too large to diff cheaply, this bails out to "no marks" — same as
 * GitHub: once the whole line is effectively different, inner emphasis adds
 * noise rather than signal, so only the line-level add/del background shows.
 */
export const computeIntraline = (oldText: string, newText: string): IntralineResult => {
  if (oldText === newText) return NO_MARKS;

  const prefixLength = commonPrefixLength(oldText, newText);
  const suffixLength = commonSuffixLength(oldText, newText, prefixLength);

  const oldMid = oldText.slice(prefixLength, oldText.length - suffixLength);
  const newMid = newText.slice(prefixLength, newText.length - suffixLength);

  if (oldMid === "" && newMid === "") return NO_MARKS;

  const oldTokens = tokenize(oldMid);
  const newTokens = tokenize(newMid);

  if (oldTokens.length * newTokens.length > MAX_TOKEN_PRODUCT) return NO_MARKS;

  const { oldMatched, newMatched } = lcsMatchedIndices(oldTokens, newTokens);
  const oldSegments = unmatchedSegments(oldTokens, oldMatched, prefixLength);
  const newSegments = unmatchedSegments(newTokens, newMatched, prefixLength);

  // Using the SHORTER side's length as the denominator (rather than the
  // longer side's, or the two sides' combined length) is a deliberate
  // choice, not an oversight — worth calling out because it produces a
  // divergence from what some other word-diff implementations (including,
  // per casual inspection, GitHub's own) do: appending a long chunk of new
  // text onto a short line ALWAYS bails out here, even though the entire
  // short line survives unchanged as a "common prefix". E.g. a one-line
  // `x` growing into `x + averyveryverylongexpression...` bails to no
  // marks, because the changed length swamps the short line's own length,
  // even though "x" itself never changed. Flipping the denominator to the
  // LONGER side (or old+new combined) would keep marks in that case, at
  // the cost of also keeping marks when a short line turns into a mostly
  // unrelated long one (weak signal, arguably noise). Shorter-side was
  // picked as the simpler, more conservative rule; revisit if one-sided
  // long insertions turn out to be common enough in practice to matter.
  const shorterLength = Math.max(1, Math.min(oldText.length, newText.length));
  const changedRatio =
    Math.max(segmentsLength(oldSegments), segmentsLength(newSegments)) / shorterLength;
  if (changedRatio > BAIL_OUT_RATIO) return NO_MARKS;

  return { oldSegments, newSegments };
};
