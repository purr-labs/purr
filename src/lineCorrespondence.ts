// Which old line is a line's previous version (design 2026-10-03 §2.4).
//
// Given one hunk of a commit's diff and a line on its new side, decide which
// line of the old side the tracked line came from — or say honestly that no
// line qualifies, or that several do. Pure: no I/O, so the walk runs it in a
// worker under a time budget, and Part 4's "Blame before this change" reuses
// it.
//
// Tiers, the first that decides wins:
//  1. exact text (complete lines), with neighbours breaking ties;
//  2. the same after the file's whitespace policy;
//  3. informative-token similarity, which also recognises joins and splits.
// Exactness is always decided on complete lines. The caps (500 characters,
// 64 tokens, 200 candidates) only bound the similarity scoring.

export type Whitespace = "all" | "eol";

export interface CorrespondenceInput {
  /** The hunk's old side, complete. */
  oldLines: readonly string[];
  /** The hunk's new side, complete. */
  newLines: readonly string[];
  /** 0-based index of the tracked line in `newLines`. */
  tracked: number;
  /** Up to 3 unchanged lines above the hunk on each side, nearest last. */
  before: { old: readonly string[]; new: readonly string[] };
  /** Up to 3 unchanged lines below the hunk on each side, nearest first. */
  after: { old: readonly string[]; new: readonly string[] };
  /** `eol` where indentation is syntax (`whitespace.ts`), `all` elsewhere. */
  whitespace: Whitespace;
}

export type Confidence = "exact" | "whitespace" | "context" | "likely";

export type PreviousLine =
  | {
      kind: "matched";
      oldIndex: number;
      confidence: Confidence;
      shape: "line" | "split" | "joined";
      joinedCount?: number;
      /** The old and new lines differ only in whitespace the policy ignores. */
      whitespaceOnly: boolean;
    }
  | { kind: "insertion" }
  | { kind: "no-match" }
  | { kind: "ambiguous" }
  | { kind: "too-large" };

/** A similarity match needs at least this score… */
export const BAR = 0.55;
/** …and to lead the runner-up by this much. Both calibrated only against the
 * fixtures in `test/lineCorrespondence.test.ts`. */
export const MARGIN = 0.15;
/** A split half (or a join contributor's line) is mostly made of the old line's tokens. */
const CONTAINMENT = 0.8;
/** Identifiers this similar (bigram Dice) count as a partial token match. */
const DICE_FLOOR = 0.5;

const MAX_SIDE_LINES = 2000;
const MAX_CHARS = 500;
const MAX_TOKENS = 64;
const MAX_CANDIDATES = 200;
/** New lines either side of the tracked one checked for being the other half of a split. */
const SPLIT_WINDOW = 5;
const NEIGHBOURS = 3;

/**
 * Keywords of JS/TS, Python, Go, Java, C, C++, C#, Rust, Ruby, PHP, Kotlin and
 * Swift: they say what kind of line it is, not which line it is.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: programming language keywords
export const KEYWORDS: ReadonlySet<string> = new Set(
  `abstract and as assert async await auto base begin bool boolean break byte case catch char chan
class const constexpr continue debugger decltype def default defer del delete do double dyn elif
else elsif end ensure enum except explicit export extends extern false fallthrough final finally
float fn for foreach friend from fun func function global go goto guard if impl implements import
in inline instanceof int interface internal is lambda let long loop map match mod module mut
namespace native new nil none None not null object operator or override package pass private
protected pub public raise readonly ref register rescue return self Self short signed sizeof
static struct super switch synchronized template then this throw throws trait true True False try
type typedef typeof typename union unless unsigned until use using val var virtual void volatile
when where while with yield`.split(/\s+/),
);

const TOKEN =
  /[\p{L}_$][\p{L}\p{N}_$]*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`|\d+(?:\.\d+)?/gu;
const IDENTIFIER = /^[\p{L}_$]/u;

/** A line's informative tokens: identifiers, string and number literals, minus keywords. */
export const informativeTokens = (line: string): string[] => {
  const out: string[] = [];
  for (const match of line.slice(0, MAX_CHARS).matchAll(TOKEN)) {
    const token = match[0];
    if (IDENTIFIER.test(token) && KEYWORDS.has(token)) continue;
    out.push(token);
    if (out.length === MAX_TOKENS) break;
  }
  return out;
};

const bigrams = (word: string): string[] => {
  const lower = word.toLowerCase();
  const out: string[] = [];
  for (let i = 0; i < lower.length - 1; i++) out.push(lower.slice(i, i + 2));
  return out;
};

/** Sørensen–Dice over character bigrams; 0 for words too short to have any. */
const dice = (a: string, b: string): number => {
  const left = bigrams(a);
  const right = bigrams(b);
  if (left.length === 0 || right.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const gram of left) counts.set(gram, (counts.get(gram) ?? 0) + 1);
  let shared = 0;
  for (const gram of right) {
    const n = counts.get(gram) ?? 0;
    if (n > 0) {
      shared++;
      counts.set(gram, n - 1);
    }
  }
  return (2 * shared) / (left.length + right.length);
};

/**
 * The similarity of a candidate to the tracked tokens: an unordered greedy
 * assignment, each token used once, identical pairs scoring 1 and similar
 * identifiers their Dice coefficient. `2·Σ / (|tracked| + |candidate|)`.
 */
const similarity = (tracked: readonly string[], candidate: readonly string[]): number => {
  if (tracked.length + candidate.length === 0) return 0;
  const pairs: { score: number; t: number; c: number }[] = [];
  for (let t = 0; t < tracked.length; t++) {
    for (let c = 0; c < candidate.length; c++) {
      const a = tracked[t]!;
      const b = candidate[c]!;
      if (a === b) pairs.push({ score: 1, t, c });
      else if (IDENTIFIER.test(a) && IDENTIFIER.test(b)) {
        const d = dice(a, b);
        if (d >= DICE_FLOOR) pairs.push({ score: d, t, c });
      }
    }
  }
  pairs.sort((x, y) => y.score - x.score || x.c - y.c || x.t - y.t);
  const usedT = new Set<number>();
  const usedC = new Set<number>();
  let total = 0;
  for (const pair of pairs) {
    if (usedT.has(pair.t) || usedC.has(pair.c)) continue;
    usedT.add(pair.t);
    usedC.add(pair.c);
    total += pair.score;
  }
  return (2 * total) / (tracked.length + candidate.length);
};

/** How much of `part` (as a multiset) appears verbatim in `whole`. */
const containment = (part: readonly string[], whole: readonly string[]): number => {
  if (part.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const token of whole) counts.set(token, (counts.get(token) ?? 0) + 1);
  let found = 0;
  for (const token of part) {
    const n = counts.get(token) ?? 0;
    if (n > 0) {
      found++;
      counts.set(token, n - 1);
    }
  }
  return found / part.length;
};

const normalizer =
  (whitespace: Whitespace) =>
  (line: string): string =>
    whitespace === "all" ? line.replace(/\s+/g, "") : line.replace(/\s+$/, "");

/**
 * Up to `NEIGHBOURS` non-blank lines each way from `at` in `lines`, nearest
 * first: what tells identical candidates apart.
 */
const neighboursOf = (
  lines: readonly string[],
  at: number,
  same: (line: string) => string,
): { up: string[]; down: string[] } => {
  const up: string[] = [];
  const down: string[] = [];
  for (let i = at - 1; i >= 0 && up.length < NEIGHBOURS; i--) {
    if (lines[i]!.trim() !== "") up.push(same(lines[i]!));
  }
  for (let i = at + 1; i < lines.length && down.length < NEIGHBOURS; i++) {
    if (lines[i]!.trim() !== "") down.push(same(lines[i]!));
  }
  return { up, down };
};

/**
 * Tiers 1 and 2: the old lines equal to the tracked one under `same`. One
 * decides; several are told apart by their neighbours (crossing into the
 * context lines), and a tie is `ambiguous`. Null when none are equal.
 */
const equalTier = (
  input: CorrespondenceInput,
  same: (line: string) => string,
): { oldIndex: number; byContext: boolean } | "ambiguous" | null => {
  const target = same(input.newLines[input.tracked]!);
  const candidates: number[] = [];
  for (let i = 0; i < input.oldLines.length; i++) {
    if (same(input.oldLines[i]!) === target) candidates.push(i);
  }
  if (candidates.length === 0) return null;
  if (candidates.length === 1) return { oldIndex: candidates[0]!, byContext: false };
  const oldAll = [...input.before.old, ...input.oldLines, ...input.after.old];
  const newAll = [...input.before.new, ...input.newLines, ...input.after.new];
  const mine = neighboursOf(newAll, input.before.new.length + input.tracked, same);
  let best = -1;
  let bestIndex = -1;
  let tie = false;
  for (const candidate of candidates) {
    const theirs = neighboursOf(oldAll, input.before.old.length + candidate, same);
    let score = 0;
    for (let k = 0; k < NEIGHBOURS; k++) {
      if (mine.up[k] !== undefined && mine.up[k] === theirs.up[k]) score++;
      if (mine.down[k] !== undefined && mine.down[k] === theirs.down[k]) score++;
    }
    if (score > best) {
      best = score;
      bestIndex = candidate;
      tie = false;
    } else if (score === best) tie = true;
  }
  return tie ? "ambiguous" : { oldIndex: bestIndex, byContext: true };
};

/** The old lines tier 3 scores: at most 200, those sharing tokens first. */
const candidateWindow = (
  tokens: readonly string[],
  oldLength: number,
  newLength: number,
  tracked: number,
  oldTokens: (i: number) => string[],
): number[] => {
  const projected = newLength > 0 ? (tracked * oldLength) / newLength : 0;
  const distance = (i: number): number => Math.abs(i - projected);
  // Lines sharing tokens with the tracked line first (most shared first), so a
  // long hunk never leaves the right line out; then the nearest by position,
  // for matches made only of similar identifiers.
  const mine = new Set(tokens);
  const shared = new Map<number, number>();
  for (let i = 0; i < oldLength; i++) {
    let count = 0;
    for (const token of new Set(oldTokens(i))) if (mine.has(token)) count++;
    if (count > 0) shared.set(i, count);
  }
  const chosen = [...shared.keys()]
    .toSorted((a, b) => shared.get(b)! - shared.get(a)! || distance(a) - distance(b) || a - b)
    .slice(0, MAX_CANDIDATES);
  // Every line scoring like a chosen one comes with it: the cut must never
  // leave out the twin that makes a match ambiguous.
  const signature = (i: number): string => oldTokens(i).toSorted().join("\u0000");
  const picked = new Set(chosen);
  const twinsOf = new Set(chosen.map(signature));
  for (const i of shared.keys()) {
    if (!picked.has(i) && twinsOf.has(signature(i))) {
      chosen.push(i);
      picked.add(i);
    }
  }
  const nearest = Array.from({ length: oldLength }, (_, i) => i)
    .filter((i) => !picked.has(i))
    .toSorted((a, b) => distance(a) - distance(b) || a - b)
    .slice(0, MAX_CANDIDATES - chosen.length);
  return [...chosen, ...nearest].toSorted((a, b) => a - b);
};

interface Ranked {
  index: number;
  score: number;
}

/** Candidates by score, best first; ties to the earlier old line. */
const rank = (
  tokens: readonly string[],
  window: readonly number[],
  oldTokens: (i: number) => string[],
): Ranked[] =>
  window
    .map((index) => ({ index, score: similarity(tokens, oldTokens(index)) }))
    .toSorted((a, b) => b.score - a.score || a.index - b.index);

/** Tier 3: similarity, with joins recognised before the margin decision. */
const similarityTier = (input: CorrespondenceInput): PreviousLine => {
  const tokens = informativeTokens(input.newLines[input.tracked]!);
  if (tokens.length === 0) return { kind: "no-match" };
  const tokenCache = new Map<number, string[]>();
  const oldTokens = (i: number): string[] => {
    let cached = tokenCache.get(i);
    if (!cached) {
      cached = informativeTokens(input.oldLines[i]!);
      tokenCache.set(i, cached);
    }
    return cached;
  };
  const window = candidateWindow(
    tokens,
    input.oldLines.length,
    input.newLines.length,
    input.tracked,
    oldTokens,
  );
  const ranked = rank(tokens, window, oldTokens);
  const best = ranked[0];
  if (!best || best.score === 0) return { kind: "no-match" };
  const bestTokens = new Set(oldTokens(best.index));

  // Joined: other old lines each holding at least two tracked tokens the
  // best line lacks, together covering the tracked line well enough.
  // Identical old lines are one contributor: a duplicated line brings nothing new.
  const seen = new Set([oldTokens(best.index).join("\u0000")]);
  const contributors = ranked.slice(1).filter((candidate) => {
    const signature = oldTokens(candidate.index).join("\u0000");
    if (seen.has(signature)) return false;
    const theirs = new Set(oldTokens(candidate.index));
    let distinct = 0;
    for (const token of new Set(tokens)) {
      if (!bestTokens.has(token) && theirs.has(token)) distinct++;
    }
    if (distinct < 2) return false;
    seen.add(signature);
    return true;
  });
  if (contributors.length > 0) {
    const union = [best, ...contributors].flatMap((c) => oldTokens(c.index));
    if (similarity(tokens, union) >= BAR) {
      return {
        kind: "matched",
        oldIndex: best.index,
        confidence: "likely",
        shape: "joined",
        joinedCount: 1 + contributors.length,
        whitespaceOnly: false,
      };
    }
  }

  // The old line was split: another new line nearby has it as its best
  // match, is mostly made of its tokens, and brings tokens of it the tracked
  // line lacks (a nearby `return x;` reusing a name is not a half).
  const otherHalf = (): boolean => {
    const from = Math.max(0, input.tracked - SPLIT_WINDOW);
    const to = Math.min(input.newLines.length - 1, input.tracked + SPLIT_WINDOW);
    const mine = new Set(tokens);
    const source = oldTokens(best.index);
    for (let j = from; j <= to; j++) {
      if (j === input.tracked) continue;
      const theirs = informativeTokens(input.newLines[j]!);
      const novel = theirs.filter((token) => !mine.has(token));
      if (novel.length === 0) continue;
      if (rank(theirs, window, oldTokens)[0]?.index !== best.index) continue;
      if (containment(theirs, source) >= CONTAINMENT && containment(novel, source) >= CONTAINMENT) {
        return true;
      }
    }
    return false;
  };

  const runnerUp = ranked[1]?.score ?? 0;
  if (best.score >= BAR) {
    if (best.score - runnerUp >= MARGIN) {
      return {
        kind: "matched",
        oldIndex: best.index,
        confidence: "likely",
        shape: otherHalf() ? "split" : "line",
        whitespaceOnly: false,
      };
    }
    return best.score === runnerUp ? { kind: "ambiguous" } : { kind: "no-match" };
  }
  // Below the bar, a short half of a split still names its line: all of its
  // tokens are in it, and the line's other half matches it outright.
  if (
    best.score - runnerUp >= MARGIN &&
    containment(tokens, oldTokens(best.index)) >= CONTAINMENT &&
    otherHalf()
  ) {
    return {
      kind: "matched",
      oldIndex: best.index,
      confidence: "likely",
      shape: "split",
      whitespaceOnly: false,
    };
  }
  return { kind: "no-match" };
};

/** Which old line of the hunk is the tracked new line's previous version. */
export const previousLine = (input: CorrespondenceInput): PreviousLine => {
  if (input.oldLines.length === 0) return { kind: "insertion" };

  const exact = equalTier(input, (line) => line);
  if (exact === "ambiguous") return { kind: "ambiguous" };
  if (exact) {
    return {
      kind: "matched",
      oldIndex: exact.oldIndex,
      confidence: exact.byContext ? "context" : "exact",
      shape: "line",
      whitespaceOnly: false,
    };
  }
  const loose = equalTier(input, normalizer(input.whitespace));
  if (loose === "ambiguous") return { kind: "ambiguous" };
  if (loose) {
    return {
      kind: "matched",
      oldIndex: loose.oldIndex,
      confidence: loose.byContext ? "context" : "whitespace",
      shape: "line",
      whitespaceOnly: true,
    };
  }
  if (input.oldLines.length > MAX_SIDE_LINES || input.newLines.length > MAX_SIDE_LINES) {
    return { kind: "too-large" };
  }
  return similarityTier(input);
};
