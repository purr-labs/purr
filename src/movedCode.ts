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
export const DETECTOR_VERSION = "v14";

/**
 * Expected cryptographic SHA-256 hash of detector source files (`src/movedCode.ts`, `src/moveWorker.ts`, `src/symbolMoves.ts`, and `src/outlinesForMoves.ts`).
 *
 * GUARD:
 * A guard test in `test/detectorVersion.test.ts` validates that the actual source hash matches
 * this constant. If detector source is edited without updating this hash, the test fails
 * and instructs the author to determine whether detection output changed:
 * - If output CAN change: bump DETECTOR_VERSION and update DETECTOR_SOURCE_HASH.
 * - If the change is cosmetic: update DETECTOR_SOURCE_HASH and keep the version.
 */
export const DETECTOR_SOURCE_HASH =
  "070ece38f74daaca2b1d4c67405faeba3a0e5d26d9988155488ae31f41927caf";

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

interface LineRun {
  runId: number;
  fileId: number;
  path: string;
  hunkId: number;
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
  text: string;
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

function isSubstantive(trimmed: string): boolean {
  if (trimmed.length < 2) return false;
  // Punctuation and brackets only
  if (/^[{}()[\];,.<>:=+\-*/%&|^!~?]+$/.test(trimmed)) return false;
  // Pure control or comment keywords with optional trailing punctuation
  if (/^(break|continue|return|else|default|pass|nil|null)[;:]?$/.test(trimmed)) return false;
  if (/^(\/\/.*|\/\*.*\*\/|\*.*|#.*|--.*)$/.test(trimmed)) return false;
  // Must contain some identifier / alphanumeric chars
  return /[a-zA-Z0-9_]{2,}/.test(trimmed);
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
  const distinct = new Set<string>();
  for (const line of lines) {
    const tokens = line.text.match(/[a-zA-Z_$][a-zA-Z0-9_$]*/g);
    if (tokens) {
      for (const token of tokens) {
        if (!IDENTIFIER_STOPLIST.has(token)) {
          distinct.add(token);
        }
      }
    }
  }
  return distinct.size;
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
  cand: MatchCandidate,
  aRun: LineRun,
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
    !aRun.claimed[cand.addStart - 1]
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
    !aRun.claimed[cand.addEnd + 1]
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

function isSameHunkReplacement(
  delRun: LineRun,
  delStart: number,
  delEnd: number,
  addRun: LineRun,
  addStart: number,
  addEnd: number,
  kind: "exact" | "edited",
  minLines: number,
): boolean {
  // Check same file identity across rename
  const sameFile = delRun.fileId === addRun.fileId || delRun.path === addRun.path;
  if (!sameFile) return false;
  if (delRun.hunkId !== addRun.hunkId) return false;

  const delLineStart = delRun.lines[delStart]?.lineNumber ?? 0;
  const addLineStart = addRun.lines[addStart]?.lineNumber ?? 0;
  const delOffset = delLineStart - delRun.hunkOldStart;
  const addOffset = addLineStart - addRun.hunkNewStart;
  const displacement = Math.abs(delOffset - addOffset);

  const delLen = delEnd - delStart + 1;
  const addLen = addEnd - addStart + 1;
  const maxBlockLen = Math.max(delLen, addLen);

  // In-place replacement within same hunk
  if (displacement <= 1) return true;

  if (kind === "edited") {
    // For edited changes in the same hunk, require a clear non-overlapping displacement
    return displacement < maxBlockLen + minLines;
  }

  // Exact reordering in the same hunk (e.g. function swap)
  return displacement < Math.min(delLen, addLen);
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

function computeLcs(a: IndexedLine[], b: IndexedLine[]): number {
  const m = a.length;
  const n = b.length;
  if (m * n > MAX_LCS_CELLS) return 0;

  let prev = Array.from({ length: n + 1 }, () => 0);
  let curr = Array.from({ length: n + 1 }, () => 0);

  for (let i = 1; i <= m; i++) {
    const aLine = a[i - 1]?.trimmed ?? "";
    for (let j = 1; j <= n; j++) {
      const bLine = b[j - 1]?.trimmed ?? "";
      if (
        aLine === bLine ||
        (aLine.length > 0 && bLine.length > 0 && isLineSimilar(aLine, bLine))
      ) {
        curr[j] = (prev[j - 1] ?? 0) + 1;
      } else {
        curr[j] = Math.max(prev[j] ?? 0, curr[j - 1] ?? 0);
      }
    }
    const temp = prev;
    prev = curr;
    curr = temp;
  }

  return prev[n] ?? 0;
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

function extendInternalGaps(
  dRun: LineRun,
  dStart: number,
  dEnd: number,
  aRun: LineRun,
  aStart: number,
  aEnd: number,
): { dStart: number; dEnd: number; aStart: number; aEnd: number; hasInternalGap: boolean } {
  let ds = dStart;
  let de = dEnd;
  let as = aStart;
  let ae = aEnd;
  let hasGap = false;

  // Backward: check 1-line insertion in target: d[ds - 1] === a[as - 2]
  if (ds > 0 && as > 1 && !dRun.claimed[ds - 1] && !aRun.claimed[as - 2]) {
    if (dRun.lines[ds - 1]?.text === aRun.lines[as - 2]?.text) {
      ds--;
      as -= 2;
      hasGap = true;
      while (
        ds > 0 &&
        as > 0 &&
        !dRun.claimed[ds - 1] &&
        !aRun.claimed[as - 1] &&
        dRun.lines[ds - 1]?.text === aRun.lines[as - 1]?.text
      ) {
        ds--;
        as--;
      }
    }
  }

  // Backward: check 1-line deletion in target: d[ds - 2] === a[as - 1]
  if (ds > 1 && as > 0 && !dRun.claimed[ds - 2] && !aRun.claimed[as - 1]) {
    if (dRun.lines[ds - 2]?.text === aRun.lines[as - 1]?.text) {
      ds -= 2;
      as--;
      hasGap = true;
      while (
        ds > 0 &&
        as > 0 &&
        !dRun.claimed[ds - 1] &&
        !aRun.claimed[as - 1] &&
        dRun.lines[ds - 1]?.text === aRun.lines[as - 1]?.text
      ) {
        ds--;
        as--;
      }
    }
  }

  // Forward: check 1-line insertion in target: d[de + 1] === a[ae + 2]
  if (
    de + 1 < dRun.lines.length &&
    ae + 2 < aRun.lines.length &&
    !dRun.claimed[de + 1] &&
    !aRun.claimed[ae + 2]
  ) {
    if (dRun.lines[de + 1]?.text === aRun.lines[ae + 2]?.text) {
      de++;
      ae += 2;
      hasGap = true;
      while (
        de + 1 < dRun.lines.length &&
        ae + 1 < aRun.lines.length &&
        !dRun.claimed[de + 1] &&
        !aRun.claimed[ae + 1] &&
        dRun.lines[de + 1]?.text === aRun.lines[ae + 1]?.text
      ) {
        de++;
        ae++;
      }
    }
  }

  // Forward: check 1-line deletion in target: d[de + 2] === a[ae + 1]
  if (
    de + 2 < dRun.lines.length &&
    ae + 1 < aRun.lines.length &&
    !dRun.claimed[de + 2] &&
    !aRun.claimed[ae + 1]
  ) {
    if (dRun.lines[de + 2]?.text === aRun.lines[ae + 1]?.text) {
      de += 2;
      ae++;
      hasGap = true;
      while (
        de + 1 < dRun.lines.length &&
        ae + 1 < aRun.lines.length &&
        !dRun.claimed[de + 1] &&
        !aRun.claimed[ae + 1] &&
        dRun.lines[de + 1]?.text === aRun.lines[ae + 1]?.text
      ) {
        de++;
        ae++;
      }
    }
  }

  return { dStart: ds, dEnd: de, aStart: as, aEnd: ae, hasInternalGap: hasGap };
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
  const contextRuns: string[][] = [];
  const fileChanges: FileChangedLines[] = [];

  let fileCounter = 0;
  let hunkCounter = 0;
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
      let currentDel: IndexedLine[] = [];
      let currentAdd: IndexedLine[] = [];
      let currentContext: string[] = [];

      const flushContext = () => {
        if (currentContext.length > 0) {
          contextRuns.push(currentContext);
          currentContext = [];
        }
      };

      const flushDel = () => {
        if (currentDel.length >= minLines) {
          delRuns.push({
            runId: ++runCounter,
            fileId,
            path: sourcePath,
            hunkId,
            hunkOldStart: hunk.oldStart,
            hunkNewStart: hunk.newStart,
            lines: currentDel,
            claimed: Array.from({ length: currentDel.length }, () => false),
          });
        }
        currentDel = [];
      };

      const flushAdd = () => {
        if (currentAdd.length >= minLines) {
          addRuns.push({
            runId: ++runCounter,
            fileId,
            path: targetPath,
            hunkId,
            hunkOldStart: hunk.oldStart,
            hunkNewStart: hunk.newStart,
            lines: currentAdd,
            claimed: Array.from({ length: currentAdd.length }, () => false),
          });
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
          if (line.type === "context") {
            currentContext.push(line.text.trim());
            const bothNull = line.oldNumber == null && line.newNumber == null;
            if (line.oldNumber != null || bothNull) {
              const oldNum = line.oldNumber ?? oldLine;
              oldDiffLines?.set(oldNum, line.text);
              oldLine = oldNum + 1;
            }
            if (line.newNumber != null || bothNull) {
              const newNum = line.newNumber ?? newLine;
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

  const substantiveLineIndex = new Map<string, Array<{ runIdx: number; lineIdx: number }>>();
  for (let r = 0; r < delRuns.length; r++) {
    const run = delRuns[r]!;
    for (let i = 0; i < run.lines.length; i++) {
      if (run.claimed[i]) continue;
      const trimmed = run.lines[i]!.trimmed;
      if (isSubstantive(trimmed)) {
        let list = substantiveLineIndex.get(trimmed);
        if (!list) {
          list = [];
          substantiveLineIndex.set(trimmed, list);
        }
        list.push({ runIdx: r, lineIdx: i });
      }
    }
  }

  // -------------------------------------------------------------
  // Pass 1: Strict exact byte-equivalent line matches
  // -------------------------------------------------------------
  const exactIndex = new Map<string, Array<{ runIdx: number; lineIdx: number }>>();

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
        .map((l) => l.text)
        .join("\n");
      let entries = exactIndex.get(kgram);
      if (!entries) {
        entries = [];
        exactIndex.set(kgram, entries);
      }
      entries.push({ runIdx: r, lineIdx: i });
    }
  }

  const exactCandidates: MatchCandidate[] = [];
  const seenExact = new Set<string>();

  pass1: for (let ar = 0; ar < addRuns.length; ar++) {
    if (!checkBudget()) break pass1;
    const aRun = addRuns[ar]!;

    for (let j = 0; j <= aRun.lines.length - minLines; j++) {
      if ((j & 127) === 0 && !checkBudget()) break pass1;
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
        .map((l) => l.text)
        .join("\n");
      const matches = exactIndex.get(kgram);
      if (!matches) continue;

      for (const match of matches) {
        candidateEvaluations++;
        if (!checkBudget()) break pass1;

        const dRun = delRuns[match.runIdx]!;
        let dStart = match.lineIdx;
        let aStart = j;

        while (
          dStart > 0 &&
          aStart > 0 &&
          !dRun.claimed[dStart - 1] &&
          !aRun.claimed[aStart - 1] &&
          dRun.lines[dStart - 1]?.text === aRun.lines[aStart - 1]?.text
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
          dRun.lines[dEnd + 1]?.text === aRun.lines[aEnd + 1]?.text
        ) {
          dEnd++;
          aEnd++;
        }

        const matchLen = dEnd - dStart + 1;
        if (matchLen < minLines) continue;

        const key = `${match.runIdx}:${dStart}-${dEnd}->${ar}:${aStart}-${aEnd}`;
        if (seenExact.has(key)) continue;
        seenExact.add(key);

        const subLines = dRun.lines.slice(dStart, dEnd + 1);
        if (!hasMeaningfulContent(subLines)) continue;

        if (isSameHunkReplacement(dRun, dStart, dEnd, aRun, aStart, aEnd, "exact", minLines)) {
          continue;
        }

        exactCandidates.push({
          delRunIdx: match.runIdx,
          delStart: dStart,
          delEnd: dEnd,
          addRunIdx: ar,
          addStart: aStart,
          addEnd: aEnd,
          length: matchLen,
          kind: "exact",
          text: subLines.map((l) => l.text).join("\n"),
          score: matchLen * 10,
        });

        // If internal 1-line insertions/deletions connect this to adjacent matching lines in the same block,
        // add a candidate covering the combined edited range
        const withGaps = extendInternalGaps(dRun, dStart, dEnd, aRun, aStart, aEnd);
        if (withGaps.hasInternalGap) {
          const gLen = Math.max(
            withGaps.dEnd - withGaps.dStart + 1,
            withGaps.aEnd - withGaps.aStart + 1,
          );
          const subD = dRun.lines.slice(withGaps.dStart, withGaps.dEnd + 1);
          const subA = aRun.lines.slice(withGaps.aStart, withGaps.aEnd + 1);
          if (hasMeaningfulContent(subD) && hasMeaningfulContent(subA)) {
            if (
              !isSameHunkReplacement(
                dRun,
                withGaps.dStart,
                withGaps.dEnd,
                aRun,
                withGaps.aStart,
                withGaps.aEnd,
                "edited",
                minLines,
              )
            ) {
              const gapKey = `${match.runIdx}:${withGaps.dStart}-${withGaps.dEnd}->${ar}:${withGaps.aStart}-${withGaps.aEnd}`;
              if (!seenExact.has(gapKey)) {
                seenExact.add(gapKey);
                exactCandidates.push({
                  delRunIdx: match.runIdx,
                  delStart: withGaps.dStart,
                  delEnd: withGaps.dEnd,
                  addRunIdx: ar,
                  addStart: withGaps.aStart,
                  addEnd: withGaps.aEnd,
                  length: gLen,
                  kind: "edited",
                  text: subD.map((l) => l.text).join("\n"),
                  score: gLen * 9,
                });
              }
            }
          }
        }
      }
    }
  }

  // Bridge adjacent matching fragments in the same run separated by small internal edits/inserts/deletes
  const bridgedCandidates: MatchCandidate[] = [];
  for (let i = 0; i < exactCandidates.length; i++) {
    const c1 = exactCandidates[i]!;
    for (let k = i + 1; k < exactCandidates.length; k++) {
      const c2 = exactCandidates[k]!;
      if (c1.delRunIdx !== c2.delRunIdx || c1.addRunIdx !== c2.addRunIdx) continue;

      let first = c1;
      let second = c2;
      if (first.delStart > second.delStart) {
        first = c2;
        second = c1;
      }

      if (first.delEnd >= second.delStart || first.addEnd >= second.addStart) continue;

      const delGap = second.delStart - first.delEnd - 1;
      const addGap = second.addStart - first.addEnd - 1;

      if (delGap <= 2 && addGap <= 2) {
        const dRun = delRuns[first.delRunIdx]!;
        const aRun = addRuns[first.addRunIdx]!;
        const dStart = first.delStart;
        const dEnd = second.delEnd;
        const aStart = first.addStart;
        const aEnd = second.addEnd;

        const dSlice = dRun.lines.slice(dStart, dEnd + 1);
        const aSlice = aRun.lines.slice(aStart, aEnd + 1);
        const dLen = dSlice.length;
        const aLen = aSlice.length;

        if (isSameHunkReplacement(dRun, dStart, dEnd, aRun, aStart, aEnd, "edited", minLines)) {
          continue;
        }

        const lcs = computeLcs(dSlice, aSlice);
        const sim = (2 * lcs) / (dLen + aLen);

        if (sim >= minSimilarity) {
          bridgedCandidates.push({
            delRunIdx: first.delRunIdx,
            delStart: dStart,
            delEnd: dEnd,
            addRunIdx: first.addRunIdx,
            addStart: aStart,
            addEnd: aEnd,
            length: Math.max(dLen, aLen),
            kind: "edited",
            text: dSlice.map((l) => l.text).join("\n"),
            score: Math.round(sim * Math.max(dLen, aLen) * 9),
          });
        }
      }
    }
  }
  exactCandidates.push(...bridgedCandidates);

  const exactGroups = filterCandidatesWithFanOut(
    exactCandidates,
    delRuns,
    addRuns,
    contextHaystack,
  );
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
    const indentIndex = new Map<string, Array<{ runIdx: number; lineIdx: number }>>();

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
          .map((l) => l.trimStarted)
          .join("\n");
        let entries = indentIndex.get(kgram);
        if (!entries) {
          entries = [];
          indentIndex.set(kgram, entries);
        }
        entries.push({ runIdx: r, lineIdx: i });
      }
    }

    const indentCandidates: MatchCandidate[] = [];
    const seenIndent = new Set<string>();

    pass2: for (let ar = 0; ar < addRuns.length; ar++) {
      if (!checkBudget()) break pass2;
      const aRun = addRuns[ar]!;

      for (let j = 0; j <= aRun.lines.length - minLines; j++) {
        if ((j & 127) === 0 && !checkBudget()) break pass2;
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
          .map((l) => l.trimStarted)
          .join("\n");
        const matches = indentIndex.get(kgram);
        if (!matches) continue;

        for (const match of matches) {
          candidateEvaluations++;
          if (!checkBudget()) break pass2;

          const dRun = delRuns[match.runIdx]!;
          let dStart = match.lineIdx;
          let aStart = j;

          while (
            dStart > 0 &&
            aStart > 0 &&
            !dRun.claimed[dStart - 1] &&
            !aRun.claimed[aStart - 1] &&
            dRun.lines[dStart - 1]?.trimStarted === aRun.lines[aStart - 1]?.trimStarted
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
            dRun.lines[dEnd + 1]?.trimStarted === aRun.lines[aEnd + 1]?.trimStarted
          ) {
            dEnd++;
            aEnd++;
          }

          const matchLen = dEnd - dStart + 1;
          if (matchLen < minLines) continue;

          const key = `${match.runIdx}:${dStart}-${dEnd}->${ar}:${aStart}-${aEnd}`;
          if (seenIndent.has(key)) continue;
          seenIndent.add(key);

          const subLines = dRun.lines.slice(dStart, dEnd + 1);
          if (!hasMeaningfulContent(subLines)) continue;

          if (isSameHunkReplacement(dRun, dStart, dEnd, aRun, aStart, aEnd, "edited", minLines)) {
            continue;
          }

          indentCandidates.push({
            delRunIdx: match.runIdx,
            delStart: dStart,
            delEnd: dEnd,
            addRunIdx: ar,
            addStart: aStart,
            addEnd: aEnd,
            length: matchLen,
            kind: "edited",
            text: subLines.map((l) => l.trimStarted).join("\n"),
            score: matchLen * 8,
          });
        }
      }
    }

    const indentGroups = filterCandidatesWithFanOut(
      indentCandidates,
      delRuns,
      addRuns,
      contextHaystack,
    );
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

        // Fast rejection for same hunk if both runs are in the exact same hunk
        if (dRun.fileId === aRun.fileId && dRun.hunkId === aRun.hunkId) {
          const hunkDisp = Math.abs(dRun.hunkOldStart - aRun.hunkNewStart);
          if (hunkDisp <= 1) continue;
        }

        // Anchor lines to seed lightly edited regions
        for (let di = 0; di < dRun.lines.length; di++) {
          if ((di & 127) === 0 && !checkBudget()) break pass3;
          if (dRun.claimed[di]) continue;
          const dLine = dRun.lines[di]!;
          if (!isSubstantive(dLine.trimmed)) continue;

          for (let ai = 0; ai < aRun.lines.length; ai++) {
            if (aRun.claimed[ai]) continue;
            const aLine = aRun.lines[ai]!;
            if (dLine.trimmed !== aLine.trimmed) continue;

            candidateEvaluations++;
            if (!checkBudget()) break pass3;

            // Expand outward with lookahead to handle internal insertions/deletions
            let dStart = di;
            let aStart = ai;

            while (dStart > 0 && aStart > 0) {
              if (dRun.claimed[dStart - 1] || aRun.claimed[aStart - 1]) break;
              const prevD1 = dRun.lines[dStart - 1]?.trimmed ?? "";
              const prevA1 = aRun.lines[aStart - 1]?.trimmed ?? "";

              if (prevD1 === prevA1 || isLineSimilar(prevD1, prevA1)) {
                dStart--;
                aStart--;
              } else if (
                dStart > 1 &&
                !dRun.claimed[dStart - 2] &&
                (dRun.lines[dStart - 2]?.trimmed === prevA1 ||
                  isLineSimilar(dRun.lines[dStart - 2]?.trimmed ?? "", prevA1))
              ) {
                // Deletion in target
                dStart -= 2;
                aStart--;
              } else if (
                aStart > 1 &&
                !aRun.claimed[aStart - 2] &&
                (prevD1 === aRun.lines[aStart - 2]?.trimmed ||
                  isLineSimilar(prevD1, aRun.lines[aStart - 2]?.trimmed ?? ""))
              ) {
                // Insertion in target
                dStart--;
                aStart -= 2;
              } else {
                break;
              }
            }

            let dEnd = di;
            let aEnd = ai;

            while (dEnd + 1 < dRun.lines.length && aEnd + 1 < aRun.lines.length) {
              if (dRun.claimed[dEnd + 1] || aRun.claimed[aEnd + 1]) break;
              const nextD1 = dRun.lines[dEnd + 1]?.trimmed ?? "";
              const nextA1 = aRun.lines[aEnd + 1]?.trimmed ?? "";

              if (nextD1 === nextA1 || isLineSimilar(nextD1, nextA1)) {
                dEnd++;
                aEnd++;
              } else if (
                dEnd + 2 < dRun.lines.length &&
                !dRun.claimed[dEnd + 2] &&
                (dRun.lines[dEnd + 2]?.trimmed === nextA1 ||
                  isLineSimilar(dRun.lines[dEnd + 2]?.trimmed ?? "", nextA1))
              ) {
                // Deletion in target
                dEnd += 2;
                aEnd++;
              } else if (
                aEnd + 2 < aRun.lines.length &&
                !aRun.claimed[aEnd + 2] &&
                (nextD1 === aRun.lines[aEnd + 2]?.trimmed ||
                  isLineSimilar(nextD1, aRun.lines[aEnd + 2]?.trimmed ?? ""))
              ) {
                // Insertion in target
                dEnd++;
                aEnd += 2;
              } else {
                break;
              }
            }

            const dLen = dEnd - dStart + 1;
            const aLen = aEnd - aStart + 1;
            if (dLen < minLines || aLen < minLines) continue;

            const key = `${dr}:${dStart}-${dEnd}->${ar}:${aStart}-${aEnd}`;
            if (seenEdited.has(key)) continue;
            seenEdited.add(key);

            const dSlice = dRun.lines.slice(dStart, dEnd + 1);
            const aSlice = aRun.lines.slice(aStart, aEnd + 1);

            if (!hasMeaningfulContent(dSlice) || !hasMeaningfulContent(aSlice)) continue;

            if (isSameHunkReplacement(dRun, dStart, dEnd, aRun, aStart, aEnd, "edited", minLines)) {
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
                text: dSlice.map((l) => l.trimmed).join("\n"),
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
