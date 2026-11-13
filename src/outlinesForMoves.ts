import type { FileStatus } from "@purr/api-types";
import { languageFor } from "@purr/highlight";
import { matchesBuiltinPattern } from "./generated.ts";
import * as git from "./git.ts";
import { GRAMMAR_IDS, grammarForLanguage, type GrammarId } from "./highlight/policy.ts";
import type { HighlightPriority } from "./highlightService.ts";
import type { HighlightKnownRevs, HighlightSide } from "./highlightSides.ts";
import { mapBounded } from "./mapBounded.ts";
import { PHASE_B_OPTIONS } from "./movedCode.ts";
import { SYMBOL_MOVE_CANDIDATE_KINDS, type FileOutlinePair } from "./symbolMoves.ts";
import type { ServerBlobOutline } from "./symbols/extract.ts";
import { OUTLINE_QUERIES } from "./symbols/queries.ts";

export const DEFAULT_OUTLINES_FOR_MOVES_CONCURRENCY = 8;

const MOVE_CANDIDATE_CAPTURE_RE = new RegExp(
  `@definition\\.(?:${SYMBOL_MOVE_CANDIDATE_KINDS.join("|")})\\b`,
);

/**
 * Grammars whose outline `.scm` query captures at least one symbol kind in
 * `SYMBOL_MOVE_CANDIDATE_KINDS`. Data and markup grammars (`css`, `html`,
 * `ini`, `json`, `markdown`, `toml`, `xml`, `yaml`) hold only keys, sections,
 * selectors, headings, and elements, so fetching their outlines for move
 * detection would be wasted work.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: move-candidate grammars derived from OUTLINE_QUERIES + SYMBOL_MOVE_CANDIDATE_KINDS
export const MOVE_CANDIDATE_GRAMMARS: ReadonlySet<GrammarId> = new Set<GrammarId>(
  GRAMMAR_IDS.filter((grammar) => MOVE_CANDIDATE_CAPTURE_RE.test(OUTLINE_QUERIES[grammar])),
);

const outlineMayHoldMoveCandidates = (path: string): boolean => {
  const language = languageFor(path);
  const grammar = grammarForLanguage(language);
  return grammar !== null && MOVE_CANDIDATE_GRAMMARS.has(grammar);
};

export interface NameStatusChange {
  status: FileStatus;
  oldPath: string;
  path: string;
}

export interface OutlinesForMovesDeps {
  nameStatus?: (base: string, head: string, dir?: string) => Promise<NameStatusChange[] | null>;
  outline: (
    dir: string,
    sides: HighlightSide[],
    priority?: HighlightPriority,
    knownRevs?: HighlightKnownRevs,
  ) => Promise<(ServerBlobOutline | null)[]>;
  maxFiles?: number;
  concurrency?: number;
}

/**
 * Builds the `outlinesFor(repoDir, baseRev, headRev)` dependency for `MoveService`.
 *
 * - Skips files beyond `maxFiles`, generated files (`matchesBuiltinPattern`), and
 *   sides whose language has no symbol outline query BEFORE making any git or
 *   worker call.
 * - Processes eligible files with bounded concurrency (`mapBounded`) so a large
 *   PR cannot flood the host with thousands of concurrent git subprocesses.
 * - Deterministic `null` outlines (unsupported language, binary, oversized, or a
 *   parse failure) stay `null` for that side. A transient `OutlineUnavailableError`
 *   or any other unexpected failure rejects the whole map: a move result computed
 *   while an outline was unavailable must never be cached as complete.
 */
export const createOutlinesForMoves = (
  deps: OutlinesForMovesDeps,
): ((
  repoDir: string,
  baseRev: string,
  headRev: string,
  onProgress?: () => void,
) => Promise<Map<string, FileOutlinePair>>) => {
  const nameStatusFn = deps.nameStatus ?? git.nameStatus;
  const maxFiles = deps.maxFiles ?? PHASE_B_OPTIONS.maxFiles;
  const concurrency = Math.max(1, deps.concurrency ?? DEFAULT_OUTLINES_FOR_MOVES_CONCURRENCY);

  return async (
    repoDir: string,
    baseRev: string,
    headRev: string,
    onProgress?: () => void,
  ): Promise<Map<string, FileOutlinePair>> => {
    const rawChanges = await nameStatusFn(baseRev, headRev, repoDir);
    if (rawChanges === null) {
      throw new Error(`Failed to read git name-status between ${baseRev} and ${headRev}`);
    }
    onProgress?.();
    const boundedChanges =
      rawChanges.length > maxFiles ? rawChanges.slice(0, maxFiles) : rawChanges;

    const eligible: Array<{
      change: NameStatusChange;
      oldEligible: boolean;
      newEligible: boolean;
    }> = [];

    for (const change of boundedChanges) {
      const primaryPath = change.path || change.oldPath;
      if (!primaryPath || matchesBuiltinPattern(primaryPath)) {
        continue;
      }

      const oldPath = change.status === "added" ? "" : change.oldPath || change.path;
      const newPath = change.status === "removed" ? "" : change.path || change.oldPath;

      const oldEligible =
        Boolean(oldPath) &&
        !matchesBuiltinPattern(oldPath) &&
        outlineMayHoldMoveCandidates(oldPath);
      const newEligible =
        Boolean(newPath) &&
        !matchesBuiltinPattern(newPath) &&
        outlineMayHoldMoveCandidates(newPath);

      if (!oldEligible && !newEligible) {
        continue;
      }

      eligible.push({ change, oldEligible, newEligible });
    }

    const pairs = new Map<string, FileOutlinePair>();
    if (eligible.length === 0) {
      return pairs;
    }

    await mapBounded(eligible, concurrency, async ({ change, oldEligible, newEligible }) => {
      const sides: HighlightSide[] = [];
      if (oldEligible) {
        sides.push({ rev: baseRev, path: change.oldPath || change.path });
      }
      if (newEligible) {
        sides.push({ rev: headRev, path: change.path || change.oldPath });
      }

      const results = await deps.outline(repoDir, sides, "background");
      let idx = 0;
      const oldOutline = oldEligible ? (results[idx++] ?? null) : null;
      const newOutline = newEligible ? (results[idx] ?? null) : null;
      pairs.set(change.path, { oldOutline, newOutline });
      onProgress?.();
    });

    return pairs;
  };
};
