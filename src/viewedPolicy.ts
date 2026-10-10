import type { FileCoverage } from "./coverage.ts";
import { countsForReview } from "./coverage.ts";
import type { ViewedChange } from "./viewedSync.ts";

export type Verdict = { reviewed: boolean; nothingToReview?: true };
export type Verdicts = ReadonlyMap<string, Verdict>;
export type RemoteViewed = Readonly<Record<string, string | undefined>>;

const NO_VERDICT: Verdict = { reviewed: false };
const verdictOf = (map: Verdicts, path: string): Verdict => map.get(path) ?? NO_VERDICT;

/** Saves, Undo, carry-over: every path whose verdict changed, either way. The caller chooses the key set. */
export const verdictChanges = (before: Verdicts, after: Verdicts): ViewedChange[] => {
  const changes: ViewedChange[] = [];
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const was = verdictOf(before, path).reviewed;
    const now = verdictOf(after, path).reviewed;
    if (was !== now) changes.push({ path, reviewed: now });
  }
  return changes;
};

/** A whitespace toggle: Viewed true for files the flip completes; never false; nothing for a file with nothing to review on either side. */
export const modeFlipChanges = (before: Verdicts, after: Verdicts): ViewedChange[] =>
  verdictChanges(before, after).filter(
    (change) =>
      change.reviewed &&
      verdictOf(before, change.path).nothingToReview !== true &&
      verdictOf(after, change.path).nothingToReview !== true,
  );

/** "Sync Viewed": for each counted head file, in order, the change that makes GitHub match purr. */
export const syncChanges = (
  paths: readonly string[],
  coverage: ReadonlyMap<string, FileCoverage>,
  remote: RemoteViewed,
): { changes: ViewedChange[]; counted: number } => {
  const changes: ViewedChange[] = [];
  let counted = 0;
  for (const path of paths) {
    const cov = coverage.get(path);
    if (!countsForReview(cov)) continue;
    counted += 1;
    const reviewed = cov?.reviewed ?? false;
    if ((remote[path] === "VIEWED") !== reviewed) changes.push({ path, reviewed });
  }
  return { changes, counted };
};

/** The import: VIEWED (after pending local unmarks) and reviewed in neither mode. Reads `reviewed` only. */
export const viewedImports = (
  effectiveRemote: RemoteViewed,
  shown: Verdicts,
  hidden: Verdicts,
  paths: readonly string[],
): string[] =>
  paths.filter(
    (path) =>
      effectiveRemote[path] === "VIEWED" &&
      !verdictOf(shown, path).reviewed &&
      !verdictOf(hidden, path).reviewed,
  );
