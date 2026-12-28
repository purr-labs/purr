import type { ChangedSinceReviewEntry, FileView } from "@purr/api-types";

import { filesInScope } from "./files.ts";
import { goneFileId, goneKey, shownPath } from "./gonePath.ts";
import { changedLines } from "./removals.ts";
import type { SessionWithRanges } from "./scope.ts";

type Entries = readonly ChangedSinceReviewEntry[];

const isGone = ({ headPath, items }: ChangedSinceReviewEntry): boolean =>
  headPath === null && items.length > 0;

/** What the lists know the file of `entry` by. */
export const listedPath = (entry: ChangedSinceReviewEntry): string =>
  entry.headPath ?? goneKey(entry);

/** What a push took from the gone file `path` is the key of (`lib/gonePath.ts`), or null. */
export const goneEntry = (
  session: SessionWithRanges,
  path: string,
): ChangedSinceReviewEntry | null => {
  const id = goneFileId(path);
  if (id === null) return null;
  return (
    session.summary.changedSinceReview?.find((entry) => isGone(entry) && entry.fileId === id) ??
    null
  );
};

const goneFile = (entry: ChangedSinceReviewEntry): FileView => {
  const left = entry.items.reduce((sum, item) => sum + item.left, 0);
  return {
    status: "removed",
    oldPath: entry.path,
    path: goneKey(entry),
    blob: "",
    reviewed: false,
    additions: 0,
    deletions: changedLines(entry),
    generated: false,
    coverage: { covered: 0, total: 0, outstanding: left },
  };
};

const goneFiles = new WeakMap<Entries, readonly FileView[]>();

const goneFilesOf = (entries: Entries): readonly FileView[] => {
  const cached = goneFiles.get(entries);
  if (cached) return cached;
  const files = entries.filter(isGone).map(goneFile);
  goneFiles.set(entries, files);
  return files;
};

/** The last list made from a scope's files, and what it was made of: the lists are drawn often and change rarely. */
const merged = new WeakMap<readonly FileView[], { added: string; list: FileView[] }>();

const withGone = (files: FileView[], gone: readonly FileView[]): FileView[] => {
  const added = gone.map(({ path, deletions }) => `${path}\0${deletions}`).join("\0");
  const cached = merged.get(files);
  if (cached?.added === added) return cached.list;
  // As git orders paths; a gone file goes after the one that has its name now.
  const rest = gone.toSorted((a, b) => {
    const [x, y] = [shownPath(a.path), shownPath(b.path)];
    return x === y ? 0 : x < y ? -1 : 1;
  });
  const list: FileView[] = [];
  for (const file of files) {
    while (rest[0] && shownPath(rest[0].path) < file.path) list.push(rest.shift()!);
    list.push(file);
  }
  list.push(...rest);
  merged.set(files, { added, list });
  return list;
};

/**
 * The files `scope` lists: `filesInScope`, and in All changes each gone file among `entries` whose
 * removed lines `showsRemovals` shows, at its place by path. For lists and stepping through them; counts, moves,
 * drafts and coverage are of `filesInScope`.
 */
export const listedFiles = (
  session: SessionWithRanges,
  scope: string,
  entries: readonly ChangedSinceReviewEntry[],
  showsRemovals: (path: string) => boolean,
): FileView[] => {
  const files = filesInScope(session, scope);
  if (scope !== "head") return files;
  const gone = goneFilesOf(entries).filter(({ path }) => showsRemovals(path));
  return gone.length === 0 ? files : withGone(files, gone);
};
