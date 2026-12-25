import type { SearchMode, SessionPayload } from "@purr/api-types";
import {
  MAX_QUERY_LENGTH,
  pathPatternProblemText,
  type PathPatternProblem,
  type QueryProblem,
} from "@purr/search-query";
import { ApiError } from "../api.ts";
import { sessionHasCommit, sinceScopeOf } from "./scope.ts";
import type { PanelMode } from "./uiState.ts";

export const LINE_LABELS: Record<PanelMode, string> = {
  diff: "Changed lines",
  context: "+ Context",
  repo: "Whole tree",
  discussion: "Discussion",
};

/** The modes that search code: all a commit tab has. */
export const MODES: readonly SearchMode[] = ["diff", "context", "repo"];
export const PR_MODES: readonly PanelMode[] = [...MODES, "discussion"];

/** The search path the view implies: its folder, or its file; none at the root. */
export const viewSearchPath = (path: string | null, dir: string | null): string | null =>
  dir !== null ? (dir === "" ? null : `${dir}/`) : path;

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
    viewScope === "head" || viewScope === sinceKey || sessionHasCommit(session, viewScope);
  return [
    ...(listed ? [] : [viewScope]),
    "head",
    ...(sinceKey ? [sinceKey] : []),
    ...(session?.commits.map((c) => c.oid) ?? []),
  ];
};

/** The most of a file filter a summary repeats: the field shows it all. */
const MAX_FILTER_LABEL = 60;

const filterLabel = (filter: string): string =>
  filter.length > MAX_FILTER_LABEL ? `${filter.slice(0, MAX_FILTER_LABEL - 1)}…` : filter;

/** "changed lines · All changes · src/app/ · not *.md": the axes a search ran over. */
export const axesLabel = (
  mode: SearchMode,
  ctx: number,
  revisionLabel: string,
  { include, exclude }: { include: string; exclude: string },
): string =>
  [
    `${LINE_LABELS[mode].toLowerCase()}${mode === "context" ? ` ±${ctx}` : ""}`,
    revisionLabel,
    ...(include === "" ? [] : [filterLabel(include)]),
    ...(exclude === "" ? [] : [`not ${filterLabel(exclude)}`]),
  ].join(" · ");

/**
 * What search and find say about a query they can't run: a short `label`
 * (the find bar's count slot), the full `sentence`, and a `hint` at what to
 * do instead where there is one. `surface` names the feature speaking.
 */
// oxlint-disable-next-line typescript/consistent-return
export const queryProblemText = (
  problem: QueryProblem,
  surface: "Search" | "Find",
): { label: string; sentence: string; hint?: string } => {
  switch (problem.kind) {
    case "too-long":
      return {
        label: "Too long",
        sentence: `${surface} takes at most ${MAX_QUERY_LENGTH} characters.`,
      };
    case "invalid-regex":
      return { label: "Invalid regex", sentence: `Invalid regex: ${problem.reason}` };
    case "line-break":
      return {
        label: "Can't match \\n",
        sentence: `${surface} matches one line at a time, so \\n never matches.`,
        hint: "Search for text within a single line.",
      };
  }
};

/** What search says of why it can't run, or was refused. */
export interface SearchRefusal {
  readonly sentence: string;
  readonly hint?: string;
}

const asSentence = (reason: string): string => reason.charAt(0).toUpperCase() + reason.slice(1);

/** A malformed file pattern, as search refuses it. */
export const pathProblemRefusal = (problem: PathPatternProblem): SearchRefusal => ({
  sentence: asSentence(pathPatternProblemText({ ...problem, entry: filterLabel(problem.entry) })),
});

/**
 * The reason the server gave for refusing a search (a 400: more file patterns than it matches);
 * null for any other failure.
 */
export const serverRefusal = (error: unknown): SearchRefusal | null =>
  error instanceof ApiError && error.status === 400
    ? { sentence: asSentence(error.message) }
    : null;

/** What a search that ran out of time adds: it stopped, and what might let it finish. */
export const TIMED_OUT_NOTE = "the regex took too long, so the search stopped";
const TIMED_OUT_HINT = "a simpler regex, or fewer files under Files…, may let it finish";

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
  return capped ? `${count}${capped} · ${axes} · narrow it with Files…` : `${count} · ${axes}`;
};

/** The empty state's line: no matches, or none before the search ran out of time. */
export const noMatchesText = (axes: string, timedOut = false): string =>
  timedOut
    ? `No matches before ${TIMED_OUT_NOTE} · ${axes} · ${TIMED_OUT_HINT}`
    : `No matches · ${axes}`;

/** What the panel shows below the crumbs: exactly one of these at a time. */
export type SearchStatus = "idle" | "unsearchable" | "searching" | "failed" | "empty" | "results";

/**
 * One answer for the panel's state. `stale` is TanStack's placeholder data: an earlier
 * key's answer kept on screen while the current key loads. It counts as searching, so
 * nothing acts on it.
 */
export const searchStatus = (s: {
  query: string;
  /** The query (`queryProblem`) or a file pattern can't be searched, or the server refused it. */
  unsearchable: boolean;
  isError: boolean;
  isPending: boolean;
  stale: boolean;
  resultCount: number;
}): SearchStatus => {
  if (s.unsearchable) return "unsearchable";
  if (s.query === "") return "idle";
  if (s.isError) return "failed";
  if (s.stale || s.isPending) return "searching";
  return s.resultCount === 0 ? "empty" : "results";
};
