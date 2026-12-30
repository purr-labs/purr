// What is still open since the last review, and which of it can be marked as seen from here.
import type { ChangedSinceReviewEntry, DiffFile, DiffHunk, DiffLine } from "@purr/api-types";

import { filesInScope } from "./files.ts";
import { HEAD_SCOPE, type SessionWithRanges } from "./scope.ts";

type SinceGroup = ChangedSinceReviewEntry["groups"][number];

/** One thing to mark: a new name, or what a push did to lines reviewed at one version. */
export type OpenItem =
  | { kind: "name"; headPath: string }
  | { kind: "lines"; group: SinceGroup; viewPath: string };

/** What is open now in the file a walkthrough calls `path`, as the server lists it. */
export const openEntries = (
  session: SessionWithRanges | undefined,
  path: string,
): ChangedSinceReviewEntry[] =>
  (session?.summary.changedSinceReview ?? []).filter(
    (entry) => (entry.headPath ?? entry.path) === path,
  );

/** What of `entries` can be marked. Lines that no view of today lists can only be opened. */
export const openItems = (entries: readonly ChangedSinceReviewEntry[]): OpenItem[] =>
  entries.flatMap(({ headPath, renamedFrom, modeFrom, groups }) => [
    ...(headPath !== null && (Boolean(renamedFrom) || Boolean(modeFrom))
      ? [{ kind: "name" as const, headPath }]
      : []),
    ...groups.flatMap((group) =>
      group.viewPath === null ? [] : [{ kind: "lines" as const, group, viewPath: group.viewPath }],
    ),
  ]);

/**
 * Whether something in the file at `path` is left to mark. A check of the file closes all of it at
 * once, which its row says before the server's list does.
 */
export const isStillOpenIn = (session: SessionWithRanges | undefined, path: string): boolean => {
  if (session === undefined) return true;
  const file = filesInScope(session, HEAD_SCOPE).find((one) => one.path === path);
  if (file !== undefined && (file.coverage?.outstanding ?? 0) === 0) return false;
  return openItems(openEntries(session, path)).length > 0;
};

/** Whether `line` is one of `rows`, by the number it has on their side. */
export const lineInRows = (line: DiffLine, rows: SinceGroup["viewRows"]): boolean => {
  const old = line.type === "del" ? line.oldNumber : null;
  const added = line.type === "add" ? line.newNumber : null;
  return rows.some(({ side, start, end }) => {
    const number = side === "LEFT" ? old : added;
    return number !== null && number >= start && number <= end;
  });
};

/** The hunks of `file` that a group's lines are in. */
export const hunksOfGroup = (
  file: Pick<DiffFile, "hunks"> | undefined,
  { viewRows }: SinceGroup,
): DiffHunk[] =>
  (file?.hunks ?? []).filter(({ lines }) => lines.some((line) => lineInRows(line, viewRows)));

/**
 * Whether checking the file at `path` marks only what is open in it: all of its lines are reviewed.
 */
export const isCheckOfOpen = (session: SessionWithRanges, path: string): boolean => {
  const file = filesInScope(session, HEAD_SCOPE).find((one) => one.path === path);
  return file?.coverage !== undefined && file.coverage.covered >= file.coverage.total;
};
