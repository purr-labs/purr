// What is still open since the last review, and which of it can be marked as seen from here. The
// server says it of all changes only, and only a check there closes it: in a commit or a range
// nothing of it is open.
import type {
  ChangedSinceReviewEntry,
  DiffFile,
  DiffHunk,
  DiffLine,
  DiffResponse,
  FileView,
  MarkChange,
  Side,
} from "@purr/api-types";

import { filesInScope } from "./files.ts";
import { HEAD_SCOPE, type SessionWithRanges } from "./scope.ts";

export type SinceGroup = ChangedSinceReviewEntry["groups"][number];

/** What a push did to lines reviewed at one version. */
export interface OpenLines {
  kind: "lines";
  group: SinceGroup;
  viewPath: string;
}

/** One thing to mark: a new name, or lines. */
export type OpenItem = { kind: "name"; headPath: string } | OpenLines;

type Entries = readonly ChangedSinceReviewEntry[];

const byPathOf = new WeakMap<Entries, ReadonlyMap<string, ChangedSinceReviewEntry[]>>();

const entriesByPath = (entries: Entries): ReadonlyMap<string, ChangedSinceReviewEntry[]> => {
  const known = byPathOf.get(entries);
  if (known !== undefined) return known;
  const byPath = Map.groupBy(entries, (entry) => entry.headPath ?? entry.path);
  byPathOf.set(entries, byPath);
  return byPath;
};

/** What is open now in the file a walkthrough of `scope` calls `path`, as the server lists it. */
export const openEntries = (
  session: SessionWithRanges | undefined,
  path: string,
  scope: string,
): ChangedSinceReviewEntry[] =>
  scope === HEAD_SCOPE && session !== undefined
    ? (entriesByPath(session.summary.changedSinceReview).get(path) ?? [])
    : [];

/** What a check of one file closes of what is open since the last review, as the server names it. */
export interface Closing {
  readonly path: string;
  readonly name: string | null;
  readonly mode: string | null;
  readonly groups: readonly Pick<SinceGroup, "since" | "path" | "viewPath" | "rows" | "viewRows">[];
}

/** All that a check of the files at `paths` closes, seen by its reader or not. */
export const closingOf = (
  session: SessionWithRanges | undefined,
  scope: string,
  paths: readonly string[],
): Closing[] =>
  paths.flatMap((path) =>
    openEntries(session, path, scope).map(({ renamedFrom, modeFrom, headMode, groups }) => ({
      path,
      name: renamedFrom || null,
      mode: modeFrom ? `${modeFrom} ${headMode ?? ""}` : null,
      groups: groups.map(({ since, path: at, viewPath, rows, viewRows }) => ({
        since,
        path: at,
        viewPath,
        rows,
        viewRows,
      })),
    })),
  );

type Rows = SinceGroup["rows"];

const hasRows = (rows: Rows, its: Rows): boolean =>
  its.every(({ side, start, end }) => {
    let line = start;
    while (line <= end) {
      const at = line;
      const over = rows.find((one) => one.side === side && one.start <= at && at <= one.end);
      if (over === undefined) return false;
      line = over.end + 1;
    }
    return true;
  });

/** Whether all of `now` is among `seen`: less can be open than there was, but nothing else. */
export const isAmong = (now: readonly Closing[], seen: readonly Closing[]): boolean =>
  now.every(({ path, name, mode, groups }) =>
    seen.some(
      (one) =>
        one.path === path &&
        (name === null || name === one.name) &&
        (mode === null || mode === one.mode) &&
        groups.every((group) =>
          one.groups.some(
            (its) =>
              its.since === group.since &&
              its.path === group.path &&
              its.viewPath === group.viewPath &&
              hasRows(its.rows, group.rows) &&
              hasRows(its.viewRows, group.viewRows),
          ),
        ),
    ),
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

/**
 * The change a group is about, as the page draws it and a mark covers it: both go by this. Undefined
 * while it is not there, or is of other versions than `session`. One that could not be read again
 * is still there.
 */
export const readyDiff = (
  diff: DiffResponse | undefined,
  session: Pick<SessionWithRanges, "head"> | undefined,
): DiffResponse | undefined =>
  diff !== undefined && diff.revs.right === session?.head ? diff : undefined;

/** The file of `diff` that `group` is about. */
export const fileOfGroup = (
  diff: DiffResponse | undefined,
  { viewPath }: Pick<SinceGroup, "viewPath">,
): DiffFile | undefined =>
  diff?.files.find((file) => file.path === viewPath || file.oldPath === viewPath);

/** The hunks of `file` that a group's lines are in. */
export const hunksOfGroup = (
  file: Pick<DiffFile, "hunks"> | undefined,
  { viewRows }: SinceGroup,
): DiffHunk[] =>
  (file?.hunks ?? []).filter(({ lines }) => lines.some((line) => lineInRows(line, viewRows)));

/** The lines of context around the lines of a group. */
const EXCERPT_CONTEXT = 3;
/** The most lines a page begins one excerpt with; the reader opens the others in it. */
const EXCERPT_LINES = 800;

/** What the page of a walkthrough has of one hunk that a group's lines are in. */
export interface Excerpt {
  /** Names it for the reader's wish to see all of it: other versions have other lines. */
  readonly key: string;
  readonly hunk: DiffHunk;
  /** From the first line of the group to the last, as far as the page has them. */
  readonly lines: DiffLine[];
  /** How many more there are. */
  readonly hidden: number;
  /** Whether a line that a mark covers is among those: context alone marks nothing. */
  readonly isCut: boolean;
}

/** The excerpts of `group` as its page has them: whole for the keys in `whole`. */
export const excerptsOf = (
  diff: DiffResponse | undefined,
  group: SinceGroup,
  whole: readonly string[],
): Excerpt[] =>
  hunksOfGroup(fileOfGroup(diff, group), group).map((hunk) => {
    const isOfGroup = (line: DiffLine): boolean => lineInRows(line, group.viewRows);
    const from = Math.max(0, hunk.lines.findIndex(isOfGroup) - EXCERPT_CONTEXT);
    const all = hunk.lines.slice(from, hunk.lines.findLastIndex(isOfGroup) + 1 + EXCERPT_CONTEXT);
    const key = [
      group.since,
      group.viewPath,
      diff?.revs.right,
      `${String(hunk.oldStart)}:${String(hunk.newStart)}`,
    ].join("\0");
    const lines = whole.includes(key) ? all : all.slice(0, EXCERPT_LINES);
    return {
      key,
      hunk,
      lines,
      hidden: all.length - lines.length,
      isCut: all.slice(lines.length).some(isOfGroup),
    };
  });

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

/** The lines of `rows` on the old side, each by its number. */
const removedLines = (rows: Rows): number[] =>
  rows.flatMap(({ side, start, end }) =>
    side === "LEFT" ? Array.from({ length: end - start + 1 }, (_, i) => start + i) : [],
  );

/**
 * The lines of `group` that were removed from `startLine` to `endLine` of the reviewed file, as its
 * view numbers them. Null where the view has none of them, or not all that the group lists: then
 * nothing says which is which.
 */
export const removedInView = (
  { rows, viewRows }: Pick<SinceGroup, "rows" | "viewRows">,
  { startLine, endLine }: { startLine: number; endLine: number },
): Rows | null => {
  const reviewed = removedLines(rows);
  const inView = removedLines(viewRows);
  if (reviewed.length !== inView.length) return null;
  const its = inView.filter((_, i) => reviewed[i]! >= startLine && reviewed[i]! <= endLine);
  return its.length === 0 ? null : its.map((line) => ({ side: "LEFT", start: line, end: line }));
};

/** What the next mark in a file with something open covers, and nothing beyond it. */
export type OpenNext =
  /** All of it, by a check of the file. `withFile`: also what another stop has of the file. */
  | { kind: "check"; withFile: boolean }
  /** The first thing of `count`. */
  | { kind: "one"; item: OpenItem; count: number }
  /** Nothing yet: the lines are not on the page. */
  | { kind: "unread" }
  /** Nothing yet: the page has these only in part. */
  | { kind: "cut"; items: OpenLines[] }
  /** Nothing here: only a check of the file closes it, and `why` there is none to make. */
  | { kind: "none"; why: "lines-left" | "no-file" };

/**
 * `OpenNext` for the file a walkthrough of all changes calls `path`. `isRead`: whether the lines of a
 * group are on the page; `isCut`: whether some of them are not, until asked for. `isLineless`:
 * whether another stop has a change of the file that is no line, which a check marks too. Then it is
 * the last thing to do, for what cannot be marked by itself.
 */
export const openNextIn = (
  session: SessionWithRanges | undefined,
  path: string,
  {
    isRead,
    isCut = () => false,
    isLineless,
  }: {
    isRead: (item: OpenLines) => boolean;
    isCut?: (item: OpenLines) => boolean;
    isLineless: boolean;
  },
): OpenNext => {
  const entries = openEntries(session, path, HEAD_SCOPE);
  if (session === undefined || entries.length === 0) return { kind: "unread" };
  const items = openItems(entries);
  const file = headFile(session, path);
  const canCheck = file?.coverage !== undefined && file.coverage.covered >= file.coverage.total;
  /** What stands in the way of a mark of `marked`; null when all of it is on the page. */
  const isInWay = (marked: readonly OpenItem[]): OpenNext | null => {
    const lines = marked.filter((item) => item.kind === "lines");
    if (!lines.every(isRead)) return { kind: "unread" };
    const cut = lines.filter(isCut);
    return cut.length === 0 ? null : { kind: "cut", items: cut };
  };
  const [first] = items;
  if (first !== undefined && !(canCheck && !isLineless)) {
    // What can only be opened is left after all of these: it counts, for none to be the last.
    const isMore = entries.some(({ groups }) => groups.some(({ viewPath }) => viewPath === null));
    return isInWay([first]) ?? { kind: "one", item: first, count: items.length + (isMore ? 1 : 0) };
  }
  if (canCheck) return isInWay(items) ?? { kind: "check", withFile: isLineless };
  return { kind: "none", why: file === undefined ? "no-file" : "lines-left" };
};
