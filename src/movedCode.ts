import { createHash } from "node:crypto";
import type { CodeMove, CodeMoveSymbol, DiffFile, MoveLocation } from "@purr/api-types";
import {
  detectSymbolMoves,
  PREPASS_WALL_CLOCK_SHARE,
  type FileChangedLines,
  type HunkLineSpan,
  type MoveOutlinesMap,
  type SymbolMovePrepassResult,
} from "./symbolMoves.ts";

declare module "@purr/api-types" {
  interface CodeMove {
    groupId?: string;
    groupRole?: "source" | "target";
    groupSize?: number;
  }
}

/**
 * Version identifier for the move detection algorithm.
 *
 * This identifier forms part of the on-disk cache key
 * (`PURR_CACHE_DIR/moves/<repo>/<base>-<head>-<detectorVersion>.json`).
 * When this version changes, all prior cached move results are invalidated wholesale.
 *
 * BUMP RULE:
 * Part of the on-disk cache key, so changing it retires every stale entry at once.
 *
 * "v1" is the released version. Bump it whenever a change could alter detection
 * output for identical input:
 * - matching algorithm changes (boundary affix rules, token snapping, LCS thresholds)
 * - phase budget presets, sorting or tie-breaking
 * - group detection (copies, consolidations) or claiming rules
 * - move id generation
 *
 * A stale entry is served as current with no indication it is old, so a reviewer sees
 * a previous analysis and cannot tell. That is why this is a guard rather than a habit:
 * `test/detectorVersion.test.ts` hashes the detector source and fails when it changes,
 * forcing the question to be answered rather than remembered.
 *
 * If the change is cosmetic, update DETECTOR_SOURCE_HASH alone.
 */
export const DETECTOR_VERSION = "v27";

/**
 * Expected cryptographic SHA-256 hash of detector source files (`src/movedCode.ts`, `src/moveWorker.ts`, `src/symbolMoves.ts`, `src/outlinesForMoves.ts`, `src/gitPins.ts`), of the files that build its input (`DERIVATION_FILES` in the test) and of its `git diff` arguments.
 *
 * GUARD:
 * A guard test in `test/detectorVersion.test.ts` validates that the actual source hash matches
 * this constant. If detector source is edited without updating this hash, the test fails
 * and instructs the author to determine whether detection output changed:
 * - If output CAN change: bump DETECTOR_VERSION and update DETECTOR_SOURCE_HASH.
 * - If the change is cosmetic: update DETECTOR_SOURCE_HASH and keep the version.
 */
export const DETECTOR_SOURCE_HASH =
  "367926a2f9788de44c968b574b75353e9ce398ea056402df9b5766a181f99d12";

export interface MoveDetectionOptions {
  /** Minimum number of contiguous lines required to form a move candidate. Defaults to 3. */
  minLines?: number;
  /** Maximum number of candidate pairs to evaluate across all passes. Defaults to 1,000 in Phase A, 100,000 in Phase B. */
  maxCandidates?: number;
  /** Maximum number of moves to return before stopping. Defaults to 500 in Phase A, 2,000 in Phase B. */
  maxMoves?: number;
  /** Maximum total diff lines allowed in a single file before it is skipped. Defaults to 25,000 in both phases. */
  maxDiffLinesPerFile?: number;
  /** Maximum time budget in milliseconds for detection. Defaults to 300 ms in Phase A, 30,000 ms in Phase B. */
  maxTimeMs?: number;
  /** Clock used for wall-clock budgets. Defaults to `Date.now`; tests inject a fake clock. */
  now?: () => number;
  /** Minimum similarity ratio [0.0 - 1.0] for lightly edited code moves. Defaults to 0.75. */
  minSimilarity?: number;
  /** Maximum number of files in scope to analyse before skipping excess files. Defaults to 5,000 in both phases. */
  maxFiles?: number;
}

export interface MovePhaseOptions extends MoveDetectionOptions {
  maxDiffLinesPerFile: number;
  maxFiles: number;
  maxTimeMs: number;
  maxCandidates: number;
  maxMoves: number;
  minLines: number;
  minSimilarity: number;
}

/**
 * Phase A presets: Fast, synchronous pass for initial review rendering.
 * Wall clock capped at 300 ms and candidates at 1,000 to keep the initial response fast.
 * Scope caps (25,000 lines/file and 5,000 files) are deliberately IDENTICAL to Phase B
 * so that file inclusion decisions do not change between phases.
 */
export const PHASE_A_OPTIONS: Readonly<MovePhaseOptions> = Object.freeze({
  minLines: 3,
  minSimilarity: 0.75,
  maxDiffLinesPerFile: 25_000,
  maxFiles: 5_000,
  maxTimeMs: 300,
  maxCandidates: 1_000,
  maxMoves: 500,
});

/**
 * Phase B presets: Comprehensive background pass.
 * Extended 30s wall clock, 100,000 candidate evaluations, and up to 2,000 emitted moves.
 * Scope caps (25,000 lines/file and 5,000 files) are deliberately IDENTICAL to Phase A
 * so that file inclusion decisions do not change between phases.
 */
export const PHASE_B_OPTIONS: Readonly<MovePhaseOptions> = Object.freeze({
  minLines: 3,
  minSimilarity: 0.75,
  maxDiffLinesPerFile: 25_000,
  maxFiles: 5_000,
  maxTimeMs: 30_000,
  maxCandidates: 100_000,
  maxMoves: 2_000,
});

/** Default options for detectMoves when options are omitted. Alias for PHASE_A_OPTIONS. */
export const DEFAULT_OPTIONS: Readonly<MovePhaseOptions> = PHASE_A_OPTIONS;

export const MAX_SKIPPED_PATHS = 10;

/**
 * Maximum destination count for a single copy group (1 -> N).
 * Groups exceeding this cap are suppressed entirely rather than truncated,
 * as excessive duplication indicates repetitive pattern or boilerplate rather
 * than a true code move.
 */
export const MAX_COPY_TARGET_COUNT = 3;

/**
 * Language-agnostic stoplist of common keywords and control flow tokens
 * ignored when calculating identifier diversity for copy groups.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: identifier stoplist
export const IDENTIFIER_STOPLIST: ReadonlySet<string> = new Set([
  "async",
  "await",
  "catch",
  "const",
  "err",
  "error",
  "false",
  "function",
  "if",
  "let",
  "new",
  "null",
  "result",
  "return",
  "this",
  "throw",
  "true",
  "try",
  "undefined",
  "var",
]);

export interface MoveDetectionResult {
  moves: CodeMove[];
  /**
   * True if this detection run was curtailed (stopped early or skipped files)
   * by hitting any budget or cap:
   * - Per-file diff line cap (`maxDiffLinesPerFile`)
   * - Total files in scope cap (`maxFiles`)
   * - Wall clock timeout (`maxTimeMs`)
   * - Candidate pair evaluations (`maxCandidates`)
   * - Move count limit (`maxMoves`)
   *
   * CONTRACT FOR CALLERS / SERVICE LAYER:
   * In the external API (`MovesResponse`), `limited` represents whether the FINAL phase
   * hit a hard ceiling. A curtailed Phase A run is normal and by design; callers serving
   * Phase A must publish `limited: false` while `complete: false`.
   * When the final phase (Phase B) completes, callers should publish `limited: result.curtailed`.
   */
  curtailed: boolean;
  /**
   * Indicates whether this detection run hit a ceiling.
   * On `MoveDetectionResult`, this is equivalent to `curtailed` ("this run hit a ceiling").
   * Preserved for backwards compatibility with callers expecting `limited` on detection results.
   * Callers publishing API responses must follow the contract documented on `curtailed`.
   */
  limited: boolean;
  /**
   * Total number of files excluded from analysis because a limit or budget was hit
   * (e.g. per-file diff line cap `maxDiffLinesPerFile`, or total files cap `maxFiles`).
   * Structural non-events like binary files or pure renames without hunks are
   * excluded by nature and do not count toward this total.
   */
  skippedFiles: number;
  /**
   * Sample of paths of files excluded from analysis because a limit was hit,
   * capped at 10 entries. When skippedFiles exceeds 10, skippedPaths contains
   * the first 10 excluded paths (i.e. skippedPaths.length < skippedFiles indicates truncation).
   */
  skippedPaths: string[];
}

export interface MoveDetectionProgress {
  /** Cumulative moves discovered so far. Append-only: never shrinks between callbacks. */
  moves: CodeMove[];
  /** The pass that just completed: 1 exact, 2 indentation-adjusted, 3 lightly edited. */
  pass: 1 | 2 | 3;
}

export type MoveProgressCallback = (progress: MoveDetectionProgress) => void;

interface IndexedLine {
  lineNumber: number;
  text: string;
  trimmed: string;
  trimStarted: string;
}

interface SegmentAlignment {
  dToA: Int32Array;
  aToD: Int32Array;
  pairedCount: number;
}

interface HunkSegment {
  segmentId: number;
  fileId: number;
  dels: IndexedLine[];
  adds: IndexedLine[];
  /** The change block of each line in `dels` / `adds` (see `LineRun.blockId`); -1 for context. */
  delBlocks: number[];
  addBlocks: number[];
  alignment?: SegmentAlignment;
}

interface LineRun {
  runId: number;
  fileId: number;
  path: string;
  hunkId: number;
  segment: HunkSegment;
  segmentOffset: number;
  /**
   * The change block the run sits in: the removed and added lines between two unchanged rows of
   * the diff as shown. Lines in one block are shown together; an unchanged row between two
   * blocks keeps them apart.
   */
  blockId: number;
  hunkOldStart: number;
  hunkNewStart: number;
  lines: IndexedLine[];
  claimed: boolean[];
}

interface MatchCandidate {
  delRunIdx: number;
  delStart: number;
  delEnd: number;
  addRunIdx: number;
  addStart: number;
  addEnd: number;
  length: number;
  kind: "exact" | "edited";
  score: number;
}

function formatLocationKey(loc: MoveLocation): string {
  const start =
    loc.startColumn !== undefined ? `${loc.startLine}:${loc.startColumn}` : `${loc.startLine}`;
  const end = loc.endColumn !== undefined ? `${loc.endLine}:${loc.endColumn}` : `${loc.endLine}`;
  return `${loc.path}:${start}-${end}`;
}

export function computeMoveId(source: MoveLocation, target: MoveLocation): string {
  return createHash("sha256")
    .update(`${formatLocationKey(source)}->${formatLocationKey(target)}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Computes a stable group ID shared by all destination pairs in a 1 -> N copy group.
 */
export function computeCopyGroupId(source: MoveLocation): string {
  return createHash("sha256")
    .update(`copy:${formatLocationKey(source)}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Computes a stable group ID shared by all source pairs in an N -> 1 fan-in consolidation group.
 */
export function computeFanInGroupId(target: MoveLocation): string {
  return createHash("sha256")
    .update(`fanin:${formatLocationKey(target)}`)
    .digest("hex")
    .slice(0, 16);
}

export interface MoveGroupInfo {
  groupId: string;
  groupRole: "source" | "target";
  groupSize: number;
}

/**
 * Returns the group metadata for a move if it belongs to a multi-endpoint group (fan-out copy
 * or fan-in consolidation), or null if it is an ordinary single-pair move.
 *
 * Handles both generalised group fields (groupId, groupRole, groupSize) and legacy
 * group fields, so callers work across every group shape.
 */
export function getMoveGroup(move: CodeMove): MoveGroupInfo | null {
  const groupId = move.groupId;
  const groupSize = move.groupSize;
  if (!groupId || !groupSize || groupSize <= 1) {
    return null;
  }
  const groupRole: "source" | "target" = move.groupRole ?? "source";
  return {
    groupId,
    groupRole,
    groupSize,
  };
}

/**
 * Authoritative predicate testing whether a CodeMove is part of a multi-endpoint group
 * (either 1 -> N fan-out copy group, or N -> 1 fan-in consolidation group).
 * Single-pair moves return false.
 */
export function isGroupMove(move: CodeMove): boolean {
  return getMoveGroup(move) !== null;
}

const COMMENT_LINE = /^(\/\/.*|\/\*.*\*\/|\*.*|#.*|--.*)$/;

// Keywords that name nothing in the code. Alone on a line (but for a trailing `;` or `:`), one
// is not substantive.
const NAMELESS_KEYWORDS = "break|continue|return|else|default|pass|nil|null";
const LONE_KEYWORD_LINE = new RegExp(`^(?:${NAMELESS_KEYWORDS})[;:]?$`);

// A line of only nameless or block keywords, brackets, `:` and `;`, such as `} else {`,
// `return (` or `default: {`. It still counts within an identical run, where braces on their own
// lines can leave `try` or `catch` alone, but cannot seed a lightly edited match.
const KEYWORD_LINE = new RegExp(
  `^[\\s{}()[\\]:;]*(?:(?:${NAMELESS_KEYWORDS}|try|catch|finally|do)\\b[\\s{}()[\\]:;]*)+$`,
);

function isSubstantive(trimmed: string): boolean {
  if (trimmed.length < 2) return false;
  // Punctuation and brackets only
  if (/^[{}()[\];,.<>:=+\-*/%&|^!~?]+$/.test(trimmed)) return false;
  if (LONE_KEYWORD_LINE.test(trimmed)) return false;
  if (COMMENT_LINE.test(trimmed)) return false;
  // Must contain some identifier / alphanumeric chars
  return /[a-zA-Z0-9_]{2,}/.test(trimmed);
}

/**
 * A substantive line that is more than nameless keywords and brackets. A lightly edited match
 * grows from one exact line by similar ones, so that seed line is its only exact evidence and
 * must identify the code; a run of exact lines is evidence as a whole and needs no such line.
 */
function isIdentifyingLine(trimmed: string): boolean {
  return isSubstantive(trimmed) && !KEYWORD_LINE.test(trimmed);
}

function hasMeaningfulContent(lines: IndexedLine[]): boolean {
  let substantiveCount = 0;
  const distinctLines = new Set<string>();
  for (const line of lines) {
    if (isSubstantive(line.trimmed)) {
      substantiveCount++;
    }
    if (line.trimmed.length > 0) {
      distinctLines.add(line.trimmed);
    }
  }
  return substantiveCount >= 2 && distinctLines.size >= 2;
}

/**
 * Counts distinct identifier tokens in the given lines, excluding stoplisted keywords.
 */
export function countDistinctIdentifiers(lines: IndexedLine[]): number {
  return identifiersIn(lines.map((line) => line.text)).size;
}

/** Distinct identifier tokens in the given texts, excluding stoplisted keywords. */
function identifiersIn(texts: string[]): Set<string> {
  const distinct = new Set<string>();
  for (const text of texts) {
    const tokens = text.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g);
    if (tokens) {
      for (const token of tokens) {
        if (!IDENTIFIER_STOPLIST.has(token)) {
          distinct.add(token);
        }
      }
    }
  }
  return distinct;
}

/**
 * Evaluates whether a candidate block meets the strict identifier diversity threshold
 * required for 1 -> N fan-out (copy groups).
 */
export function hasFanOutIdentifierDiversity(lines: IndexedLine[]): boolean {
  const distinctCount = countDistinctIdentifiers(lines);
  const minRequired = Math.max(3, Math.ceil(lines.length * 0.6));
  return distinctCount >= minRequired;
}

function getLongestCommonSuffix(a: string, b: string): string {
  let len = 0;
  const maxLen = Math.min(a.length, b.length);
  while (len < maxLen && a[a.length - 1 - len] === b[b.length - 1 - len]) {
    len++;
  }
  return a.slice(a.length - len);
}

function getLongestCommonPrefix(a: string, b: string): string {
  let len = 0;
  const maxLen = Math.min(a.length, b.length);
  while (len < maxLen && a[len] === b[len]) {
    len++;
  }
  return a.slice(0, len);
}

function isIdChar(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

function isOpeningBracket(ch: string): boolean {
  return ch === "(" || ch === "[" || ch === "{" || ch === "<";
}

function isClosingBracket(ch: string): boolean {
  return ch === ")" || ch === "]" || ch === "}" || ch === ">";
}

function isQuote(ch: string): boolean {
  return ch === '"' || ch === "'" || ch === "`";
}

function snapLeadingAffix(rawSuffix: string, lineA: string, lineB: string): string {
  let suffix = rawSuffix;
  while (suffix.length > 0) {
    const prevA = lineA.length > suffix.length ? lineA[lineA.length - suffix.length - 1]! : "";
    const prevB = lineB.length > suffix.length ? lineB[lineB.length - suffix.length - 1]! : "";
    const prevIsId = (prevA !== "" && isIdChar(prevA)) || (prevB !== "" && isIdChar(prevB));

    // Stop when affix begins with opening bracket, quote, or an identifier character not preceded by an identifier character
    if (
      isOpeningBracket(suffix[0]!) ||
      isQuote(suffix[0]!) ||
      (isIdChar(suffix[0]!) && !prevIsId)
    ) {
      break;
    }

    const prevLen = suffix.length;

    // 1. If the affix's first character is an identifier character and the character immediately
    // preceding the affix is ALSO an identifier character on EITHER side, drop the entire leading identifier/number run
    if (isIdChar(suffix[0]!) && prevIsId) {
      let i = 0;
      while (i < suffix.length && isIdChar(suffix[i]!)) {
        i++;
      }
      suffix = suffix.slice(i);
    }

    // 2. Drop leading whitespace
    let ws = 0;
    while (ws < suffix.length && /\s/.test(suffix[ws]!)) {
      ws++;
    }
    if (ws > 0) {
      suffix = suffix.slice(ws);
    }

    // 3. If the affix now begins with a run of operator/punctuation characters that is not an opening bracket and not a quote, drop that run
    if (
      suffix.length > 0 &&
      !isIdChar(suffix[0]!) &&
      !isOpeningBracket(suffix[0]!) &&
      !isQuote(suffix[0]!) &&
      !/\s/.test(suffix[0]!)
    ) {
      let op = 0;
      while (
        op < suffix.length &&
        !isIdChar(suffix[op]!) &&
        !isOpeningBracket(suffix[op]!) &&
        !isQuote(suffix[op]!) &&
        !/\s/.test(suffix[op]!)
      ) {
        op++;
      }
      suffix = suffix.slice(op);
    }

    if (suffix.length === prevLen) {
      break;
    }
  }

  return suffix;
}

function snapTrailingAffix(
  rawPrefix: string,
  lineA: string,
  lineB: string,
  wsA: number,
  wsB: number,
): string {
  let prefix = rawPrefix;
  while (prefix.length > 0) {
    const nextA = wsA + prefix.length < lineA.length ? lineA[wsA + prefix.length]! : "";
    const nextB = wsB + prefix.length < lineB.length ? lineB[wsB + prefix.length]! : "";
    const nextIsId = (nextA !== "" && isIdChar(nextA)) || (nextB !== "" && isIdChar(nextB));

    const last = prefix[prefix.length - 1]!;
    if (isClosingBracket(last) || isQuote(last) || last === ";" || (isIdChar(last) && !nextIsId)) {
      break;
    }

    const prevLen = prefix.length;

    // 1. If affix's last character is an identifier character and the character immediately
    // following the affix is ALSO an identifier character on either side, retreat past that trailing identifier run
    if (isIdChar(last) && nextIsId) {
      let i = prefix.length;
      while (i > 0 && isIdChar(prefix[i - 1]!)) {
        i--;
      }
      prefix = prefix.slice(0, i);
    }

    // 2. Drop trailing whitespace
    let ws = prefix.length;
    while (ws > 0 && /\s/.test(prefix[ws - 1]!)) {
      ws--;
    }
    if (ws < prefix.length) {
      prefix = prefix.slice(0, ws);
    }

    // 3. If affix now ends with a run of operator/punctuation characters that is not closing bracket, quote, or ;, drop that run
    if (
      prefix.length > 0 &&
      !isIdChar(prefix[prefix.length - 1]!) &&
      !isClosingBracket(prefix[prefix.length - 1]!) &&
      !isQuote(prefix[prefix.length - 1]!) &&
      prefix[prefix.length - 1]! !== ";" &&
      !/\s/.test(prefix[prefix.length - 1]!)
    ) {
      let op = prefix.length;
      while (
        op > 0 &&
        !isIdChar(prefix[op - 1]!) &&
        !isClosingBracket(prefix[op - 1]!) &&
        !isQuote(prefix[op - 1]!) &&
        prefix[op - 1]! !== ";" &&
        !/\s/.test(prefix[op - 1]!)
      ) {
        op--;
      }
      prefix = prefix.slice(0, op);
    }

    if (prefix.length === prevLen) {
      break;
    }
  }

  return prefix;
}

export function qualifiesBoundaryAffix(
  affix: string,
  lenA: number,
  lenB: number,
  matchedLenA: number,
  matchedLenB: number,
): boolean {
  const nonWsCount = affix.replace(/\s/g, "").length;
  if (nonWsCount < 4) return false;
  // Must have non-empty remainder on at least one side; refuse when neither side has a remainder
  if (lenA <= matchedLenA && lenB <= matchedLenB) return false;
  if (!isSubstantive(affix.trim())) return false;
  if (!/[a-zA-Z_][a-zA-Z0-9_]+/.test(affix)) return false;
  return true;
}

function claimCandidateWithBoundaries(
  dRun: LineRun,
  cand: Pick<MatchCandidate, "delStart" | "delEnd" | "addStart" | "addEnd" | "kind">,
  aRun: LineRun,
  /** Whether the boundary lines at these run indices may be absorbed (all by default). */
  mayAbsorb: (delIdx: number, addIdx: number) => boolean = () => true,
): CodeMove {
  for (let i = cand.delStart; i <= cand.delEnd; i++) dRun.claimed[i] = true;
  for (let j = cand.addStart; j <= cand.addEnd; j++) aRun.claimed[j] = true;

  let delStartLine = dRun.lines[cand.delStart]!.lineNumber;
  let addStartLine = aRun.lines[cand.addStart]!.lineNumber;
  let delStartColumn: number | undefined;
  let addStartColumn: number | undefined;

  let delEndLine = dRun.lines[cand.delEnd]!.lineNumber;
  let addEndLine = aRun.lines[cand.addEnd]!.lineNumber;
  let delEndColumn: number | undefined;
  let addEndColumn: number | undefined;

  // Leading boundary absorption (at most one line)
  if (
    cand.delStart > 0 &&
    cand.addStart > 0 &&
    !dRun.claimed[cand.delStart - 1] &&
    !aRun.claimed[cand.addStart - 1] &&
    mayAbsorb(cand.delStart - 1, cand.addStart - 1)
  ) {
    const delPrev = dRun.lines[cand.delStart - 1]!.text;
    const addPrev = aRun.lines[cand.addStart - 1]!.text;
    const rawSuffix = getLongestCommonSuffix(delPrev, addPrev);
    const suffix = snapLeadingAffix(rawSuffix, delPrev, addPrev);

    if (
      qualifiesBoundaryAffix(suffix, delPrev.length, addPrev.length, suffix.length, suffix.length)
    ) {
      dRun.claimed[cand.delStart - 1] = true;
      aRun.claimed[cand.addStart - 1] = true;
      delStartLine = dRun.lines[cand.delStart - 1]!.lineNumber;
      addStartLine = aRun.lines[cand.addStart - 1]!.lineNumber;
      if (delPrev.length > suffix.length) {
        delStartColumn = delPrev.length - suffix.length + 1;
      }
      if (addPrev.length > suffix.length) {
        addStartColumn = addPrev.length - suffix.length + 1;
      }
    }
  }

  // Trailing boundary absorption (at most one line)
  if (
    cand.delEnd + 1 < dRun.lines.length &&
    cand.addEnd + 1 < aRun.lines.length &&
    !dRun.claimed[cand.delEnd + 1] &&
    !aRun.claimed[cand.addEnd + 1] &&
    mayAbsorb(cand.delEnd + 1, cand.addEnd + 1)
  ) {
    const delNext = dRun.lines[cand.delEnd + 1]!.text;
    const addNext = aRun.lines[cand.addEnd + 1]!.text;

    // Tolerate differing leading whitespace on re-indented moves
    let wsA = 0;
    while (wsA < delNext.length && /\s/.test(delNext[wsA]!)) {
      wsA++;
    }
    let wsB = 0;
    while (wsB < addNext.length && /\s/.test(addNext[wsB]!)) {
      wsB++;
    }

    const contentA = delNext.slice(wsA);
    const contentB = addNext.slice(wsB);
    const rawPrefix = getLongestCommonPrefix(contentA, contentB);
    const prefix = snapTrailingAffix(rawPrefix, delNext, addNext, wsA, wsB);

    const matchedLenA = wsA + prefix.length;
    const matchedLenB = wsB + prefix.length;

    if (qualifiesBoundaryAffix(prefix, delNext.length, addNext.length, matchedLenA, matchedLenB)) {
      dRun.claimed[cand.delEnd + 1] = true;
      aRun.claimed[cand.addEnd + 1] = true;
      delEndLine = dRun.lines[cand.delEnd + 1]!.lineNumber;
      addEndLine = aRun.lines[cand.addEnd + 1]!.lineNumber;
      if (delNext.length > matchedLenA) {
        delEndColumn = matchedLenA;
      }
      if (addNext.length > matchedLenB) {
        addEndColumn = matchedLenB;
      }
    }
  }

  const source: MoveLocation = {
    path: dRun.path,
    startLine: delStartLine,
    endLine: delEndLine,
    ...(delStartColumn !== undefined ? { startColumn: delStartColumn } : {}),
    ...(delEndColumn !== undefined ? { endColumn: delEndColumn } : {}),
  };

  const target: MoveLocation = {
    path: aRun.path,
    startLine: addStartLine,
    endLine: addEndLine,
    ...(addStartColumn !== undefined ? { startColumn: addStartColumn } : {}),
    ...(addEndColumn !== undefined ? { endColumn: addEndColumn } : {}),
  };

  return {
    id: computeMoveId(source, target),
    source,
    target,
    kind: cand.kind,
  };
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  let curr = Array.from({ length: b.length + 1 }, () => 0);

  for (let i = 0; i < a.length; i++) {
    curr[0] = i + 1;
    const aChar = a[i];
    for (let j = 0; j < b.length; j++) {
      const cost = aChar === b[j] ? 0 : 1;
      curr[j + 1] = Math.min((curr[j] ?? 0) + 1, (prev[j + 1] ?? 0) + 1, (prev[j] ?? 0) + cost);
    }
    const temp = prev;
    prev = curr;
    curr = temp;
  }

  return prev[b.length] ?? b.length;
}

const MAX_LINE_CMP_LEN = 120;
const MAX_LCS_CELLS = 2500;

function isLineSimilar(s1: string, s2: string): boolean {
  if (s1 === s2) return true;
  const len1 = s1.length;
  const len2 = s2.length;
  const maxLen = Math.max(len1, len2);
  if (maxLen === 0) return true;
  if (Math.abs(len1 - len2) > maxLen * 0.4) return false;
  if (maxLen > MAX_LINE_CMP_LEN) return false;
  const dist = levenshtein(s1, s2);
  return (maxLen - dist) / maxLen >= 0.6;
}

function linesMatchForAlignment(d: IndexedLine, a: IndexedLine, allowSimilar: boolean): boolean {
  if (!allowSimilar) {
    return d.trimStarted === a.trimStarted;
  }
  return (
    d.trimStarted === a.trimStarted ||
    d.trimmed === a.trimmed ||
    (d.trimmed.length > 0 && a.trimmed.length > 0 && isLineSimilar(d.trimmed, a.trimmed))
  );
}

/**
 * Single monotonic line-alignment primitive shared by hunk in-place alignment,
 * internal-gap / fragment-bridge similarity gating (`computeLcs`), and retained-source
 * fidelity checks (`countExactTrimStartOverlap`).
 *
 * Uses prefix/suffix trimming first (so matching outer bodies cost O(N)), Patience LIS
 * on unique substantive `trimStarted` anchors when the interior exceeds `MAX_LCS_CELLS`,
 * and bounded DP within each sub-interval.
 */
function alignLineSlices(
  dLines: IndexedLine[],
  aLines: IndexedLine[],
  allowSimilar: boolean,
  recordPairs: boolean,
): SegmentAlignment {
  const m = dLines.length;
  const n = aLines.length;
  const dToA = recordPairs ? new Int32Array(m).fill(-1) : new Int32Array(0);
  const aToD = recordPairs ? new Int32Array(n).fill(-1) : new Int32Array(0);
  let pairedCount = 0;

  if (m === 0 || n === 0) {
    return { dToA, aToD, pairedCount: 0 };
  }

  const pair = (di: number, ai: number): void => {
    if (recordPairs) {
      dToA[di] = ai;
      aToD[ai] = di;
    }
    pairedCount++;
  };

  // Partition by Patience LIS on unique substantive `trimStarted` lines when recording
  // pairs (so unique lines disambiguate swapped/sibling blocks before non-unique `}`
  // suffix lines can tie-break the wrong way) or when `m * n` exceeds `MAX_LCS_CELLS`.
  const anchors: Array<readonly [number, number]> = [];
  if (recordPairs || m * n > MAX_LCS_CELLS) {
    const dUnique = new Map<string, number>();
    for (let i = 0; i < m; i++) {
      const line = dLines[i]!;
      if (!isSubstantive(line.trimmed)) continue;
      dUnique.set(line.trimStarted, dUnique.has(line.trimStarted) ? -1 : i);
    }
    const aUnique = new Map<string, number>();
    for (let j = 0; j < n; j++) {
      const line = aLines[j]!;
      if (!isSubstantive(line.trimmed)) continue;
      aUnique.set(line.trimStarted, aUnique.has(line.trimStarted) ? -1 : j);
    }

    const uniquePairs: Array<readonly [number, number]> = [];
    for (let i = 0; i < m; i++) {
      const line = dLines[i]!;
      if (dUnique.get(line.trimStarted) !== i) continue;
      const j = aUnique.get(line.trimStarted);
      if (j !== undefined && j >= 0) {
        uniquePairs.push([i, j]);
      }
    }

    if (uniquePairs.length > 0) {
      const tails: number[] = [];
      const tailIdx: number[] = [];
      const prev = new Int32Array(uniquePairs.length).fill(-1);

      for (let k = 0; k < uniquePairs.length; k++) {
        const target = uniquePairs[k]![1];
        let lo = 0;
        let hi = tails.length;
        while (lo < hi) {
          const mid = (lo + hi) >> 1;
          if (tails[mid]! < target) lo = mid + 1;
          else hi = mid;
        }
        tails[lo] = target;
        tailIdx[lo] = k;
        if (lo > 0) prev[k] = tailIdx[lo - 1]!;
      }

      let cur = tailIdx[tails.length - 1]!;
      while (cur >= 0) {
        anchors.push(uniquePairs[cur]!);
        cur = prev[cur]!;
      }
      anchors.reverse();
    }
  }

  let prevD = 0;
  let prevA = 0;
  for (let idx = 0; idx <= anchors.length; idx++) {
    const endD = idx < anchors.length ? anchors[idx]![0] : m;
    const endA = idx < anchors.length ? anchors[idx]![1] : n;

    let dFrom = prevD;
    let dTo = endD;
    let aFrom = prevA;
    let aTo = endA;

    while (
      dFrom < dTo &&
      aFrom < aTo &&
      dLines[dFrom]!.trimStarted === aLines[aFrom]!.trimStarted
    ) {
      pair(dFrom++, aFrom++);
    }
    while (
      dFrom < dTo &&
      aFrom < aTo &&
      dLines[dTo - 1]!.trimStarted === aLines[aTo - 1]!.trimStarted
    ) {
      pair(--dTo, --aTo);
    }

    const dm = dTo - dFrom;
    const am = aTo - aFrom;
    if (dm > 0 && am > 0) {
      if (dm * am <= MAX_LCS_CELLS) {
        if (recordPairs) {
          const dp: Uint16Array[] = Array.from({ length: dm + 1 }, () => new Uint16Array(am + 1));
          for (let i = 0; i < dm; i++) {
            const dLine = dLines[dFrom + i]!;
            const prevRow = dp[i]!;
            const currRow = dp[i + 1]!;
            for (let j = 0; j < am; j++) {
              if (linesMatchForAlignment(dLine, aLines[aFrom + j]!, allowSimilar)) {
                currRow[j + 1] = prevRow[j]! + 1;
              } else {
                const up = prevRow[j + 1]!;
                const left = currRow[j]!;
                currRow[j + 1] = up >= left ? up : left;
              }
            }
          }
          let bi = dm;
          let bj = am;
          while (bi > 0 && bj > 0) {
            const dLine = dLines[dFrom + bi - 1]!;
            const aLine = aLines[aFrom + bj - 1]!;
            const currScore = dp[bi]![bj]!;
            const diagScore = dp[bi - 1]![bj - 1]!;
            if (currScore === diagScore + 1 && linesMatchForAlignment(dLine, aLine, allowSimilar)) {
              pair(dFrom + bi - 1, aFrom + bj - 1);
              bi--;
              bj--;
            } else if (dp[bi - 1]![bj]! >= dp[bi]![bj - 1]!) {
              bi--;
            } else {
              bj--;
            }
          }
        } else {
          let prevRow = new Uint16Array(am + 1);
          let currRow = new Uint16Array(am + 1);
          for (let i = 0; i < dm; i++) {
            const dLine = dLines[dFrom + i]!;
            currRow.fill(0);
            for (let j = 0; j < am; j++) {
              if (linesMatchForAlignment(dLine, aLines[aFrom + j]!, allowSimilar)) {
                currRow[j + 1] = prevRow[j]! + 1;
              } else {
                const up = prevRow[j + 1]!;
                const left = currRow[j]!;
                currRow[j + 1] = up >= left ? up : left;
              }
            }
            const tmp = prevRow;
            prevRow = currRow;
            currRow = tmp;
          }
          pairedCount += prevRow[am]!;
        }
      } else {
        // Linear greedy fallback for massive unanchored interiors
        const buckets = new Map<string, number[]>();
        for (let j = aFrom; j < aTo; j++) {
          const key = aLines[j]!.trimStarted;
          let list = buckets.get(key);
          if (!list) {
            list = [];
            buckets.set(key, list);
          }
          list.push(j);
        }
        const cursors = new Map<string, number>();
        let minA = aFrom;
        for (let i = dFrom; i < dTo; i++) {
          const key = dLines[i]!.trimStarted;
          const list = buckets.get(key);
          if (!list) continue;
          let c = cursors.get(key) ?? 0;
          while (c < list.length && list[c]! < minA) c++;
          if (c < list.length) {
            const chosen = list[c]!;
            pair(i, chosen);
            minA = chosen + 1;
            cursors.set(key, c + 1);
          } else {
            cursors.set(key, c);
          }
        }
      }
    }

    if (idx < anchors.length) {
      pair(endD, endA);
      prevD = endD + 1;
      prevA = endA + 1;
    }
  }

  return { dToA, aToD, pairedCount };
}

function getSegmentAlignment(segment: HunkSegment): SegmentAlignment {
  if (segment.alignment) return segment.alignment;
  const alignment = alignLineSlices(segment.dels, segment.adds, true, true);
  segment.alignment = alignment;
  return alignment;
}

function computeLcs(a: IndexedLine[], b: IndexedLine[]): number {
  return alignLineSlices(a, b, true, false).pairedCount;
}

function countExactTrimStartOverlap(dSlice: IndexedLine[], aSlice: IndexedLine[]): number {
  return alignLineSlices(dSlice, aSlice, false, false).pairedCount;
}

function longestContiguousUnpairedMatch(dSlice: IndexedLine[], aSlice: IndexedLine[]): number {
  const m = dSlice.length;
  const n = aSlice.length;
  if (m === 0 || n === 0) return 0;

  if (m * n <= MAX_LCS_CELLS) {
    let prev = new Uint16Array(n + 1);
    let curr = new Uint16Array(n + 1);
    let best = 0;
    for (let i = 0; i < m; i++) {
      const d = dSlice[i]!;
      curr.fill(0);
      for (let j = 0; j < n; j++) {
        if (linesMatchForAlignment(d, aSlice[j]!, true)) {
          const run = prev[j]! + 1;
          curr[j + 1] = run;
          if (run > best) best = run;
        }
      }
      const tmp = prev;
      prev = curr;
      curr = tmp;
    }
    return best;
  }

  const index = new Map<string, number[]>();
  for (let j = 0; j < n; j++) {
    const key = aSlice[j]!.trimStarted;
    let list = index.get(key);
    if (!list) {
      list = [];
      index.set(key, list);
    }
    list.push(j);
  }
  let best = 0;
  for (let i = 0; i < m; i++) {
    const hits = index.get(dSlice[i]!.trimStarted);
    if (!hits) continue;
    for (const j of hits) {
      if (i > 0 && j > 0 && dSlice[i - 1]!.trimStarted === aSlice[j - 1]!.trimStarted) {
        continue;
      }
      let len = 1;
      while (
        i + len < m &&
        j + len < n &&
        dSlice[i + len]!.trimStarted === aSlice[j + len]!.trimStarted
      ) {
        len++;
      }
      if (len > best) best = len;
    }
  }
  return best;
}

function hasSymmetricSwapPartner(
  segment: HunkSegment,
  align: SegmentAlignment,
  segDelStart: number,
  segDelEnd: number,
  segAddStart: number,
  segAddEnd: number,
  requiredLen: number,
): boolean {
  const unpairedDelAfter: IndexedLine[] = [];
  for (let i = segDelEnd + 1; i < segment.dels.length; i++) {
    if (align.dToA[i] === -1) unpairedDelAfter.push(segment.dels[i]!);
  }
  const unpairedAddBefore: IndexedLine[] = [];
  for (let j = 0; j < segAddStart; j++) {
    if (align.aToD[j] === -1) unpairedAddBefore.push(segment.adds[j]!);
  }
  if (longestContiguousUnpairedMatch(unpairedDelAfter, unpairedAddBefore) >= requiredLen) {
    return true;
  }

  const unpairedDelBefore: IndexedLine[] = [];
  for (let i = 0; i < segDelStart; i++) {
    if (align.dToA[i] === -1) unpairedDelBefore.push(segment.dels[i]!);
  }
  const unpairedAddAfter: IndexedLine[] = [];
  for (let j = segAddEnd + 1; j < segment.adds.length; j++) {
    if (align.aToD[j] === -1) unpairedAddAfter.push(segment.adds[j]!);
  }
  return longestContiguousUnpairedMatch(unpairedDelBefore, unpairedAddAfter) >= requiredLen;
}

function isSliceRetainedInPlace(
  seg: HunkSegment,
  ownLines: IndexedLine[],
  otherLines: IndexedLine[],
  ownToOther: Int32Array,
  segStart: number,
  segEnd: number,
  isDelSide: boolean,
  candidateExact: () => number,
  minLines: number,
  minSimilarity: number,
): boolean {
  if (otherLines.length === 0) return false;
  const align = getSegmentAlignment(seg);
  const len = segEnd - segStart + 1;
  let minOther = otherLines.length;
  let maxOther = -1;
  let inPlaceExact = 0;

  for (let i = segStart; i <= segEnd; i++) {
    const mapped = ownToOther[i]!;
    if (mapped === -1) return false;
    if (ownLines[i]!.trimStarted === otherLines[mapped]!.trimStarted) {
      inPlaceExact++;
    }
    if (mapped < minOther) minOther = mapped;
    if (mapped > maxOther) maxOther = mapped;
  }

  // Scale-invariant retention bounds: the mapped span and verbatim trimStarted share
  // must both satisfy `minSimilarity`, and in-place verbatim matches must be at least
  // as strong as the remote candidate's verbatim matches.
  const span = maxOther - minOther + 1;
  if ((2 * len) / (len + span) < minSimilarity) return false;
  if (inPlaceExact / len < minSimilarity || inPlaceExact < candidateExact()) return false;

  return !hasSymmetricSwapPartner(
    seg,
    align,
    isDelSide ? segStart : minOther,
    isDelSide ? segEnd : maxOther,
    isDelSide ? minOther : segStart,
    isDelSide ? maxOther : segEnd,
    Math.max(minLines, len),
  );
}

function isSameHunkReplacement(
  delRun: LineRun,
  delStart: number,
  delEnd: number,
  addRun: LineRun,
  addStart: number,
  addEnd: number,
  minLines: number,
  minSimilarity: number,
): boolean {
  const delLen = delEnd - delStart + 1;
  const addLen = addEnd - addStart + 1;

  // Across different files or different hunk segments: suppress when either endpoint
  // stayed contiguously in place in its own hunk at least as faithfully as it matches
  // the remote candidate ("copies whose source is retained are not moves").
  const sameFile = delRun.fileId === addRun.fileId || delRun.path === addRun.path;
  if (!sameFile || delRun.segment.segmentId !== addRun.segment.segmentId) {
    if (delRun.segment.adds.length === 0 && addRun.segment.dels.length === 0) {
      return false;
    }
    // Aligning the candidate costs its length, so it waits until a side could have stayed in
    // place: most fail on their first line that has no in-place partner.
    let exactOverlap: number | undefined;
    const candidateExact = (): number =>
      (exactOverlap ??= countExactTrimStartOverlap(
        delRun.lines.slice(delStart, delEnd + 1),
        addRun.lines.slice(addStart, addEnd + 1),
      ));
    const delSeg = delRun.segment;
    const delAlign = delSeg.adds.length > 0 ? getSegmentAlignment(delSeg) : null;
    if (
      delAlign &&
      isSliceRetainedInPlace(
        delSeg,
        delSeg.dels,
        delSeg.adds,
        delAlign.dToA,
        delRun.segmentOffset + delStart,
        delRun.segmentOffset + delEnd,
        true,
        candidateExact,
        minLines,
        minSimilarity,
      )
    ) {
      return true;
    }

    const addSeg = addRun.segment;
    const addAlign = addSeg.dels.length > 0 ? getSegmentAlignment(addSeg) : null;
    if (
      addAlign &&
      isSliceRetainedInPlace(
        addSeg,
        addSeg.adds,
        addSeg.dels,
        addAlign.aToD,
        addRun.segmentOffset + addStart,
        addRun.segmentOffset + addEnd,
        false,
        candidateExact,
        minLines,
        minSimilarity,
      )
    ) {
      return true;
    }
    return false;
  }

  const seg = delRun.segment;
  const align = getSegmentAlignment(seg);
  const segDelStart = delRun.segmentOffset + delStart;
  const segDelEnd = delRun.segmentOffset + delEnd;
  const segAddStart = addRun.segmentOffset + addStart;
  const segAddEnd = addRun.segmentOffset + addEnd;

  const sameBlock = delRun.blockId === addRun.blockId;
  let selfPaired = 0;
  let otherPairedDel = 0;
  let otherExactDel = 0;
  for (let i = segDelStart; i <= segDelEnd; i++) {
    const mapped = align.dToA[i]!;
    if (mapped >= segAddStart && mapped <= segAddEnd) selfPaired++;
    else if (mapped !== -1) {
      otherPairedDel++;
      if (
        seg.addBlocks[mapped] === delRun.blockId &&
        seg.dels[i]!.trimStarted === seg.adds[mapped]!.trimStarted
      ) {
        otherExactDel++;
      }
    }
  }

  let otherPairedAdd = 0;
  let otherExactAdd = 0;
  for (let j = segAddStart; j <= segAddEnd; j++) {
    const mapped = align.aToD[j]!;
    if (mapped !== -1 && (mapped < segDelStart || mapped > segDelEnd)) {
      otherPairedAdd++;
      if (
        seg.delBlocks[mapped] === addRun.blockId &&
        seg.adds[j]!.trimStarted === seg.dels[mapped]!.trimStarted
      ) {
        otherExactAdd++;
      }
    }
  }

  // In place only as the reviewer sees it. An unchanged row of the shown diff between the two
  // sides (git can anchor on a line as bare as `);`) puts the removed copy above it and the added
  // copy below, and nothing on screen pairs them, so the added side would read as new code: the
  // candidate is a move unless a side visibly survives where it stood, verbatim but for
  // indentation in its own change block, at least as faithfully as the candidate keeps it (as
  // `isSliceRetainedInPlace` asks of a copy in another file). A similar block there, the side's
  // lines scattered over other blocks, or a few of its lines kept around a block moved whole, are
  // not that side.
  if (!sameBlock) {
    const delKept = otherExactDel * 2 >= delLen;
    const addKept = otherExactAdd * 2 >= addLen;
    if (!delKept && !addKept) return false;
    const candidateExact = countExactTrimStartOverlap(
      delRun.lines.slice(delStart, delEnd + 1),
      addRun.lines.slice(addStart, addEnd + 1),
    );
    return (
      (delKept && otherExactDel >= candidateExact) || (addKept && otherExactAdd >= candidateExact)
    );
  }

  // 1. Suppress cross-matches where either side already survived in place elsewhere
  // in the same hunk segment (e.g. duplicate sibling JSX tables or ternary branches).
  if (otherPairedDel * 2 >= delLen || otherPairedAdd * 2 >= addLen) {
    return true;
  }

  // 2. Monotonic in-place backbone: suppress unless crossed by a contiguous unpaired
  // swap partner of comparable size (e.g. symmetric function swap in the same block).
  if (selfPaired * 2 >= Math.min(delLen, addLen)) {
    return !hasSymmetricSwapPartner(
      seg,
      align,
      segDelStart,
      segDelEnd,
      segAddStart,
      segAddEnd,
      Math.max(minLines, Math.min(delLen, addLen)),
    );
  }

  // 3. Unpaired block inside the segment: genuine move iff it crossed at least
  // `minLines` of surviving in-place code.
  let crossedInPlace = 0;
  for (let i = 0; i < seg.dels.length; i++) {
    const mapped = align.dToA[i]!;
    if (mapped === -1) continue;
    if ((i < segDelStart && mapped > segAddEnd) || (i > segDelEnd && mapped < segAddStart)) {
      crossedInPlace++;
    }
  }
  return crossedInPlace < minLines;
}

function filterAmbiguousCandidates(candidates: MatchCandidate[]): MatchCandidate[] {
  const delMap = new Map<string, MatchCandidate[]>();
  const addMap = new Map<string, MatchCandidate[]>();

  for (const cand of candidates) {
    const dk = `${cand.delRunIdx}:${cand.delStart}-${cand.delEnd}`;
    const ak = `${cand.addRunIdx}:${cand.addStart}-${cand.addEnd}`;

    let dList = delMap.get(dk);
    if (!dList) {
      dList = [];
      delMap.set(dk, dList);
    }
    dList.push(cand);

    let aList = addMap.get(ak);
    if (!aList) {
      aList = [];
      addMap.set(ak, aList);
    }
    aList.push(cand);
  }

  const unambiguous: MatchCandidate[] = [];

  for (const cand of candidates) {
    const dk = `${cand.delRunIdx}:${cand.delStart}-${cand.delEnd}`;
    const ak = `${cand.addRunIdx}:${cand.addStart}-${cand.addEnd}`;

    const dList = delMap.get(dk) ?? [];
    const aList = addMap.get(ak) ?? [];

    // In the edited pass, if a target has more than one deletion candidate at ANY score,
    // suppress rather than pick the best. Check for overlapping target regions in the same addRun.
    let hasCompetingTarget = false;
    for (const other of candidates) {
      const isSameSource = cand.delRunIdx === other.delRunIdx;
      if (isSameSource) continue;

      if (
        cand.addRunIdx === other.addRunIdx &&
        cand.addStart <= other.addEnd &&
        other.addStart <= cand.addEnd
      ) {
        hasCompetingTarget = true;
        break;
      }
    }
    if (hasCompetingTarget) continue;

    const maxDelScore = Math.max(...dList.map((c) => c.score));
    const maxAddScore = Math.max(...aList.map((c) => c.score));

    const competingDel = dList.filter((c) => c.score === maxDelScore);
    const competingAdd = aList.filter((c) => c.score === maxAddScore);

    // In the edited pass, strictly 1 -> 1: exactly 1 source and 1 destination
    if (competingDel.length === 1 && competingAdd.length === 1) {
      unambiguous.push(cand);
    }
  }

  return unambiguous;
}

export interface CandidateGroup {
  type: "single" | "fan-out" | "fan-in";
  delRunIdx: number;
  delStart: number;
  delEnd: number;
  addRunIdx: number;
  addStart: number;
  addEnd: number;
  score: number;
  candidates: MatchCandidate[];
}

function filterCandidatesWithFanOut(
  candidates: MatchCandidate[],
  delRuns: LineRun[],
  addRuns: LineRun[],
  contextHaystack: string,
): CandidateGroup[] {
  const edgeMap = new Map<string, Map<string, MatchCandidate>>();
  for (const cand of candidates) {
    const dk = `${cand.delRunIdx}:${cand.delStart}-${cand.delEnd}`;
    const ak = `${cand.addRunIdx}:${cand.addStart}-${cand.addEnd}`;
    let dEdges = edgeMap.get(dk);
    if (!dEdges) {
      dEdges = new Map();
      edgeMap.set(dk, dEdges);
    }
    const existing = dEdges.get(ak);
    if (!existing || cand.score > existing.score) {
      dEdges.set(ak, cand);
    }
  }

  const addEdges = new Map<string, Map<string, MatchCandidate>>();
  for (const [dk, dEdges] of edgeMap.entries()) {
    for (const [ak, cand] of dEdges.entries()) {
      let aEdges = addEdges.get(ak);
      if (!aEdges) {
        aEdges = new Map();
        addEdges.set(ak, aEdges);
      }
      aEdges.set(dk, cand);
    }
  }

  const groups: CandidateGroup[] = [];
  const handledDk = new Set<string>();
  const handledAk = new Set<string>();

  // 1. Process fan-out (1 -> N) and single (1 -> 1) candidates
  for (const [dk, dEdges] of edgeMap.entries()) {
    if (handledDk.has(dk)) continue;

    if (dEdges.size === 1) {
      const [ak, cand] = [...dEdges.entries()][0]!;
      const aEdges = addEdges.get(ak);
      if (aEdges && aEdges.size === 1) {
        // Pure 1 -> 1 move
        handledDk.add(dk);
        handledAk.add(ak);
        groups.push({
          type: "single",
          delRunIdx: cand.delRunIdx,
          delStart: cand.delStart,
          delEnd: cand.delEnd,
          addRunIdx: cand.addRunIdx,
          addStart: cand.addStart,
          addEnd: cand.addEnd,
          score: cand.score,
          candidates: [cand],
        });
      }
      // If aEdges.size > 1, ak has multiple deletion sources; handled below in fan-in loop
    } else if (dEdges.size > 1) {
      // 1 -> N candidate
      const targets = [...dEdges.values()];
      let allTargetsPure = true;
      for (const t of targets) {
        const ak = `${t.addRunIdx}:${t.addStart}-${t.addEnd}`;
        if (addEdges.get(ak)?.size !== 1) {
          allTargetsPure = false;
          break;
        }
      }

      handledDk.add(dk);
      for (const t of targets) {
        handledAk.add(`${t.addRunIdx}:${t.addStart}-${t.addEnd}`);
      }

      // If any target has multiple sources, this is M x N or entangled: reject!
      if (!allTargetsPure) {
        continue;
      }

      // Discriminator 1: Cap check
      if (targets.length > MAX_COPY_TARGET_COUNT) {
        continue;
      }

      const firstCand = targets[0]!;
      const dRun = delRuns[firstCand.delRunIdx]!;
      const delLines = dRun.lines.slice(firstCand.delStart, firstCand.delEnd + 1);

      // Discriminator 2: Identifier diversity
      if (!hasFanOutIdentifierDiversity(delLines)) {
        continue;
      }

      // Discriminator 3: Uniqueness in context lines
      const blockNeedle = "\n" + delLines.map((l) => l.trimmed).join("\n") + "\n";
      if (contextHaystack.includes(blockNeedle)) {
        continue;
      }

      const maxScore = Math.max(...targets.map((c) => c.score));
      groups.push({
        type: "fan-out",
        delRunIdx: firstCand.delRunIdx,
        delStart: firstCand.delStart,
        delEnd: firstCand.delEnd,
        addRunIdx: -1,
        addStart: -1,
        addEnd: -1,
        score: maxScore,
        candidates: targets,
      });
    }
  }

  // 2. Process fan-in (N -> 1) candidates
  for (const [ak, aEdges] of addEdges.entries()) {
    if (handledAk.has(ak)) continue;

    if (aEdges.size > 1) {
      // N -> 1 candidate
      const sources = [...aEdges.values()];
      let allSourcesPure = true;
      for (const s of sources) {
        const dk = `${s.delRunIdx}:${s.delStart}-${s.delEnd}`;
        if (edgeMap.get(dk)?.size !== 1) {
          allSourcesPure = false;
          break;
        }
      }

      handledAk.add(ak);
      for (const s of sources) {
        handledDk.add(`${s.delRunIdx}:${s.delStart}-${s.delEnd}`);
      }

      // If any source has multiple targets, this is M x N or entangled: reject!
      if (!allSourcesPure) {
        continue;
      }

      // Discriminator 1: Cap check
      if (sources.length > MAX_COPY_TARGET_COUNT) {
        continue;
      }

      const firstCand = sources[0]!;
      const aRun = addRuns[firstCand.addRunIdx]!;
      const addLines = aRun.lines.slice(firstCand.addStart, firstCand.addEnd + 1);

      // Discriminator 2: Identifier diversity (applied unchanged to the consolidated block)
      if (!hasFanOutIdentifierDiversity(addLines)) {
        continue;
      }

      // Discriminator 3: Uniqueness in context lines
      const blockNeedle = "\n" + addLines.map((l) => l.trimmed).join("\n") + "\n";
      if (contextHaystack.includes(blockNeedle)) {
        continue;
      }

      const maxScore = Math.max(...sources.map((c) => c.score));
      groups.push({
        type: "fan-in",
        delRunIdx: -1,
        delStart: -1,
        delEnd: -1,
        addRunIdx: firstCand.addRunIdx,
        addStart: firstCand.addStart,
        addEnd: firstCand.addEnd,
        score: maxScore,
        candidates: sources,
      });
    }
  }

  groups.sort((a, b) => b.score - a.score);
  return groups;
}

function processCandidateGroups(
  groups: CandidateGroup[],
  delRuns: LineRun[],
  addRuns: LineRun[],
  moves: CodeMove[],
  maxMoves: number,
): boolean {
  let curtailed = false;

  for (const group of groups) {
    if (moves.length >= maxMoves) {
      curtailed = true;
      break;
    }

    if (group.type === "fan-in") {
      const aRun = addRuns[group.addRunIdx]!;

      // 1. Check if target lines are already claimed
      let targetClaimed = false;
      for (let j = group.addStart; j <= group.addEnd; j++) {
        if (aRun.claimed[j]) {
          targetClaimed = true;
          break;
        }
      }
      if (targetClaimed) continue;

      // 2. Filter candidates whose source lines are NOT claimed
      const availableCandidates: MatchCandidate[] = [];
      for (const cand of group.candidates) {
        const dRun = delRuns[cand.delRunIdx]!;
        let sourceClaimed = false;
        for (let i = cand.delStart; i <= cand.delEnd; i++) {
          if (dRun.claimed[i]) {
            sourceClaimed = true;
            break;
          }
        }
        if (!sourceClaimed) {
          availableCandidates.push(cand);
        }
      }

      if (availableCandidates.length === 0) continue;

      const groupSize = availableCandidates.length;

      // 3. Atomicity: if remaining budget cannot fit the whole group, emit none
      if (moves.length + groupSize > maxMoves) {
        curtailed = true;
        break;
      }

      if (groupSize === 1) {
        const cand = availableCandidates[0]!;
        const dRun = delRuns[cand.delRunIdx]!;
        moves.push(claimCandidateWithBoundaries(dRun, cand, aRun));
        continue;
      }

      // Claim target lines once for the entire fan-in group
      for (let j = group.addStart; j <= group.addEnd; j++) {
        aRun.claimed[j] = true;
      }

      const targetLoc: MoveLocation = {
        path: aRun.path,
        startLine: aRun.lines[group.addStart]!.lineNumber,
        endLine: aRun.lines[group.addEnd]!.lineNumber,
      };
      const groupId = computeFanInGroupId(targetLoc);
      const groupRole: "source" | "target" = "target";

      for (const cand of availableCandidates) {
        if (moves.length >= maxMoves) {
          curtailed = true;
          break;
        }
        const dRun = delRuns[cand.delRunIdx]!;
        for (let i = cand.delStart; i <= cand.delEnd; i++) {
          dRun.claimed[i] = true;
        }

        const sourceLoc: MoveLocation = {
          path: dRun.path,
          startLine: dRun.lines[cand.delStart]!.lineNumber,
          endLine: dRun.lines[cand.delEnd]!.lineNumber,
        };

        moves.push({
          id: computeMoveId(sourceLoc, targetLoc),
          source: sourceLoc,
          target: targetLoc,
          kind: cand.kind,
          groupId,
          groupRole,
          groupSize,
        });
      }
    } else {
      // Fan-out (1 -> N) or single (1 -> 1)
      const dRun = delRuns[group.delRunIdx]!;

      let sourceClaimed = false;
      for (let i = group.delStart; i <= group.delEnd; i++) {
        if (dRun.claimed[i]) {
          sourceClaimed = true;
          break;
        }
      }
      if (sourceClaimed) continue;

      const availableCandidates: MatchCandidate[] = [];
      for (const cand of group.candidates) {
        const aRun = addRuns[cand.addRunIdx]!;
        let targetClaimed = false;
        for (let j = cand.addStart; j <= cand.addEnd; j++) {
          if (aRun.claimed[j]) {
            targetClaimed = true;
            break;
          }
        }
        if (!targetClaimed) {
          availableCandidates.push(cand);
        }
      }

      if (availableCandidates.length === 0) continue;

      const groupSize = availableCandidates.length;

      // Decide the whole group before emitting any of it.
      // If moves.length + groupSize > maxMoves, emit none of it and set curtailed.
      // A group is all or nothing.
      if (moves.length + groupSize > maxMoves) {
        curtailed = true;
        break;
      }

      if (groupSize === 1) {
        const cand = availableCandidates[0]!;
        const aRun = addRuns[cand.addRunIdx]!;
        moves.push(claimCandidateWithBoundaries(dRun, cand, aRun));
        continue;
      }

      // 1 -> N copy group: claim source lines once for the entire group
      for (let i = group.delStart; i <= group.delEnd; i++) {
        dRun.claimed[i] = true;
      }

      const sourceLoc: MoveLocation = {
        path: dRun.path,
        startLine: dRun.lines[group.delStart]!.lineNumber,
        endLine: dRun.lines[group.delEnd]!.lineNumber,
      };
      const groupId = computeCopyGroupId(sourceLoc);
      const groupRole: "source" | "target" = "source";

      for (const cand of availableCandidates) {
        if (moves.length >= maxMoves) {
          curtailed = true;
          break;
        }
        const aRun = addRuns[cand.addRunIdx]!;
        for (let j = cand.addStart; j <= cand.addEnd; j++) {
          aRun.claimed[j] = true;
        }

        const targetLoc: MoveLocation = {
          path: aRun.path,
          startLine: aRun.lines[cand.addStart]!.lineNumber,
          endLine: aRun.lines[cand.addEnd]!.lineNumber,
        };

        moves.push({
          id: computeMoveId(sourceLoc, targetLoc),
          source: sourceLoc,
          target: targetLoc,
          kind: cand.kind,
          groupId,
          groupRole,
          groupSize,
        });
      }
    }
  }

  return curtailed;
}

function hasSubstantiveLine(lines: IndexedLine[], start: number, end: number): boolean {
  for (let i = start; i <= end; i++) {
    if (isSubstantive(lines[i]!.trimmed)) {
      return true;
    }
  }
  return false;
}

function isRangeUnclaimed(claimed: boolean[], start: number, end: number): boolean {
  for (let i = start; i <= end; i++) {
    if (claimed[i]) return false;
  }
  return true;
}

const INTERNAL_GAP_STEPS: ReadonlyArray<readonly [number, number]> = [
  [1, 2], // 1-line insertion in target
  [2, 1], // 1-line deletion in target
  [2, 2], // 1-line replacement
];

function extendInternalGaps(
  dRun: LineRun,
  dStart: number,
  dEnd: number,
  aRun: LineRun,
  aStart: number,
  aEnd: number,
  getKey: (line: IndexedLine) => string,
): { dStart: number; dEnd: number; aStart: number; aEnd: number; hasInternalGap: boolean } {
  let ds = dStart;
  let de = dEnd;
  let as = aStart;
  let ae = aEnd;
  let hasGap = false;

  // Walk backward across 1-line insertions, deletions, or replacements when
  // the outer island beyond the gap contains at least one substantive match.
  while (true) {
    let nextDs = -1;
    let nextAs = -1;

    for (const [dStep, aStep] of INTERNAL_GAP_STEPS) {
      if (ds < dStep || as < aStep) continue;
      if (
        !isRangeUnclaimed(dRun.claimed, ds - dStep, ds - 1) ||
        !isRangeUnclaimed(aRun.claimed, as - aStep, as - 1)
      ) {
        continue;
      }
      if (getKey(dRun.lines[ds - dStep]!) !== getKey(aRun.lines[as - aStep]!)) continue;

      let cd = ds - dStep;
      let ca = as - aStep;
      while (
        cd > 0 &&
        ca > 0 &&
        !dRun.claimed[cd - 1] &&
        !aRun.claimed[ca - 1] &&
        getKey(dRun.lines[cd - 1]!) === getKey(aRun.lines[ca - 1]!)
      ) {
        cd--;
        ca--;
      }
      if (hasSubstantiveLine(dRun.lines, cd, ds - dStep)) {
        nextDs = cd;
        nextAs = ca;
        break;
      }
    }

    if (nextDs === -1) break;
    ds = nextDs;
    as = nextAs;
    hasGap = true;
  }

  // Walk forward across 1-line insertions, deletions, or replacements when
  // the outer island beyond the gap contains at least one substantive match.
  while (true) {
    let nextDe = -1;
    let nextAe = -1;

    for (const [dStep, aStep] of INTERNAL_GAP_STEPS) {
      if (de + dStep >= dRun.lines.length || ae + aStep >= aRun.lines.length) continue;
      if (
        !isRangeUnclaimed(dRun.claimed, de + 1, de + dStep) ||
        !isRangeUnclaimed(aRun.claimed, ae + 1, ae + aStep)
      ) {
        continue;
      }
      if (getKey(dRun.lines[de + dStep]!) !== getKey(aRun.lines[ae + aStep]!)) continue;

      let cd = de + dStep;
      let ca = ae + aStep;
      while (
        cd + 1 < dRun.lines.length &&
        ca + 1 < aRun.lines.length &&
        !dRun.claimed[cd + 1] &&
        !aRun.claimed[ca + 1] &&
        getKey(dRun.lines[cd + 1]!) === getKey(aRun.lines[ca + 1]!)
      ) {
        cd++;
        ca++;
      }
      if (hasSubstantiveLine(dRun.lines, de + dStep, cd)) {
        nextDe = cd;
        nextAe = ca;
        break;
      }
    }

    if (nextDe === -1) break;
    de = nextDe;
    ae = nextAe;
    hasGap = true;
  }

  return { dStart: ds, dEnd: de, aStart: as, aEnd: ae, hasInternalGap: hasGap };
}

function expandOutwardSimilar(
  dRun: LineRun,
  aRun: LineRun,
  seedD: number,
  seedA: number,
): { dStart: number; dEnd: number; aStart: number; aEnd: number } {
  let dStart = seedD;
  let aStart = seedA;

  while (dStart > 0 && aStart > 0) {
    if (dRun.claimed[dStart - 1] || aRun.claimed[aStart - 1]) break;
    const prevD1 = dRun.lines[dStart - 1]!.trimmed;
    const prevA1 = aRun.lines[aStart - 1]!.trimmed;
    if (prevD1 === prevA1 || isLineSimilar(prevD1, prevA1)) {
      dStart--;
      aStart--;
      continue;
    }

    let stepped = false;
    for (const [dStep, aStep] of INTERNAL_GAP_STEPS) {
      if (dStart < dStep || aStart < aStep) continue;
      if (
        !isRangeUnclaimed(dRun.claimed, dStart - dStep, dStart - 1) ||
        !isRangeUnclaimed(aRun.claimed, aStart - aStep, aStart - 1)
      ) {
        continue;
      }
      const candD = dRun.lines[dStart - dStep]!.trimmed;
      const candA = aRun.lines[aStart - aStep]!.trimmed;
      if (dStep === 2 && aStep === 2 && (!isSubstantive(candD) || !isSubstantive(candA))) {
        continue;
      }
      if (candD === candA || isLineSimilar(candD, candA)) {
        dStart -= dStep;
        aStart -= aStep;
        stepped = true;
        break;
      }
    }
    if (!stepped) break;
  }

  let dEnd = seedD;
  let aEnd = seedA;

  while (dEnd + 1 < dRun.lines.length && aEnd + 1 < aRun.lines.length) {
    if (dRun.claimed[dEnd + 1] || aRun.claimed[aEnd + 1]) break;
    const nextD1 = dRun.lines[dEnd + 1]!.trimmed;
    const nextA1 = aRun.lines[aEnd + 1]!.trimmed;
    if (nextD1 === nextA1 || isLineSimilar(nextD1, nextA1)) {
      dEnd++;
      aEnd++;
      continue;
    }

    let stepped = false;
    for (const [dStep, aStep] of INTERNAL_GAP_STEPS) {
      if (dEnd + dStep >= dRun.lines.length || aEnd + aStep >= aRun.lines.length) continue;
      if (
        !isRangeUnclaimed(dRun.claimed, dEnd + 1, dEnd + dStep) ||
        !isRangeUnclaimed(aRun.claimed, aEnd + 1, aEnd + aStep)
      ) {
        continue;
      }
      const candD = dRun.lines[dEnd + dStep]!.trimmed;
      const candA = aRun.lines[aEnd + aStep]!.trimmed;
      if (dStep === 2 && aStep === 2 && (!isSubstantive(candD) || !isSubstantive(candA))) {
        continue;
      }
      if (candD === candA || isLineSimilar(candD, candA)) {
        dEnd += dStep;
        aEnd += aStep;
        stepped = true;
        break;
      }
    }
    if (!stepped) break;
  }

  return { dStart, dEnd, aStart, aEnd };
}

/** One side of a match: its run and its inclusive line range in that run. */
interface MatchSide {
  run: (c: MatchCandidate) => number;
  start: (c: MatchCandidate) => number;
  end: (c: MatchCandidate) => number;
}

const ADDED_SIDE: MatchSide = {
  run: (c) => c.addRunIdx,
  start: (c) => c.addStart,
  end: (c) => c.addEnd,
};
const DELETED_SIDE: MatchSide = {
  run: (c) => c.delRunIdx,
  start: (c) => c.delStart,
  end: (c) => c.delEnd,
};

/** Candidates of one run pair, sorted three ways, each with a running bound on side `s`. */
interface PairCandidates {
  /** By start on side `s`, with the largest end on side `s` so far. */
  bySStart: MatchCandidate[];
  maxSEndBySStart: number[];
  /** By end on side `t`, with the largest end on side `s` so far. */
  byTEnd: MatchCandidate[];
  maxSEndByTEnd: number[];
  /** By start on side `t`, with the smallest start on side `s` from there on. */
  byTStart: MatchCandidate[];
  minSStartByTStart: number[];
}

/** Last index in `sorted` whose `key` is at most `bound`, or -1. */
function lastAtMost(
  sorted: MatchCandidate[],
  key: (c: MatchCandidate) => number,
  bound: number,
): number {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(sorted[mid]!) <= bound) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

/**
 * Finds the candidates that compete with a match on side `s`: they overlap it there and come
 * from another run on side `t`, or from a range of the same run on `t` that does not overlap it.
 * `visit` sees each competitor and returns true to stop; the search returns whether it stopped.
 * Sorted per run pair with running bounds, a search looks only at candidates near the match on
 * both sides, so the many chains one long edited move offers do not each scan all the others.
 */
function competitorSearch(
  candidates: MatchCandidate[],
  s: MatchSide,
  t: MatchSide,
): (exp: MatchCandidate, visit: (other: MatchCandidate) => boolean) => boolean {
  const byRunPair = new Map<number, Map<number, MatchCandidate[]>>();
  for (const cand of candidates) {
    let byTRun = byRunPair.get(s.run(cand));
    if (!byTRun) {
      byTRun = new Map();
      byRunPair.set(s.run(cand), byTRun);
    }
    const list = byTRun.get(t.run(cand));
    if (list) list.push(cand);
    else byTRun.set(t.run(cand), [cand]);
  }
  const indexed = new Map<MatchCandidate[], PairCandidates>();
  const indexOf = (list: MatchCandidate[]): PairCandidates => {
    let pair = indexed.get(list);
    if (pair) return pair;
    const runningMax = (sorted: MatchCandidate[]): number[] => {
      let max = -1;
      return sorted.map((c) => (max = Math.max(max, s.end(c))));
    };
    const bySStart = list.toSorted((x, y) => s.start(x) - s.start(y));
    const byTEnd = list.toSorted((x, y) => t.end(x) - t.end(y));
    const byTStart = list.toSorted((x, y) => t.start(x) - t.start(y));
    const minSStartByTStart = byTStart.map((c) => s.start(c));
    for (let i = minSStartByTStart.length - 2; i >= 0; i--) {
      minSStartByTStart[i] = Math.min(minSStartByTStart[i]!, minSStartByTStart[i + 1]!);
    }
    pair = {
      bySStart,
      maxSEndBySStart: runningMax(bySStart),
      byTEnd,
      maxSEndByTEnd: runningMax(byTEnd),
      byTStart,
      minSStartByTStart,
    };
    indexed.set(list, pair);
    return pair;
  };

  return (exp, visit) => {
    const byTRun = byRunPair.get(s.run(exp));
    if (!byTRun) return false;
    const sStart = s.start(exp);
    const sEnd = s.end(exp);
    const overlaps = (c: MatchCandidate): boolean => s.start(c) <= sEnd && sStart <= s.end(c);
    for (const [tRun, list] of byTRun) {
      const pair = indexOf(list);
      if (tRun !== t.run(exp)) {
        // Another run on side `t`: every candidate overlapping on `s` competes.
        for (let i = lastAtMost(pair.bySStart, s.start, sEnd); i >= 0; i--) {
          if (pair.maxSEndBySStart[i]! < sStart) break;
          const other = pair.bySStart[i]!;
          if (overlaps(other) && visit(other)) return true;
        }
        continue;
      }
      // The same run pair: only candidates wholly before or after `exp` on side `t` compete.
      for (let i = lastAtMost(pair.byTEnd, t.end, t.start(exp) - 1); i >= 0; i--) {
        if (pair.maxSEndByTEnd[i]! < sStart) break;
        const other = pair.byTEnd[i]!;
        if (overlaps(other) && visit(other)) return true;
      }
      for (
        let i = lastAtMost(pair.byTStart, t.start, t.end(exp)) + 1;
        i < pair.byTStart.length;
        i++
      ) {
        if (pair.minSStartByTStart[i]! > sEnd) break;
        const other = pair.byTStart[i]!;
        if (overlaps(other) && visit(other)) return true;
      }
    }
    return false;
  };
}

function expandSingleGroupsWithInternalEdits(
  baseCandidates: MatchCandidate[],
  baseGroups: CandidateGroup[],
  delRuns: LineRun[],
  addRuns: LineRun[],
  getKey: (line: IndexedLine) => string,
  baseWeight: number,
  minLines: number,
  minSimilarity: number,
  inTime: () => boolean,
): CandidateGroup[] {
  const singleSeeds: MatchCandidate[] = [];
  for (const group of baseGroups) {
    if (group.type === "single" && group.candidates.length === 1) {
      singleSeeds.push(group.candidates[0]!);
    }
  }
  if (singleSeeds.length === 0) {
    return baseGroups;
  }

  const expandedCandidates: MatchCandidate[] = [];
  const seenExpanded = new Set<string>();
  // Paired lines of each expansion this function emits, for the bridge below.
  const pairedLines = new Map<MatchCandidate, number>();
  // Seeds of one long edited move often widen to the same extent, and everything decided below
  // depends on the extent alone, so each extent is weighed once.
  const triedExtents = new Set<string>();

  for (const seed of singleSeeds) {
    if (!inTime()) break;
    const dRun = delRuns[seed.delRunIdx]!;
    const aRun = addRuns[seed.addRunIdx]!;
    const withGaps = extendInternalGaps(
      dRun,
      seed.delStart,
      seed.delEnd,
      aRun,
      seed.addStart,
      seed.addEnd,
      getKey,
    );
    if (!withGaps.hasInternalGap) continue;

    const gapKey = `${seed.delRunIdx}:${withGaps.dStart}-${withGaps.dEnd}->${seed.addRunIdx}:${withGaps.aStart}-${withGaps.aEnd}`;
    if (triedExtents.has(gapKey)) continue;
    triedExtents.add(gapKey);

    const subD = dRun.lines.slice(withGaps.dStart, withGaps.dEnd + 1);
    const subA = aRun.lines.slice(withGaps.aStart, withGaps.aEnd + 1);
    if (!hasMeaningfulContent(subD) || !hasMeaningfulContent(subA)) continue;

    if (
      isSameHunkReplacement(
        dRun,
        withGaps.dStart,
        withGaps.dEnd,
        aRun,
        withGaps.aStart,
        withGaps.aEnd,
        minLines,
        minSimilarity,
      )
    ) {
      continue;
    }

    const dLen = subD.length;
    const aLen = subA.length;
    const lcs = computeLcs(subD, subA);
    const sim = (2 * lcs) / (dLen + aLen);
    if (sim < minSimilarity) continue;
    seenExpanded.add(gapKey);

    const expansion: MatchCandidate = {
      delRunIdx: seed.delRunIdx,
      delStart: withGaps.dStart,
      delEnd: withGaps.dEnd,
      addRunIdx: seed.addRunIdx,
      addStart: withGaps.aStart,
      addEnd: withGaps.aEnd,
      length: Math.max(dLen, aLen),
      kind: "edited",
      score: Math.max(seed.score + 1, lcs * baseWeight - 1),
    };
    expandedCandidates.push(expansion);
    pairedLines.set(expansion, lcs);
  }

  // Bridge adjacent 1->1 fragments in the same (delRun, addRun) separated by <= 2
  // edited/inserted/deleted lines. A chain keeps its fragments paired to each other, so its paired
  // lines are the fragments' own plus those of the gaps between them, and adding a fragment costs
  // only its gap rather than aligning the whole chain again. Aligning it again could also pair a
  // line with a copy far down the chain, or find no line unique in it, and miss pairs the
  // fragments already hold. Every chain that stays similar enough is a candidate: when a longer
  // one loses to a competing match, a shorter one remains.
  const pairBuckets = new Map<string, MatchCandidate[]>();
  for (const cand of singleSeeds) {
    const pairKey = `${cand.delRunIdx}:${cand.addRunIdx}`;
    let list = pairBuckets.get(pairKey);
    if (!list) {
      list = [];
      pairBuckets.set(pairKey, list);
    }
    list.push(cand);
  }
  for (const cand of expandedCandidates) {
    const pairKey = `${cand.delRunIdx}:${cand.addRunIdx}`;
    pairBuckets.get(pairKey)?.push(cand);
  }
  const pairedLinesOf = (cand: MatchCandidate): number => {
    let paired = pairedLines.get(cand);
    if (paired === undefined) {
      paired = computeLcs(
        delRuns[cand.delRunIdx]!.lines.slice(cand.delStart, cand.delEnd + 1),
        addRuns[cand.addRunIdx]!.lines.slice(cand.addStart, cand.addEnd + 1),
      );
      pairedLines.set(cand, paired);
    }
    return paired;
  };

  bridging: for (const bucket of pairBuckets.values()) {
    if (bucket.length < 2) continue;
    bucket.sort((a, b) => a.delStart - b.delStart || a.addStart - b.addStart);
    const count = bucket.length;

    for (let i = 0; i < count; i++) {
      if (!inTime()) break bridging;
      const start = bucket[i]!;
      const dRun = delRuns[start.delRunIdx]!;
      const aRun = addRuns[start.addRunIdx]!;
      const dStart = start.delStart;
      const aStart = start.addStart;
      let curEndD = start.delEnd;
      let curEndA = start.addEnd;
      let paired = pairedLinesOf(start);
      let maxSeedScore = start.score;

      for (let k = i + 1; k < count; k++) {
        const next = bucket[k]!;
        if (curEndD >= next.delStart || curEndA >= next.addStart) continue;

        const delGap = next.delStart - curEndD - 1;
        if (delGap > 2) break;
        const addGap = next.addStart - curEndA - 1;
        if (addGap > 2) continue;

        if (
          !isRangeUnclaimed(dRun.claimed, curEndD + 1, next.delStart - 1) ||
          !isRangeUnclaimed(aRun.claimed, curEndA + 1, next.addStart - 1)
        ) {
          continue;
        }

        const dEnd = next.delEnd;
        const aEnd = next.addEnd;

        if (
          isSameHunkReplacement(dRun, dStart, dEnd, aRun, aStart, aEnd, minLines, minSimilarity)
        ) {
          continue;
        }

        const chainPaired =
          paired +
          computeLcs(
            dRun.lines.slice(curEndD + 1, next.delStart),
            aRun.lines.slice(curEndA + 1, next.addStart),
          ) +
          pairedLinesOf(next);
        const sim = (2 * chainPaired) / (dEnd - dStart + 1 + aEnd - aStart + 1);
        if (sim < minSimilarity) continue;

        curEndD = dEnd;
        curEndA = aEnd;
        paired = chainPaired;
        if (next.score > maxSeedScore) maxSeedScore = next.score;

        const bridgeKey = `${start.delRunIdx}:${dStart}-${dEnd}->${start.addRunIdx}:${aStart}-${aEnd}`;
        if (seenExpanded.has(bridgeKey)) continue;
        seenExpanded.add(bridgeKey);

        expandedCandidates.push({
          delRunIdx: start.delRunIdx,
          delStart: dStart,
          delEnd: dEnd,
          addRunIdx: start.addRunIdx,
          addStart: aStart,
          addEnd: aEnd,
          length: Math.max(dEnd - dStart + 1, aEnd - aStart + 1),
          kind: "edited",
          score: Math.max(maxSeedScore + 1, chainPaired * baseWeight - 1),
        });
      }
    }
  }

  if (expandedCandidates.length === 0) {
    return baseGroups;
  }

  // Edited expansions stay strictly 1 -> 1: reject any expansion whose source or target
  // overlaps a candidate from a competing run (or a disjoint competing region in the same run).
  const allCandidates = [...baseCandidates, ...expandedCandidates];
  const competitorsOnTarget = competitorSearch(allCandidates, ADDED_SIDE, DELETED_SIDE);
  const competitorsOnSource = competitorSearch(allCandidates, DELETED_SIDE, ADDED_SIDE);

  // A candidate from another run does not compete with an expansion for a block the expansion
  // already matches from its own side: another candidate for the same target block (or from the
  // same source block) lies wholly inside the expansion, which is that match with context of its
  // own around it. Without this, a short block that another file also deleted (fan-in) or also
  // gained (fan-out) splits a longer 1 -> 1 move. The blocks waived this way must together be at
  // most half of the expansion, counting the share of its target that waived target blocks cover
  // plus the share of its source that waived source blocks cover; when shared blocks are most of
  // it, they stay consolidations or copies, since the expansion's own context is the lesser part.
  const byTargetBlock = new Map<string, MatchCandidate[]>();
  const bySourceBlock = new Map<string, MatchCandidate[]>();
  const targetBlockKey = (c: MatchCandidate): string => `${c.addRunIdx}:${c.addStart}-${c.addEnd}`;
  const sourceBlockKey = (c: MatchCandidate): string => `${c.delRunIdx}:${c.delStart}-${c.delEnd}`;
  const addToBlock = (index: Map<string, MatchCandidate[]>, key: string, cand: MatchCandidate) => {
    const list = index.get(key);
    if (list) list.push(cand);
    else index.set(key, [cand]);
  };
  for (const cand of baseCandidates) {
    addToBlock(byTargetBlock, targetBlockKey(cand), cand);
    addToBlock(bySourceBlock, sourceBlockKey(cand), cand);
  }
  const liesInside = (inner: MatchCandidate, outer: MatchCandidate): boolean =>
    inner.delRunIdx === outer.delRunIdx &&
    inner.addRunIdx === outer.addRunIdx &&
    outer.delStart <= inner.delStart &&
    inner.delEnd <= outer.delEnd &&
    outer.addStart <= inner.addStart &&
    inner.addEnd <= outer.addEnd;
  const matchedInside = (
    peers: MatchCandidate[] | undefined,
    other: MatchCandidate,
    exp: MatchCandidate,
  ): boolean => peers?.some((peer) => peer !== other && liesInside(peer, exp)) ?? false;
  /** Lines covered by the union of the inclusive ranges. */
  const unionLines = (ranges: Array<readonly [number, number]>): number => {
    let total = 0;
    let reach = -1;
    for (const [start, end] of ranges.toSorted((x, y) => x[0] - y[0])) {
      if (end <= reach) continue;
      total += end - Math.max(start, reach + 1) + 1;
      reach = end;
    }
    return total;
  };

  const combinedGroups = baseGroups.slice();
  for (const exp of expandedCandidates) {
    const waivedTargets: Array<readonly [number, number]> = [];
    const waivedSources: Array<readonly [number, number]> = [];

    if (
      competitorsOnTarget(exp, (other) => {
        if (!matchedInside(byTargetBlock.get(targetBlockKey(other)), other, exp)) return true;
        waivedTargets.push([other.addStart, other.addEnd]);
        return false;
      }) ||
      competitorsOnSource(exp, (other) => {
        if (!matchedInside(bySourceBlock.get(sourceBlockKey(other)), other, exp)) return true;
        waivedSources.push([other.delStart, other.delEnd]);
        return false;
      })
    ) {
      continue;
    }

    const sharedShare =
      unionLines(waivedTargets) / (exp.addEnd - exp.addStart + 1) +
      unionLines(waivedSources) / (exp.delEnd - exp.delStart + 1);
    if (2 * sharedShare > 1) continue;

    combinedGroups.push({
      type: "single",
      delRunIdx: exp.delRunIdx,
      delStart: exp.delStart,
      delEnd: exp.delEnd,
      addRunIdx: exp.addRunIdx,
      addStart: exp.addStart,
      addEnd: exp.addEnd,
      score: exp.score,
      candidates: [exp],
    });
  }

  combinedGroups.sort((a, b) => b.score - a.score);
  return combinedGroups;
}

// -------------------------------------------------------------
// Joining moves across reflowed code
// -------------------------------------------------------------

/** Most lines on either side of a gap that a join can still cross as a reflow (`isReflowGap`). */
const MAX_REFLOW_GAP_LINES = 4;

/**
 * The steps a join's walk takes from an edge, tried in order: across a 1-line insertion,
 * deletion or replacement, then across a gap of up to `MAX_REFLOW_GAP_LINES`
 * lines on each side, more than one on at least one, which must be a reflow, smallest first.
 * Each is the distance to the nearest line beyond the gap in the deleted and in the added run,
 * and whether the gap must be a reflow.
 */
const JOIN_STEPS: ReadonlyArray<readonly [number, number, boolean]> = (() => {
  const reflows: Array<readonly [number, number, boolean]> = [];
  for (let dGap = 1; dGap <= MAX_REFLOW_GAP_LINES; dGap++) {
    for (let aGap = 1; aGap <= MAX_REFLOW_GAP_LINES; aGap++) {
      if (dGap === 1 && aGap === 1) continue;
      reflows.push([dGap + 1, aGap + 1, true]);
    }
  }
  reflows.sort((a, b) => a[0] + a[1] - (b[0] + b[1]) || a[0] - b[0]);
  return [...INTERNAL_GAP_STEPS.map(([d, a]) => [d, a, false] as const), ...reflows];
})();

/**
 * The line without its trailing line and block comments, in one pass. Quoted strings are skipped,
 * so a `//` or `/*` inside one (a URL, a pattern) is not taken for a comment, and so is an escaped
 * character outside one (the `\\/` of a regex literal).
 */
function withoutTrailingComment(text: string): string {
  let quote = "";
  // The end of the last code (not comment or whitespace) seen
  let codeEnd = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "\\") {
      i++;
      codeEnd = Math.min(i + 1, text.length);
    } else if (quote) {
      if (ch === quote) quote = "";
      codeEnd = i + 1;
    } else if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      codeEnd = i + 1;
    } else if (ch === "/" && text[i + 1] === "/") {
      break;
    } else if (ch === "/" && text[i + 1] === "*") {
      const close = text.indexOf("*/", i + 2);
      if (close === -1) return text;
      i = close + 1;
    } else if (ch !== " " && ch !== "\t") {
      codeEnd = i + 1;
    }
  }
  return text.slice(0, codeEnd);
}

/**
 * Whether a gap of more than one line inside a moved block is the same code re-wrapped, such as
 * a call joined onto one line or split across several. Comments are ignored (comment-only
 * lines and trailing comments); what remains must be on both sides, end the same number of
 * `;` statements, and every identifier on the side with fewer of them (at least two) must be
 * on the other side. Unrelated code removed and added between two matching stretches fails,
 * so they stay separate moves.
 */
function isReflowGap(dGapLines: IndexedLine[], aGapLines: IndexedLine[]): boolean {
  const codeOf = (lines: IndexedLine[]): string[] =>
    lines
      .filter((l) => !COMMENT_LINE.test(l.trimmed))
      .map((l) => withoutTrailingComment(l.trimmed));
  const dGap = codeOf(dGapLines);
  const aGap = codeOf(aGapLines);
  if (dGap.length === 0 || aGap.length === 0) return false;
  const statementEnds = (code: string[]) => code.filter((c) => c.endsWith(";")).length;
  if (statementEnds(dGap) !== statementEnds(aGap)) return false;
  const dIds = identifiersIn(dGap);
  const aIds = identifiersIn(aGap);
  const [fewer, more] = dIds.size <= aIds.size ? [dIds, aIds] : [aIds, dIds];
  if (fewer.size < 2) return false;
  for (const id of fewer) {
    if (!more.has(id)) return false;
  }
  return true;
}

/**
 * When a walk that crossed reflows falls short of `minSimilarity` as a whole, the farthest
 * extent that does not is searched for within this many steps past its first reflow on each
 * side, so each move in a long reflowed chain searches only its own neighbourhood.
 */
const MAX_FALLBACK_REFLOW_STEPS = 16;

/** A move a join may take whole: a plain 1 -> 1 move, as the run lines its whole lines span. */
interface JoinUnit {
  dStart: number;
  dEnd: number;
  aStart: number;
  aEnd: number;
  exact: boolean;
}

/** One step of a join's walk: a gap crossed, and the move or island of matching lines beyond it. */
interface JoinStep {
  dStart: number;
  dEnd: number;
  aStart: number;
  aEnd: number;
  /** Line pairs the step aligns: those of what lies beyond the gap, plus the gap's LCS. */
  aligned: number;
  /** Whether the gap was crossed as a reflow. */
  reflow: boolean;
}

/** Where a join's walk goes from an edge in one direction, in total. */
interface WalkSummary {
  /** The edge it ends at: the first lines of the farthest step going back, the last going forward. */
  endD: number;
  endA: number;
  steps: number;
  /** Line pairs its steps align, together. */
  aligned: number;
  /** The index of its first reflow step, or -1. */
  firstReflow: number;
  /** The edge its first reflow step starts from (its end when it has none). */
  preD: number;
  preA: number;
  /** Line pairs its steps before the first reflow align. */
  preAligned: number;
}

/** Whether a join between one pair of runs may take a deleted or an added line, by its text. */
interface JoinTakes {
  deleted: (text: string) => boolean;
  added: (text: string) => boolean;
}

/** An extent a join would take: run line indices, and the line pairs it aligns. */
interface JoinExtent {
  dStart: number;
  dEnd: number;
  aStart: number;
  aEnd: number;
  aligned: number;
}

/**
 * The extents joins could take between one deleted and one added run, walking from each of the
 * moves between them (see `joinAcrossReflows`), or null when time runs out. Every gap and island
 * line a join takes must be one the run pair `mayTake`.
 */
function proposeJoins(
  dRun: LineRun,
  aRun: LineRun,
  units: JoinUnit[],
  mayTake: JoinTakes,
  minSimilarity: number,
  inTime: () => boolean,
): JoinExtent[] | null {
  const proposals: JoinExtent[] = [];
  const proposed = new Set<string>();
  const stride = aRun.lines.length + 1;
  const at = (d: number, a: number): number => d * stride + a;
  const startsAt = new Map<number, JoinUnit>();
  const endsAt = new Map<number, JoinUnit>();
  for (const unit of units) {
    startsAt.set(at(unit.dStart, unit.aStart), unit);
    endsAt.set(at(unit.dEnd, unit.aEnd), unit);
  }
  /** Line pairs a move aligns, computed once per move. */
  const alignedByUnit = new Map<JoinUnit, number>();
  const unitAligned = (unit: JoinUnit): number => {
    let aligned = alignedByUnit.get(unit);
    if (aligned === undefined) {
      aligned = unit.exact
        ? unit.dEnd - unit.dStart + 1
        : computeLcs(
            dRun.lines.slice(unit.dStart, unit.dEnd + 1),
            aRun.lines.slice(unit.aStart, unit.aEnd + 1),
          );
      alignedByUnit.set(unit, aligned);
    }
    return aligned;
  };

  /** The step outward from an edge (`dir` -1 from first lines, 1 from last), or null. */
  const findStep = (edgeD: number, edgeA: number, dir: 1 | -1): JoinStep | null => {
    for (const [dStep, aStep, reflow] of JOIN_STEPS) {
      // The nearest line beyond the gap
      const nd = edgeD + dir * dStep;
      const na = edgeA + dir * aStep;
      if (nd < 0 || na < 0 || nd >= dRun.lines.length || na >= aRun.lines.length) continue;
      const [gapD0, gapD1] = dir === 1 ? [edgeD + 1, nd] : [nd + 1, edgeD];
      const [gapA0, gapA1] = dir === 1 ? [edgeA + 1, na] : [na + 1, edgeA];
      if (
        !isRangeUnclaimed(dRun.claimed, gapD0, gapD1 - 1) ||
        !isRangeUnclaimed(aRun.claimed, gapA0, gapA1 - 1)
      ) {
        continue;
      }
      const gapD = dRun.lines.slice(gapD0, gapD1);
      const gapA = aRun.lines.slice(gapA0, gapA1);
      if (
        !gapD.every((l) => mayTake.deleted(l.trimmed)) ||
        !gapA.every((l) => mayTake.added(l.trimmed))
      ) {
        continue;
      }
      const unit = (dir === 1 ? startsAt : endsAt).get(at(nd, na));
      if (unit) {
        if (reflow && !isReflowGap(gapD, gapA)) continue;
        return { ...unit, aligned: unitAligned(unit) + computeLcs(gapD, gapA), reflow };
      }
      // Otherwise an island of matching lines no move holds, with a substantive line
      const pairs = (d: number, a: number): boolean => {
        const text = dRun.lines[d]!.trimmed;
        return (
          !dRun.claimed[d] &&
          !aRun.claimed[a] &&
          text === aRun.lines[a]!.trimmed &&
          mayTake.deleted(text) &&
          mayTake.added(text)
        );
      };
      if (!pairs(nd, na)) continue;
      if (reflow && !isReflowGap(gapD, gapA)) continue;
      let fd = nd;
      let fa = na;
      while (
        fd + dir >= 0 &&
        fa + dir >= 0 &&
        fd + dir < dRun.lines.length &&
        fa + dir < aRun.lines.length &&
        pairs(fd + dir, fa + dir)
      ) {
        fd += dir;
        fa += dir;
      }
      const dStart = Math.min(nd, fd);
      const dEnd = Math.max(nd, fd);
      if (!hasSubstantiveLine(dRun.lines, dStart, dEnd)) continue;
      return {
        dStart,
        dEnd,
        aStart: Math.min(na, fa),
        aEnd: Math.max(na, fa),
        aligned: dEnd - dStart + 1 + computeLcs(gapD, gapA),
        reflow,
      };
    }
    return null;
  };

  // Moves in one chain walk the same steps. Each step, and where a walk goes from each edge in
  // total, is computed once per edge, so a long chain is walked once rather than once per move.
  const steps = new Map<number, JoinStep | null>();
  const summaries = new Map<number, WalkSummary>();
  const edgeKey = (d: number, a: number, dir: 1 | -1): number => at(d, a) * 2 + (dir === 1 ? 1 : 0);
  const step = (d: number, a: number, dir: 1 | -1): JoinStep | null => {
    const key = edgeKey(d, a, dir);
    let cached = steps.get(key);
    if (cached === undefined) {
      cached = findStep(d, a, dir);
      steps.set(key, cached);
    }
    return cached;
  };
  const nextEdge = (s: JoinStep, dir: 1 | -1): [number, number] =>
    dir === 1 ? [s.dEnd, s.aEnd] : [s.dStart, s.aStart];
  const summarize = (edgeD: number, edgeA: number, dir: 1 | -1): WalkSummary => {
    const path: Array<[number, number, JoinStep]> = [];
    let d = edgeD;
    let a = edgeA;
    let tail: WalkSummary;
    while (true) {
      const cached = summaries.get(edgeKey(d, a, dir));
      if (cached) {
        tail = cached;
        break;
      }
      const s = step(d, a, dir);
      if (!s) {
        tail = {
          endD: d,
          endA: a,
          steps: 0,
          aligned: 0,
          firstReflow: -1,
          preD: d,
          preA: a,
          preAligned: 0,
        };
        summaries.set(edgeKey(d, a, dir), tail);
        break;
      }
      path.push([d, a, s]);
      [d, a] = nextEdge(s, dir);
    }
    for (let i = path.length - 1; i >= 0; i--) {
      const [pd, pa, s] = path[i]!;
      tail = {
        endD: tail.endD,
        endA: tail.endA,
        steps: tail.steps + 1,
        aligned: tail.aligned + s.aligned,
        firstReflow: s.reflow ? 0 : tail.firstReflow === -1 ? -1 : tail.firstReflow + 1,
        preD: s.reflow ? pd : tail.preD,
        preA: s.reflow ? pa : tail.preA,
        preAligned: s.reflow ? 0 : tail.preAligned + s.aligned,
      };
      summaries.set(edgeKey(pd, pa, dir), tail);
    }
    return tail;
  };
  const walkSteps = (edgeD: number, edgeA: number, dir: 1 | -1, count: number): JoinStep[] => {
    const out: JoinStep[] = [];
    let d = edgeD;
    let a = edgeA;
    while (out.length < count) {
      const s = step(d, a, dir)!;
      out.push(s);
      [d, a] = nextEdge(s, dir);
    }
    return out;
  };
  const passes = (e: JoinExtent): boolean =>
    2 * e.aligned >= minSimilarity * (e.dEnd - e.dStart + 1 + (e.aEnd - e.aStart + 1));

  for (const seed of units) {
    if (!inTime()) return null;
    const backward = summarize(seed.dStart, seed.aStart, -1);
    const forward = summarize(seed.dEnd, seed.aEnd, 1);
    if (backward.firstReflow === -1 && forward.firstReflow === -1) continue;

    let extent: JoinExtent = {
      dStart: backward.endD,
      dEnd: forward.endD,
      aStart: backward.endA,
      aEnd: forward.endA,
      aligned: unitAligned(seed) + backward.aligned + forward.aligned,
    };
    if (!passes(extent)) {
      // The farthest extent past the first reflows that passes, from the part of the walk
      // before them, which the summary gives without walking it
      const bPre = backward.firstReflow === -1 ? backward.steps : backward.firstReflow;
      const fPre = forward.firstReflow === -1 ? forward.steps : forward.firstReflow;
      const back = walkSteps(
        backward.preD,
        backward.preA,
        -1,
        Math.min(backward.steps - bPre, MAX_FALLBACK_REFLOW_STEPS),
      );
      const fwd = walkSteps(
        forward.preD,
        forward.preA,
        1,
        Math.min(forward.steps - fPre, MAX_FALLBACK_REFLOW_STEPS),
      );
      const backAligned = [0];
      for (const s of back) backAligned.push(backAligned.at(-1)! + s.aligned);
      const fwdAligned = [0];
      for (const s of fwd) fwdAligned.push(fwdAligned.at(-1)! + s.aligned);
      const preAligned = unitAligned(seed) + backward.preAligned + forward.preAligned;
      // The extent after `b` steps back and `f` forward past the first reflows
      const at2 = (b: number, f: number): JoinExtent => ({
        dStart: b > 0 ? back[b - 1]!.dStart : backward.preD,
        dEnd: f > 0 ? fwd[f - 1]!.dEnd : forward.preD,
        aStart: b > 0 ? back[b - 1]!.aStart : backward.preA,
        aEnd: f > 0 ? fwd[f - 1]!.aEnd : forward.preA,
        aligned: preAligned + backAligned[b]! + fwdAligned[f]!,
      });
      let b = back.length;
      let f = fwd.length;
      while (b > 0 && !passes(at2(b, 0))) b--;
      while (f > 0 && !passes(at2(b, f))) f--;
      if (b === 0 && f === 0) continue;
      extent = at2(b, f);
    }
    const key = `${extent.dStart}-${extent.dEnd}:${extent.aStart}-${extent.aEnd}`;
    if (proposed.has(key)) continue;
    proposed.add(key);
    proposals.push(extent);
  }
  return proposals;
}

/**
 * Joins moves across reflowed code, after every pass. A call joined onto one line or split
 * across several (`isReflowGap`) ends a move in every pass, so a block moved with one shows as
 * several moves. From each plain 1 -> 1 move, a walk crosses such gaps and 1-line edits, taking
 * whole each move between the same two runs it reaches and each island of matching lines no
 * move holds. An extent that crossed a reflow and whose line pairs are `minSimilarity` of it
 * becomes one move in place of the moves inside it; when the whole walk falls short, the
 * farthest extent within `MAX_FALLBACK_REFLOW_STEPS` steps of its first reflow that does not.
 *
 * Joins only ever join or extend moves: one that would shorten any move, by as little as part of
 * a line, or take a line another move holds, is not applied, so every line the passes found
 * moved stays moved.
 */
function joinAcrossReflows(
  moves: CodeMove[],
  delRuns: LineRun[],
  addRuns: LineRun[],
  shortRunDels: IndexedLine[],
  shortRunAdds: IndexedLine[],
  minSimilarity: number,
  inTime: () => boolean,
): void {
  if (moves.length === 0) return;
  // Where each changed line sits in the runs, per file, so a move finds its lines directly
  type Slots = Map<string, Map<number, Array<{ runIdx: number; idx: number }>>>;
  const slotsOf = (runs: LineRun[]): Slots => {
    const byPath: Slots = new Map();
    runs.forEach((run, runIdx) => {
      let byLine = byPath.get(run.path);
      if (!byLine) {
        byLine = new Map();
        byPath.set(run.path, byLine);
      }
      for (let idx = 0; idx < run.lines.length; idx++) {
        const line = run.lines[idx]!.lineNumber;
        const slots = byLine.get(line);
        if (slots) slots.push({ runIdx, idx });
        else byLine.set(line, [{ runIdx, idx }]);
      }
    });
    return byPath;
  };
  const delSlots = slotsOf(delRuns);
  const addSlots = slotsOf(addRuns);
  /** Sets `claimed` for a location's lines in the runs of its file. */
  const setClaimed = (runs: LineRun[], slots: Slots, loc: MoveLocation, value: boolean): void => {
    const byLine = slots.get(loc.path);
    if (!byLine) return;
    for (let line = loc.startLine; line <= loc.endLine; line++) {
      for (const { runIdx, idx } of byLine.get(line) ?? []) runs[runIdx]!.claimed[idx] = value;
    }
  };
  // Every line a move holds counts as claimed, including those of moves found outside the runs
  // (the symbol post-pass)
  const claimMoves = (): void => {
    for (const move of moves) {
      setClaimed(delRuns, delSlots, move.source, true);
      setClaimed(addRuns, addSlots, move.target, true);
    }
  };
  claimMoves();

  /** The run and indices of a file's lines `first` to `last`, when they lie in one run. */
  const spanOf = (runs: LineRun[], slots: Slots, path: string, first: number, last: number) => {
    if (first > last) return null;
    for (const { runIdx, idx } of slots.get(path)?.get(first) ?? []) {
      const end = idx + (last - first);
      if (runs[runIdx]!.lines[end]?.lineNumber === last) return { runIdx, start: idx, end };
    }
    return null;
  };
  const release = (runs: LineRun[], slots: Slots, path: string, line: number): void =>
    setClaimed(runs, slots, { path, startLine: line, endLine: line }, false);

  // The moves a join may take whole, per pair of runs. A boundary line a move takes only part of,
  // on either side, is to a walk part of the gap beside the move on both sides: a reflowed call's
  // last piece is often absorbed onto the next move's first line. A join that crosses it takes the
  // whole line; one that would leave part of a move behind is not applied (below).
  const unitsByPair = new Map<string, { dRunIdx: number; aRunIdx: number; units: JoinUnit[] }>();
  for (const move of moves) {
    if (isGroupMove(move) || move.symbol) continue;
    const { source, target } = move;
    const cutStart = source.startColumn !== undefined || target.startColumn !== undefined;
    const cutEnd = source.endColumn !== undefined || target.endColumn !== undefined;
    const first = (loc: MoveLocation) => loc.startLine + (cutStart ? 1 : 0);
    const last = (loc: MoveLocation) => loc.endLine - (cutEnd ? 1 : 0);
    const src = spanOf(delRuns, delSlots, source.path, first(source), last(source));
    const tgt = spanOf(addRuns, addSlots, target.path, first(target), last(target));
    if (!src || !tgt) continue;
    const pairKey = `${src.runIdx}:${tgt.runIdx}`;
    let pair = unitsByPair.get(pairKey);
    if (!pair) {
      pair = { dRunIdx: src.runIdx, aRunIdx: tgt.runIdx, units: [] };
      unitsByPair.set(pairKey, pair);
    }
    pair.units.push({
      dStart: src.start,
      dEnd: src.end,
      aStart: tgt.start,
      aEnd: tgt.end,
      exact: move.kind === "exact",
    });
    if (cutStart) {
      release(delRuns, delSlots, source.path, source.startLine);
      release(addRuns, addSlots, target.path, target.startLine);
    }
    if (cutEnd) {
      release(delRuns, delSlots, source.path, source.endLine);
      release(addRuns, addSlots, target.path, target.endLine);
    }
  }

  // A join takes a deleted line only if no unclaimed added line outside its pair of runs matches
  // it, and an added line only if no unclaimed deleted line outside the pair does. Lines the passes
  // left unclaimed because they also match elsewhere (code that stayed in its file, re-indented, or
  // a block two files deleted) are not attributed by position alone. A line in a run too short to
  // be a move is always such a place.
  const runOfText = (runs: LineRun[], shortRunLines: IndexedLine[]): Map<string, number> => {
    const runOf = new Map<string, number>();
    runs.forEach((run, runIdx) => {
      run.lines.forEach((line, i) => {
        if (run.claimed[i]) return;
        const seen = runOf.get(line.trimmed);
        runOf.set(line.trimmed, seen === undefined || seen === runIdx ? runIdx : -1);
      });
    });
    for (const line of shortRunLines) runOf.set(line.trimmed, -1);
    return runOf;
  };
  const delRunOfText = runOfText(delRuns, shortRunDels);
  const addRunOfText = runOfText(addRuns, shortRunAdds);

  const inPair = (runOf: number | undefined, runIdx: number) =>
    runOf === undefined || runOf === runIdx;
  const takesFor = (dRunIdx: number, aRunIdx: number): JoinTakes => ({
    deleted: (text) => inPair(addRunOfText.get(text), aRunIdx),
    added: (text) => inPair(delRunOfText.get(text), dRunIdx),
  });

  const proposals: Array<JoinExtent & { dRunIdx: number; aRunIdx: number }> = [];
  for (const { dRunIdx, aRunIdx, units } of unitsByPair.values()) {
    const found = proposeJoins(
      delRuns[dRunIdx]!,
      addRuns[aRunIdx]!,
      units,
      takesFor(dRunIdx, aRunIdx),
      minSimilarity,
      inTime,
    );
    if (!found) return;
    for (const extent of found) proposals.push({ ...extent, dRunIdx, aRunIdx });
  }
  if (proposals.length === 0) return;
  claimMoves();

  // The moves holding each line, per file and side, so a join looks only at its own lines
  type Owners = Map<string, Map<number, Set<CodeMove>>>;
  const oldOwners: Owners = new Map();
  const newOwners: Owners = new Map();
  const own = (owners: Owners, loc: MoveLocation, move: CodeMove, holds: boolean): void => {
    let byLine = owners.get(loc.path);
    if (!byLine) {
      byLine = new Map();
      owners.set(loc.path, byLine);
    }
    for (let line = loc.startLine; line <= loc.endLine; line++) {
      let held = byLine.get(line);
      if (!held) {
        held = new Set();
        byLine.set(line, held);
      }
      if (holds) held.add(move);
      else held.delete(move);
    }
  };
  const ownersOf = (owners: Owners, path: string, from: number, to: number, out: Set<CodeMove>) => {
    const byLine = owners.get(path);
    if (!byLine) return;
    for (let line = from; line <= to; line++) {
      for (const move of byLine.get(line) ?? []) out.add(move);
    }
  };
  for (const move of moves) {
    own(oldOwners, move.source, move, true);
    own(newOwners, move.target, move, true);
  }
  /** Whether `outer` holds every character of `inner` (same path), partial lines included. */
  const covers = (outer: MoveLocation, inner: MoveLocation): boolean =>
    (outer.startLine < inner.startLine ||
      (outer.startLine === inner.startLine &&
        (outer.startColumn ?? 1) <= (inner.startColumn ?? 1))) &&
    (outer.endLine > inner.endLine ||
      (outer.endLine === inner.endLine &&
        (outer.endColumn === undefined ||
          (inner.endColumn !== undefined && outer.endColumn >= inner.endColumn))));

  // Where extents overlap, the one starting last first: that fits the most joins into a chain,
  // and an extent wholly containing an applied join still replaces it
  proposals.sort(
    (a, b) =>
      b.dRunIdx - a.dRunIdx || b.dStart - a.dStart || b.aRunIdx - a.aRunIdx || b.aStart - a.aStart,
  );
  const removed = new Set<CodeMove>();
  for (const cand of proposals) {
    const dRun = delRuns[cand.dRunIdx]!;
    const aRun = addRuns[cand.aRunIdx]!;
    const srcStart = dRun.lines[cand.dStart]!.lineNumber;
    const srcEnd = dRun.lines[cand.dEnd]!.lineNumber;
    const tgtStart = aRun.lines[cand.aStart]!.lineNumber;
    const tgtEnd = aRun.lines[cand.aEnd]!.lineNumber;

    // It replaces every move it overlaps (some may be earlier joins), so each must be a plain
    // move between the same two files that the joined move covers, to the character
    const overlapping = new Set<CodeMove>();
    ownersOf(oldOwners, dRun.path, srcStart, srcEnd, overlapping);
    ownersOf(newOwners, aRun.path, tgtStart, tgtEnd, overlapping);
    const inside = [...overlapping];
    const replaceable = inside.every(
      (move) =>
        !isGroupMove(move) &&
        !move.symbol &&
        move.source.path === dRun.path &&
        move.target.path === aRun.path,
    );
    if (!replaceable) continue;

    for (const move of inside) {
      setClaimed(delRuns, delSlots, move.source, false);
      setClaimed(addRuns, addSlots, move.target, false);
    }
    // A boundary line it absorbs is taken by the same rule as the walk's lines, unless a move it
    // replaces already held it
    const mayTake = takesFor(cand.dRunIdx, cand.aRunIdx);
    const heldInside = (line: number, side: "source" | "target"): boolean =>
      inside.some((move) => move[side].startLine <= line && line <= move[side].endLine);
    const mayAbsorb = (delIdx: number, addIdx: number): boolean => {
      const del = dRun.lines[delIdx]!;
      const add = aRun.lines[addIdx]!;
      return (
        (heldInside(del.lineNumber, "source") || mayTake.deleted(del.trimmed)) &&
        (heldInside(add.lineNumber, "target") || mayTake.added(add.trimmed))
      );
    };
    const joined = claimCandidateWithBoundaries(
      dRun,
      {
        delStart: cand.dStart,
        delEnd: cand.dEnd,
        addStart: cand.aStart,
        addEnd: cand.aEnd,
        kind: "edited",
      },
      aRun,
      mayAbsorb,
    );
    if (
      !inside.every(
        (move) => covers(joined.source, move.source) && covers(joined.target, move.target),
      )
    ) {
      setClaimed(delRuns, delSlots, joined.source, false);
      setClaimed(addRuns, addSlots, joined.target, false);
      for (const move of inside) {
        setClaimed(delRuns, delSlots, move.source, true);
        setClaimed(addRuns, addSlots, move.target, true);
      }
      continue;
    }
    for (const move of inside) {
      own(oldOwners, move.source, move, false);
      own(newOwners, move.target, move, false);
      removed.add(move);
    }
    own(oldOwners, joined.source, joined, true);
    own(newOwners, joined.target, joined, true);
    moves.push(joined);
  }
  if (removed.size > 0) {
    const kept = moves.filter((move) => !removed.has(move));
    moves.length = 0;
    moves.push(...kept);
  }
}

export function detectMoves(
  files: DiffFile[],
  options?: MoveDetectionOptions,
  onProgress?: MoveProgressCallback,
  outlines?: MoveOutlinesMap,
): MoveDetectionResult {
  const minLines = options?.minLines ?? PHASE_A_OPTIONS.minLines;
  const maxCandidates = options?.maxCandidates ?? PHASE_A_OPTIONS.maxCandidates;
  const maxMoves = options?.maxMoves ?? PHASE_A_OPTIONS.maxMoves;
  const maxDiffLinesPerFile = options?.maxDiffLinesPerFile ?? PHASE_A_OPTIONS.maxDiffLinesPerFile;
  const maxTimeMs = options?.maxTimeMs ?? PHASE_A_OPTIONS.maxTimeMs;
  const minSimilarity = options?.minSimilarity ?? PHASE_A_OPTIONS.minSimilarity;
  const maxFiles = options?.maxFiles ?? PHASE_A_OPTIONS.maxFiles;
  const now = options?.now ?? Date.now;

  const startTime = now();
  let curtailed = false;
  let skippedFiles = 0;
  const skippedPaths: string[] = [];
  let candidateEvaluations = 0;

  const moves: CodeMove[] = [];

  const emitProgress = (pass: 1 | 2 | 3): void => {
    if (!onProgress) return;
    try {
      onProgress({
        pass,
        moves: moves.slice(),
      });
    } catch {
      // Progress callbacks must not abort detection.
    }
  };

  const delRuns: LineRun[] = [];
  const addRuns: LineRun[] = [];
  // Changed lines in runs too short to be moves: places a line could also come from or go to
  const shortRunDels: IndexedLine[] = [];
  const shortRunAdds: IndexedLine[] = [];
  const contextRuns: string[][] = [];
  const fileChanges: FileChangedLines[] = [];

  let fileCounter = 0;
  let hunkCounter = 0;
  let segmentCounter = 0;
  let blockCounter = 0;
  let runCounter = 0;

  let activeFiles = files;
  if (activeFiles.length > maxFiles) {
    const excess = activeFiles.slice(maxFiles);
    skippedFiles += excess.length;
    for (const f of excess) {
      const p = f.path ?? f.oldPath ?? "";
      if (skippedPaths.length < MAX_SKIPPED_PATHS && p) {
        skippedPaths.push(p);
      }
    }
    activeFiles = activeFiles.slice(0, maxFiles);
    curtailed = true;
  }

  for (const file of activeFiles) {
    const fileId = ++fileCounter;

    if (file.binary) {
      continue;
    }

    if (file.status === "renamed" && file.hunks.length === 0) {
      continue;
    }

    const totalLines = file.hunks.reduce((acc, h) => acc + h.lines.length, 0);
    if (totalLines > maxDiffLinesPerFile) {
      skippedFiles++;
      curtailed = true;
      const filePath = file.path ?? file.oldPath ?? "";
      if (skippedPaths.length < MAX_SKIPPED_PATHS && filePath) {
        skippedPaths.push(filePath);
      }
      continue;
    }

    const sourcePath = file.oldPath ?? file.path ?? "";
    const targetPath = file.path ?? file.oldPath ?? "";
    const removedLines = outlines ? new Set<number>() : null;
    const addedLines = outlines ? new Set<number>() : null;
    const oldDiffLines = outlines ? new Map<number, string>() : null;
    const newDiffLines = outlines ? new Map<number, string>() : null;
    const fileHunks = outlines ? ([] as HunkLineSpan[]) : null;

    for (const hunk of file.hunks) {
      const hunkId = ++hunkCounter;
      const hunkSegment: HunkSegment = {
        segmentId: ++segmentCounter,
        fileId,
        dels: [],
        adds: [],
        delBlocks: [],
        addBlocks: [],
      };
      let currentDel: IndexedLine[] = [];
      let currentAdd: IndexedLine[] = [];
      let currentContext: string[] = [];
      let blockId = ++blockCounter;

      const flushContext = () => {
        if (currentContext.length > 0) {
          contextRuns.push(currentContext);
          currentContext = [];
        }
      };

      const flushDel = () => {
        const segmentOffset = hunkSegment.dels.length;
        for (const l of currentDel) {
          hunkSegment.dels.push(l);
          hunkSegment.delBlocks.push(blockId);
        }
        if (currentDel.length >= minLines) {
          delRuns.push({
            runId: ++runCounter,
            fileId,
            path: sourcePath,
            hunkId,
            segment: hunkSegment,
            segmentOffset,
            blockId,
            hunkOldStart: hunk.oldStart,
            hunkNewStart: hunk.newStart,
            lines: currentDel,
            claimed: Array.from({ length: currentDel.length }, () => false),
          });
        } else {
          shortRunDels.push(...currentDel);
        }
        currentDel = [];
      };

      const flushAdd = () => {
        const segmentOffset = hunkSegment.adds.length;
        for (const l of currentAdd) {
          hunkSegment.adds.push(l);
          hunkSegment.addBlocks.push(blockId);
        }
        if (currentAdd.length >= minLines) {
          addRuns.push({
            runId: ++runCounter,
            fileId,
            path: targetPath,
            hunkId,
            segment: hunkSegment,
            segmentOffset,
            blockId,
            hunkOldStart: hunk.oldStart,
            hunkNewStart: hunk.newStart,
            lines: currentAdd,
            claimed: Array.from({ length: currentAdd.length }, () => false),
          });
        } else {
          shortRunAdds.push(...currentAdd);
        }
        currentAdd = [];
      };

      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;

      for (const line of hunk.lines) {
        if (line.type === "del") {
          flushAdd();
          flushContext();
          const lineNum = line.oldNumber ?? oldLine;
          currentDel.push({
            lineNumber: lineNum,
            text: line.text,
            trimmed: line.text.trim(),
            trimStarted: line.text.trimStart(),
          });
          if (removedLines && oldDiffLines) {
            removedLines.add(lineNum);
            oldDiffLines.set(lineNum, line.text);
          }
          oldLine = lineNum + 1;
        } else if (line.type === "add") {
          flushDel();
          flushContext();
          const lineNum = line.newNumber ?? newLine;
          currentAdd.push({
            lineNumber: lineNum,
            text: line.text,
            trimmed: line.text.trim(),
            trimStarted: line.text.trimStart(),
          });
          if (addedLines && newDiffLines) {
            addedLines.add(lineNum);
            newDiffLines.set(lineNum, line.text);
          }
          newLine = lineNum + 1;
        } else {
          flushDel();
          flushAdd();
          blockId = ++blockCounter;
          if (line.type === "context") {
            const trimmed = line.text.trim();
            const trimStarted = line.text.trimStart();
            currentContext.push(trimmed);
            const bothNull = line.oldNumber == null && line.newNumber == null;
            if (line.oldNumber != null || bothNull) {
              const oldNum = line.oldNumber ?? oldLine;
              hunkSegment.delBlocks.push(-1);
              hunkSegment.dels.push({
                lineNumber: oldNum,
                text: line.text,
                trimmed,
                trimStarted,
              });
              oldDiffLines?.set(oldNum, line.text);
              oldLine = oldNum + 1;
            }
            if (line.newNumber != null || bothNull) {
              const newNum = line.newNumber ?? newLine;
              hunkSegment.addBlocks.push(-1);
              hunkSegment.adds.push({
                lineNumber: newNum,
                text: line.text,
                trimmed,
                trimStarted,
              });
              newDiffLines?.set(newNum, line.text);
              newLine = newNum + 1;
            }
          } else {
            flushContext();
          }
        }
      }

      flushDel();
      flushAdd();
      flushContext();

      if (fileHunks) {
        fileHunks.push({
          hunkId,
          oldStart: hunk.oldStart,
          oldEnd: Math.max(hunk.oldStart, oldLine - 1),
          newStart: hunk.newStart,
          newEnd: Math.max(hunk.newStart, newLine - 1),
        });
      }
    }

    if (removedLines && addedLines && oldDiffLines && newDiffLines && fileHunks) {
      fileChanges.push({
        fileId,
        file,
        sourcePath,
        targetPath,
        removedLines,
        addedLines,
        oldDiffLines,
        newDiffLines,
        hunks: fileHunks,
      });
    }
  }

  const contextHaystack = "\n" + contextRuns.map((run) => run.join("\n")).join("\n\0\n") + "\n";

  const checkWallClock = (): boolean => {
    if (now() - startTime >= maxTimeMs) {
      curtailed = true;
      return false;
    }
    return true;
  };

  const checkBudget = (): boolean => {
    if (candidateEvaluations >= maxCandidates) {
      curtailed = true;
      return false;
    }
    return checkWallClock();
  };

  // -------------------------------------------------------------
  // Pre-pass: Whole-symbol moves (when outlines are provided)
  // -------------------------------------------------------------
  let identicalSymbolByRange: Map<string, CodeMoveSymbol> | null = null;
  let symbolPrepass: SymbolMovePrepassResult | null = null;
  const prepassMaxTimeMs = maxTimeMs * PREPASS_WALL_CLOCK_SHARE;
  if (outlines && now() - startTime < prepassMaxTimeMs && moves.length < maxMoves) {
    symbolPrepass = detectSymbolMoves(fileChanges, outlines, {
      maxMoves: maxMoves - moves.length,
      checkWallClock: () => now() - startTime < prepassMaxTimeMs,
      computeMoveId,
    });

    if (symbolPrepass.curtailed) {
      curtailed = true;
    }

    if (symbolPrepass.identicalSymbolMoves.length > 0) {
      identicalSymbolByRange = new Map<string, CodeMoveSymbol>();
      for (const pair of symbolPrepass.identicalSymbolMoves) {
        const rangeKey = `${formatLocationKey(pair.source)}->${formatLocationKey(pair.target)}`;
        identicalSymbolByRange.set(rangeKey, pair.symbol);
      }
    }

    if (symbolPrepass.moves.length > 0) {
      moves.push(...symbolPrepass.moves);

      for (const dRun of delRuns) {
        const claimedSet = symbolPrepass.claimedOld.get(dRun.fileId);
        if (!claimedSet) continue;
        for (let i = 0; i < dRun.lines.length; i++) {
          if (claimedSet.has(dRun.lines[i]!.lineNumber)) {
            dRun.claimed[i] = true;
          }
        }
      }

      for (const aRun of addRuns) {
        const claimedSet = symbolPrepass.claimedNew.get(aRun.fileId);
        if (!claimedSet) continue;
        for (let j = 0; j < aRun.lines.length; j++) {
          if (claimedSet.has(aRun.lines[j]!.lineNumber)) {
            aRun.claimed[j] = true;
          }
        }
      }
    }
  }

  const collectKgramPassGroups = (
    getKey: (line: IndexedLine) => string,
    baseKind: "exact" | "edited",
    baseWeight: number,
  ): CandidateGroup[] => {
    const kgramIndex = new Map<string, Array<{ runIdx: number; lineIdx: number }>>();

    for (let r = 0; r < delRuns.length; r++) {
      const run = delRuns[r]!;
      for (let i = 0; i <= run.lines.length - minLines; i++) {
        let anyClaimed = false;
        for (let k = 0; k < minLines; k++) {
          if (run.claimed[i + k]) {
            anyClaimed = true;
            break;
          }
        }
        if (anyClaimed) continue;

        const kgram = run.lines
          .slice(i, i + minLines)
          .map(getKey)
          .join("\n");
        let entries = kgramIndex.get(kgram);
        if (!entries) {
          entries = [];
          kgramIndex.set(kgram, entries);
        }
        entries.push({ runIdx: r, lineIdx: i });
      }
    }

    const baseCandidates: MatchCandidate[] = [];
    const seenBase = new Set<string>();

    scan: for (let ar = 0; ar < addRuns.length; ar++) {
      if (!checkBudget()) break scan;
      const aRun = addRuns[ar]!;

      for (let j = 0; j <= aRun.lines.length - minLines; j++) {
        if ((j & 127) === 0 && !checkBudget()) break scan;
        let anyClaimed = false;
        for (let k = 0; k < minLines; k++) {
          if (aRun.claimed[j + k]) {
            anyClaimed = true;
            break;
          }
        }
        if (anyClaimed) continue;

        const kgram = aRun.lines
          .slice(j, j + minLines)
          .map(getKey)
          .join("\n");
        const matches = kgramIndex.get(kgram);
        if (!matches) continue;

        for (const match of matches) {
          candidateEvaluations++;
          if (!checkBudget()) break scan;

          const dRun = delRuns[match.runIdx]!;
          let dStart = match.lineIdx;
          let aStart = j;

          while (
            dStart > 0 &&
            aStart > 0 &&
            !dRun.claimed[dStart - 1] &&
            !aRun.claimed[aStart - 1] &&
            getKey(dRun.lines[dStart - 1]!) === getKey(aRun.lines[aStart - 1]!)
          ) {
            dStart--;
            aStart--;
          }

          let dEnd = match.lineIdx + minLines - 1;
          let aEnd = j + minLines - 1;

          while (
            dEnd + 1 < dRun.lines.length &&
            aEnd + 1 < aRun.lines.length &&
            !dRun.claimed[dEnd + 1] &&
            !aRun.claimed[aEnd + 1] &&
            getKey(dRun.lines[dEnd + 1]!) === getKey(aRun.lines[aEnd + 1]!)
          ) {
            dEnd++;
            aEnd++;
          }

          const matchLen = dEnd - dStart + 1;
          if (matchLen < minLines) continue;

          const key = `${match.runIdx}:${dStart}-${dEnd}->${ar}:${aStart}-${aEnd}`;
          if (seenBase.has(key)) continue;
          seenBase.add(key);

          const subLines = dRun.lines.slice(dStart, dEnd + 1);
          if (!hasMeaningfulContent(subLines)) continue;

          if (
            isSameHunkReplacement(dRun, dStart, dEnd, aRun, aStart, aEnd, minLines, minSimilarity)
          ) {
            continue;
          }

          baseCandidates.push({
            delRunIdx: match.runIdx,
            delStart: dStart,
            delEnd: dEnd,
            addRunIdx: ar,
            addStart: aStart,
            addEnd: aEnd,
            length: matchLen,
            kind: baseKind,
            score: matchLen * baseWeight,
          });
        }
      }
    }

    const baseGroups = filterCandidatesWithFanOut(
      baseCandidates,
      delRuns,
      addRuns,
      contextHaystack,
    );
    return expandSingleGroupsWithInternalEdits(
      baseCandidates,
      baseGroups,
      delRuns,
      addRuns,
      getKey,
      baseWeight,
      minLines,
      minSimilarity,
      checkWallClock,
    );
  };

  // -------------------------------------------------------------
  // Pass 1: Strict exact byte-equivalent line matches
  // -------------------------------------------------------------
  const exactGroups = collectKgramPassGroups((l) => l.text, "exact", 10);
  if (processCandidateGroups(exactGroups, delRuns, addRuns, moves, maxMoves)) {
    curtailed = true;
  }

  if (identicalSymbolByRange) {
    for (const move of moves) {
      if (!isGroupMove(move) && !move.symbol) {
        const rangeKey = `${formatLocationKey(move.source)}->${formatLocationKey(move.target)}`;
        const sym = identicalSymbolByRange.get(rangeKey);
        if (sym) {
          move.symbol = sym;
        }
      }
    }
  }

  emitProgress(1);

  // -------------------------------------------------------------
  // Pass 2: Indentation-adjusted moves (kind: "edited")
  // -------------------------------------------------------------
  if (checkBudget() && moves.length < maxMoves) {
    const indentGroups = collectKgramPassGroups((l) => l.trimStarted, "edited", 8);
    if (processCandidateGroups(indentGroups, delRuns, addRuns, moves, maxMoves)) {
      curtailed = true;
    }

    emitProgress(2);
  } else if (moves.length >= maxMoves) {
    curtailed = true;
  }

  // -------------------------------------------------------------
  // Pass 3: Lightly edited candidates with internal inserts/deletes (kind: "edited")
  // -------------------------------------------------------------
  if (checkBudget() && moves.length < maxMoves) {
    const editedCandidates: MatchCandidate[] = [];
    const seenEdited = new Set<string>();

    pass3: for (let dr = 0; dr < delRuns.length; dr++) {
      if (!checkBudget()) break pass3;
      const dRun = delRuns[dr]!;

      for (let ar = 0; ar < addRuns.length; ar++) {
        if (!checkBudget()) break pass3;
        const aRun = addRuns[ar]!;

        // Fast skip for one change block when fewer than `minLines` lines on either side remain
        // unpaired in the monotonic in-place alignment. Across an unchanged row the pairing is not
        // shown, so the runs still compete (see `isSameHunkReplacement`).
        if (
          (dRun.fileId === aRun.fileId || dRun.path === aRun.path) &&
          dRun.segment.segmentId === aRun.segment.segmentId &&
          dRun.blockId === aRun.blockId
        ) {
          const seg = dRun.segment;
          const align = getSegmentAlignment(seg);
          if (
            seg.dels.length - align.pairedCount < minLines ||
            seg.adds.length - align.pairedCount < minLines
          ) {
            continue;
          }
        }

        // Anchor lines to seed lightly edited regions
        for (let di = 0; di < dRun.lines.length; di++) {
          if ((di & 127) === 0 && !checkBudget()) break pass3;
          if (dRun.claimed[di]) continue;
          const dLine = dRun.lines[di]!;
          if (!isIdentifyingLine(dLine.trimmed)) continue;

          for (let ai = 0; ai < aRun.lines.length; ai++) {
            if (aRun.claimed[ai]) continue;
            const aLine = aRun.lines[ai]!;
            if (dLine.trimmed !== aLine.trimmed) continue;

            candidateEvaluations++;
            if (!checkBudget()) break pass3;

            const { dStart, dEnd, aStart, aEnd } = expandOutwardSimilar(dRun, aRun, di, ai);

            const dLen = dEnd - dStart + 1;
            const aLen = aEnd - aStart + 1;
            if (dLen < minLines || aLen < minLines) continue;

            const key = `${dr}:${dStart}-${dEnd}->${ar}:${aStart}-${aEnd}`;
            if (seenEdited.has(key)) continue;
            seenEdited.add(key);

            const dSlice = dRun.lines.slice(dStart, dEnd + 1);
            const aSlice = aRun.lines.slice(aStart, aEnd + 1);

            if (!hasMeaningfulContent(dSlice) || !hasMeaningfulContent(aSlice)) continue;

            if (
              isSameHunkReplacement(dRun, dStart, dEnd, aRun, aStart, aEnd, minLines, minSimilarity)
            ) {
              continue;
            }

            const lcs = computeLcs(dSlice, aSlice);
            const sim = (2 * lcs) / (dLen + aLen);

            if (sim >= minSimilarity) {
              editedCandidates.push({
                delRunIdx: dr,
                delStart: dStart,
                delEnd: dEnd,
                addRunIdx: ar,
                addStart: aStart,
                addEnd: aEnd,
                length: Math.max(dLen, aLen),
                kind: "edited",
                score: Math.round(sim * Math.max(dLen, aLen) * 6),
              });
            }
          }
        }
      }
    }

    const unambiguousEdited = filterAmbiguousCandidates(editedCandidates);
    unambiguousEdited.sort((a, b) => b.score - a.score);

    for (const cand of unambiguousEdited) {
      if (moves.length >= maxMoves) {
        curtailed = true;
        break;
      }
      const dRun = delRuns[cand.delRunIdx]!;
      const aRun = addRuns[cand.addRunIdx]!;

      let canClaim = true;
      for (let i = cand.delStart; i <= cand.delEnd; i++) {
        if (dRun.claimed[i]) {
          canClaim = false;
          break;
        }
      }
      if (canClaim) {
        for (let j = cand.addStart; j <= cand.addEnd; j++) {
          if (aRun.claimed[j]) {
            canClaim = false;
            break;
          }
        }
      }

      if (!canClaim) continue;

      moves.push(claimCandidateWithBoundaries(dRun, cand, aRun));
    }

    emitProgress(3);
  } else if (moves.length >= maxMoves) {
    curtailed = true;
  }

  // -------------------------------------------------------------
  // Post-pass: Below-floor identity moves on remaining unclaimed lines
  // -------------------------------------------------------------
  if (symbolPrepass && !curtailed && symbolPrepass.deferredMoves.length > 0) {
    const claimedOldLines = new Map<number, Set<number>>();
    for (const [fileId, set] of symbolPrepass.claimedOld) {
      claimedOldLines.set(fileId, new Set(set));
    }
    for (const dRun of delRuns) {
      let oldSet = claimedOldLines.get(dRun.fileId);
      for (let i = 0; i < dRun.lines.length; i++) {
        if (dRun.claimed[i]) {
          if (!oldSet) {
            oldSet = new Set<number>();
            claimedOldLines.set(dRun.fileId, oldSet);
          }
          oldSet.add(dRun.lines[i]!.lineNumber);
        }
      }
    }

    const claimedNewLines = new Map<number, Set<number>>();
    for (const [fileId, set] of symbolPrepass.claimedNew) {
      claimedNewLines.set(fileId, new Set(set));
    }
    for (const aRun of addRuns) {
      let newSet = claimedNewLines.get(aRun.fileId);
      for (let j = 0; j < aRun.lines.length; j++) {
        if (aRun.claimed[j]) {
          if (!newSet) {
            newSet = new Set<number>();
            claimedNewLines.set(aRun.fileId, newSet);
          }
          newSet.add(aRun.lines[j]!.lineNumber);
        }
      }
    }

    for (const deferred of symbolPrepass.deferredMoves) {
      const { leftFileId, rightFileId, move } = deferred;
      const srcKey = formatLocationKey(move.source);
      const tgtKey = formatLocationKey(move.target);
      const existing = moves.find(
        (m) =>
          !isGroupMove(m) &&
          formatLocationKey(m.source) === srcKey &&
          formatLocationKey(m.target) === tgtKey,
      );
      if (existing) {
        if (existing.symbol === undefined) {
          existing.symbol = move.symbol;
        }
        continue;
      }

      const oldClaimed = claimedOldLines.get(leftFileId);
      const newClaimed = claimedNewLines.get(rightFileId);
      let claimed = false;
      if (oldClaimed) {
        for (let line = move.source.startLine; line <= move.source.endLine; line++) {
          if (oldClaimed.has(line)) {
            claimed = true;
            break;
          }
        }
      }
      if (!claimed && newClaimed) {
        for (let line = move.target.startLine; line <= move.target.endLine; line++) {
          if (newClaimed.has(line)) {
            claimed = true;
            break;
          }
        }
      }
      if (claimed) continue;

      if (moves.length >= maxMoves) {
        curtailed = true;
        break;
      }

      let targetOldClaimed = oldClaimed;
      if (!targetOldClaimed) {
        targetOldClaimed = new Set<number>();
        claimedOldLines.set(leftFileId, targetOldClaimed);
      }
      for (let line = move.source.startLine; line <= move.source.endLine; line++) {
        targetOldClaimed.add(line);
      }

      let targetNewClaimed = newClaimed;
      if (!targetNewClaimed) {
        targetNewClaimed = new Set<number>();
        claimedNewLines.set(rightFileId, targetNewClaimed);
      }
      for (let line = move.target.startLine; line <= move.target.endLine; line++) {
        targetNewClaimed.add(line);
      }

      moves.push(move);
    }
  }

  if (checkWallClock()) {
    joinAcrossReflows(
      moves,
      delRuns,
      addRuns,
      shortRunDels,
      shortRunAdds,
      minSimilarity,
      checkWallClock,
    );
  }

  // Deterministic ordering of moves
  moves.sort((a, b) => {
    const pathCmp = a.source.path.localeCompare(b.source.path);
    if (pathCmp !== 0) return pathCmp;
    if (a.source.startLine !== b.source.startLine) return a.source.startLine - b.source.startLine;
    if (a.source.endLine !== b.source.endLine) return a.source.endLine - b.source.endLine;
    const targetPathCmp = a.target.path.localeCompare(b.target.path);
    if (targetPathCmp !== 0) return targetPathCmp;
    if (a.target.startLine !== b.target.startLine) return a.target.startLine - b.target.startLine;
    return a.target.endLine - b.target.endLine;
  });

  return {
    moves,
    curtailed,
    limited: curtailed,
    skippedFiles,
    skippedPaths,
  };
}
