import type { SearchMode, SessionPayload } from "@purr/api-types";
import type { QueryProblem } from "@purr/search-query";
import { sinceScopeOf } from "./scope.ts";
import type { DirNode, TreeNode } from "./tree.ts";

export const LINE_LABELS: Record<SearchMode, string> = {
  diff: "Changed lines",
  context: "+ Context",
  repo: "Whole tree",
};

// oxlint-disable-next-line typescript/no-unsafe-type-assertion
export const MODES = Object.keys(LINE_LABELS) as SearchMode[];

/** The search path the view implies: its folder, or its file; none at the root. */
export const viewSearchPath = (path: string | null, dir: string | null): string | null =>
  dir !== null ? (dir === "" ? null : `${dir}/`) : path;

/** `src/app/x.ts` → [`src/app/`, `src/`]; `src/app/` → [`src/`]. Nearest first. */
export const ancestorsOf = (searchPath: string): string[] => {
  const parts = searchPath.replace(/\/$/, "").split("/");
  const out: string[] = [];
  for (let n = parts.length - 1; n >= 1; n--) out.push(`${parts.slice(0, n).join("/")}/`);
  return out;
};

const dirs = (nodes: TreeNode[]): DirNode[] => nodes.flatMap((n) => (n.kind === "dir" ? [n] : []));

/**
 * The folders the sidebar's own tree shows directly under `folder` ("" = the
 * root). `buildTree` compresses a single-child chain into one node keyed by
 * its full path ("src/app"), so a folder that only a chain passes through
 * ("src") lists that chain's node, and the root lists the chain, as the
 * sidebar does.
 */
export const subfoldersOf = (tree: TreeNode[], folder: string): string[] => {
  let level = dirs(tree);
  if (folder !== "") {
    for (;;) {
      const exact = level.find((n) => n.key === folder);
      if (exact) {
        level = dirs(exact.children);
        break;
      }
      const through = level.filter((n) => n.key.startsWith(`${folder}/`));
      if (through.length > 0) {
        level = through;
        break;
      }
      const parent = level.find((n) => folder.startsWith(`${n.key}/`));
      if (!parent) return [];
      level = dirs(parent.children);
    }
  }
  return level.map((n) => `${n.key}/`);
};

/** The folder a search path names: itself for a folder (`src/app/` → `src/app`), a file's parent, "" for the root or no path. */
export const folderOf = (searchPath: string | null): string => {
  if (searchPath === null) return "";
  if (searchPath.endsWith("/")) return searchPath.slice(0, -1);
  const slash = searchPath.lastIndexOf("/");
  return slash === -1 ? "" : searchPath.slice(0, slash);
};

/**
 * The path crumb's menu: the path's ancestors, nearest first, then "All files" (null),
 * then the folders directly under its folder in the sidebar's own tree. With no path,
 * only the root's folders.
 */
export const pathMenuEntries = (tree: TreeNode[], searchPath: string | null): (string | null)[] => [
  ...(searchPath === null ? [] : [...ancestorsOf(searchPath), null]),
  ...subfoldersOf(tree, folderOf(searchPath)),
];

/**
 * The revision crumb's menu: the view's own scope first when no other entry names it
 * (a range, or a since-scope other than my last review), then All changes, since my
 * review, each commit.
 */
export const revisionMenuEntries = (
  session: SessionPayload | undefined,
  viewScope: string,
): string[] => {
  const sinceKey = sinceScopeOf(session);
  const listed =
    viewScope === "head" ||
    viewScope === sinceKey ||
    (session?.commits.some((c) => c.oid === viewScope) ?? false);
  return [
    ...(listed ? [] : [viewScope]),
    "head",
    ...(sinceKey ? [sinceKey] : []),
    ...(session?.commits.map((c) => c.oid) ?? []),
  ];
};

/** "changed lines · All changes · src/app/": the three axes a search ran over. */
export const axesLabel = (
  mode: SearchMode,
  ctx: number,
  revisionLabel: string,
  searchPath: string | null,
): string =>
  [
    `${LINE_LABELS[mode].toLowerCase()}${mode === "context" ? ` ±${ctx}` : ""}`,
    revisionLabel,
    ...(searchPath === null ? [] : [searchPath]),
  ].join(" · ");

/**
 * What search and find say about a query they can't run: a short `label`
 * (the find bar's count slot), the full `sentence`, and a `hint` at what to
 * do instead where there is one. `surface` names the feature speaking.
 */
export const queryProblemText = (
  problem: QueryProblem,
  surface: "Search" | "Find",
): { label: string; sentence: string; hint?: string } =>
  problem.kind === "invalid-regex"
    ? { label: "Invalid regex", sentence: `Invalid regex: ${problem.reason}` }
    : {
        label: "Can't match \\n",
        sentence: `${surface} matches one line at a time, so \\n never matches.`,
        hint: "Search for text within a single line.",
      };

/** What a search that ran out of time adds: it stopped, and what might let it finish. */
export const TIMED_OUT_NOTE = "the regex took too long, so the search stopped";
const TIMED_OUT_HINT = "a simpler regex or a folder may let it finish";

/**
 * The summary line over a result list: `shown` of `total` matches, all of them unless
 * capped. A search that ran out of time (`timedOut`) says its count is only what it found.
 */
export const summaryText = (
  shown: number,
  total: number,
  axes: string,
  timedOut = false,
): string => {
  const count = `${total} match${total === 1 ? "" : "es"}`;
  const capped = total > shown ? ` — showing the first ${shown}` : "";
  if (timedOut) return `${count} before ${TIMED_OUT_NOTE}${capped} · ${axes} · ${TIMED_OUT_HINT}`;
  return capped
    ? `${count}${capped} · ${axes} · narrow it with a folder or a /regex/`
    : `${count} · ${axes}`;
};

/** The empty state's line: no matches, or none before the search ran out of time. */
export const noMatchesText = (axes: string, timedOut = false): string =>
  timedOut
    ? `No matches before ${TIMED_OUT_NOTE} · ${axes} · ${TIMED_OUT_HINT}`
    : `No matches · ${axes}`;

/** What the sheet shows below the crumbs: exactly one of these at a time. */
export type SearchStatus = "idle" | "unsearchable" | "searching" | "failed" | "empty" | "results";

/**
 * One answer for the sheet's state. `stale` is TanStack's placeholder data: an earlier
 * key's answer kept on screen while the current key loads. It counts as searching, so
 * nothing acts on it.
 */
export const searchStatus = (s: {
  query: string;
  /** The query can't be searched (`queryProblem`), so it never was. */
  unsearchable: boolean;
  isError: boolean;
  isPending: boolean;
  stale: boolean;
  resultCount: number;
}): SearchStatus => {
  if (s.query === "") return "idle";
  if (s.unsearchable) return "unsearchable";
  if (s.isError) return "failed";
  if (s.stale || s.isPending) return "searching";
  return s.resultCount === 0 ? "empty" : "results";
};
