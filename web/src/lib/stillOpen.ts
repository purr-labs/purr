// What is still open since the last review, and which of it can be marked as seen from here. The
// server says it of all changes only, and only a check there closes it: in a commit or a range
// nothing of it is open.
import type {
  ChangedSinceReviewEntry,
  DiffFile,
  DiffHunk,
  DiffLine,
  FileView,
  MarkChange,
  Side,
} from "@purr/api-types";

import { filesInScope } from "./files.ts";
import { HEAD_SCOPE, type SessionWithRanges } from "./scope.ts";

export type SinceGroup = ChangedSinceReviewEntry["groups"][number];

/** One thing to mark: a new name, or what a push did to lines reviewed at one version. */
export type OpenItem =
  | { kind: "name"; headPath: string }
  | { kind: "lines"; group: SinceGroup; viewPath: string };

/** What is open now in the file a walkthrough of `scope` calls `path`, as the server lists it. */
export const openEntries = (
  session: SessionWithRanges | undefined,
  path: string,
  scope: string,
): ChangedSinceReviewEntry[] =>
  scope === HEAD_SCOPE
    ? (session?.summary.changedSinceReview ?? []).filter(
        (entry) => (entry.headPath ?? entry.path) === path,
      )
    : [];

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

const headFile = (session: SessionWithRanges, path: string): FileView | undefined =>
  filesInScope(session, HEAD_SCOPE).find((one) => one.path === path);

/**
 * Whether something in the file at `path` is still open, as the server has it in the file's row:
 * also what no view of today can show. One without a row is open while it is listed.
 */
export const isStillOpenIn = (
  session: SessionWithRanges | undefined,
  path: string,
  scope: string,
): boolean => {
  if (scope !== HEAD_SCOPE) return false;
  if (session === undefined) return true;
  const file = headFile(session, path);
  return file === undefined
    ? openEntries(session, path, scope).length > 0
    : (file.coverage?.outstanding ?? 0) > 0;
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
 * The marks of what is open in `hunks`, of the file its view lists at `path`: the changed lines
 * among `rows`, which the server named, and none of those beside them.
 */
export const openChanges = (
  path: string,
  hunks: readonly DiffHunk[],
  rows: SinceGroup["viewRows"],
): MarkChange[] => {
  const changes: MarkChange[] = [];
  const add = (side: Side, line: number): void => {
    const last = changes.findLast((change) => change.side === side);
    if (last !== undefined && last.end === line - 1) last.end = line;
    else changes.push({ path, side, start: line, end: line, on: true });
  };
  for (const line of hunks.flatMap(({ lines }) => lines)) {
    if (!lineInRows(line, rows)) continue;
    if (line.type === "del") add("LEFT", line.oldNumber!);
    else add("RIGHT", line.newNumber!);
  }
  return changes;
};

/** What the next mark in a file with something open covers, and nothing beyond it. */
export type OpenNext =
  /** All of it, by a check of the file. `withFile`: also what another stop has of the file. */
  | { kind: "check"; withFile: boolean }
  /** The first thing of `count`. */
  | { kind: "one"; item: OpenItem; count: number }
  /** Nothing yet: the lines are not on the page. */
  | { kind: "unread" }
  /** Nothing here: only a check of the file closes it, and `why` there is none to make. */
  | { kind: "none"; why: "lines-left" | "no-file" };

/**
 * `OpenNext` for the file a walkthrough calls `path`. `isRead`: whether the lines of a group are on
 * the page. `isLineless`: whether another stop has a change of the file that is no line, which a
 * check marks too. Then it is the last thing to do, for what cannot be marked by itself.
 */
export const openNextIn = (
  session: SessionWithRanges | undefined,
  path: string,
  {
    isRead,
    isLineless,
  }: { isRead: (item: Extract<OpenItem, { kind: "lines" }>) => boolean; isLineless: boolean },
): OpenNext => {
  const entries = openEntries(session, path, HEAD_SCOPE);
  if (session === undefined || entries.length === 0) return { kind: "unread" };
  const items = openItems(entries);
  const file = headFile(session, path);
  const canCheck = file?.coverage !== undefined && file.coverage.covered >= file.coverage.total;
  const isUnread = (item: OpenItem): boolean => item.kind === "lines" && !isRead(item);
  const [first] = items;
  if (first !== undefined && !(canCheck && !isLineless)) {
    // What can only be opened is left after all of these: it counts, for none to be the last.
    const isMore = entries.some(({ groups }) => groups.some(({ viewPath }) => viewPath === null));
    return isUnread(first)
      ? { kind: "unread" }
      : { kind: "one", item: first, count: items.length + (isMore ? 1 : 0) };
  }
  if (canCheck) {
    return items.some(isUnread) ? { kind: "unread" } : { kind: "check", withFile: isLineless };
  }
  return { kind: "none", why: file === undefined ? "no-file" : "lines-left" };
};
