// The search of a PR's discussion: everything but artifacts matched in this browser
// (discussionSearch.ts), artifacts by the server, and what neither could cover.
import { useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import type { ArtifactSearchPayload } from "@purr/api-types";
import { parseSearchQuery, querySpecKey, type SearchQuerySpec } from "@purr/search-query";

import { useNotes, useReview, useSession } from "../queries.ts";
import { useActingIdentityKey, usePrIncarnation } from "../queries/acting.ts";
import { useArtifactsNewest } from "../queries/artifacts.ts";
import { useArtifactSearch, useLoadArtifacts } from "../queries/artifactSearch.ts";
import { useCapability, useRoutedPr } from "../queries/session.ts";
import { useUi } from "../store.ts";
import {
  artifactRows,
  discussionRows,
  discussionSources,
  type DiscussionRow,
  type DiscussionSource,
} from "./discussionSearch.ts";
import { resolveDrafts, shownReviewBody } from "./drafts.ts";
import { searchTabKey } from "./searchTabs.ts";
import { matchedAtOnce } from "./textMatch.ts";

/** What an answer leaves out, for the status line. */
export interface Coverage {
  /** What is still being read or searched, by name. Plain text is matched too fast to be named. */
  readonly loading: readonly string[];
  /** What is missing or may be out of date, a phrase each. */
  readonly problems: readonly string[];
  /** Artifacts purr doesn't hold, which `loadArtifacts` may bring. */
  readonly artifactsToLoad: number;
}

export interface DiscussionSearch {
  /** Until a new query's comments are matched, the last query's rows: see `current`. */
  readonly rows: readonly DiscussionRow[];
  /** The query `rows` match. */
  readonly rowsQuery: SearchQuerySpec;
  /**
   * Every result there is; more than `rows` when the server capped the artifacts'. Null until the
   * comments are matched, unless that is at once: then the last query's, with its rows.
   */
  readonly total: number | null;
  /** Whether nothing was answered here yet, for this query or one before it. */
  readonly first: boolean;
  readonly coverage: Coverage;
  readonly loadArtifacts: () => void;
  readonly loadingArtifacts: boolean;
  /** Searches again what ran out of time or failed; null when nothing did, or while it runs. */
  readonly searchAgain: (() => void) | null;
  /** Whether `rows` answer exactly what is asked now. If not they may be shown, never used. */
  readonly current: boolean;
  /** Whether the row `id` may still arrive. */
  readonly awaits: (id: string) => boolean;
}

/** One run of the local matching, and what it answers. */
interface Matched {
  /** The tab and binding it ran in. */
  readonly place: string;
  readonly spec: SearchQuerySpec;
  readonly asked: string;
  /** Which run of the same search: `searchAgain` starts another. */
  readonly attempt: number;
  readonly sources: readonly DiscussionSource[];
  readonly rows: readonly DiscussionRow[];
  readonly timedOut: boolean;
  readonly failed: boolean;
}

const NO_ROWS: readonly DiscussionRow[] = [];

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** `rows` that `sources` still hold as they were matched. */
const stillHeld = (
  rows: readonly DiscussionRow[],
  sources: readonly DiscussionSource[],
): readonly DiscussionRow[] => {
  const held = new Map(sources.map((source) => [source.id, source]));
  return rows.flatMap((row) => {
    const source = held.get(row.id);
    return source?.body === row.source.body ? [{ ...row, source }] : [];
  });
};

/** The local rows with the artifacts' in the groups' order: before notes and drafts. */
const withArtifacts = (
  rows: readonly DiscussionRow[],
  artifacts: readonly DiscussionRow[],
): readonly DiscussionRow[] => {
  if (artifacts.length === 0) return rows;
  const after = rows.findIndex(
    ({ source }) => source.group === "notes" || source.group === "drafts",
  );
  const at = after === -1 ? rows.length : after;
  return [...rows.slice(0, at), ...artifacts, ...rows.slice(at)];
};

/** How a source's read stands, when that affects the answer. */
const readProblem = (
  { isError, data }: { isError: boolean; data: unknown },
  name: string,
): string[] => {
  if (!isError) return [];
  return [data === undefined ? `${name} couldn't be loaded` : `${name} may be out of date`];
};

/** Whether a source's own answer is still to come: one of the account's previous revision may stand in. */
const isAwaited = (read: { isPending: boolean; isPlaceholderData: boolean }): boolean =>
  read.isPending || read.isPlaceholderData;

/** Everything of the discussion but the artifacts, as the open views show it. */
const useLocalSources = () => {
  const session = useSession();
  // Held data is not read again: opening the search asks GitHub nothing.
  const review = useReview({ readOnMount: false });
  const notes = useNotes();
  const scope = useUi((state) => state.scope);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
  // They change with every key typed in a note form, which must not wait for the search.
  const unfinishedNotes = useDeferredValue(useUi((state) => state.unfinishedNotes));
  // As the review drawer: the review shown is this identity's, and so is its unsent text.
  const identity = useActingIdentityKey(useRoutedPr());

  const sessionData = session.data;
  const reviewData = review.data;
  const notesData = notes.data;
  const resolved = useMemo(
    () => resolveDrafts(drafts, reviewData, sessionData, scope, draftMeta),
    [drafts, reviewData, sessionData, scope, draftMeta],
  );
  const reviewBody = useMemo(
    () => shownReviewBody(drafts, identity, reviewData),
    [drafts, identity, reviewData],
  );
  const pr = sessionData?.pr;
  const headFiles = sessionData?.headFiles;
  const sources = useMemo(
    () =>
      discussionSources({
        session: pr && headFiles ? { pr, headFiles } : undefined,
        review: reviewData,
        notes: notesData?.notes,
        unfinishedNotes,
        drafts: resolved,
        reviewBody,
      }),
    [pr, headFiles, reviewData, notesData, unfinishedNotes, resolved, reviewBody],
  );

  const truncated = reviewData?.threads.filter((thread) => thread.commentsTruncated).length ?? 0;
  return {
    sources,
    loading: [
      ...(isAwaited(session) ? ["the description"] : []),
      ...(review.isPending ? ["comments and threads"] : []),
      ...(notes.isPending ? ["notes"] : []),
    ],
    problems: [
      ...readProblem(session, "The description"),
      ...readProblem(review, "Comments and threads"),
      ...(reviewData?.offline ? ["Offline: comments and threads are as last loaded"] : []),
      ...(reviewData?.timelineError
        ? ["The timeline couldn't be loaded, so submitted reviews may be missing"]
        : []),
      ...(truncated > 0
        ? [
            `${count(truncated, "thread")} ${truncated === 1 ? "has" : "have"} more comments than purr loaded`,
          ]
        : []),
      ...readProblem(notes, "Notes"),
    ],
  };
};

const reasonCount = (
  payload: ArtifactSearchPayload | undefined,
  reason: ArtifactSearchPayload["notSearched"][number]["reason"],
): number => payload?.notSearched.filter((version) => version.reason === reason).length ?? 0;

/**
 * The newest version of each artifact, searched by the server. `asked` names the search. `held`
 * is an earlier one whose answer is still shown.
 */
const useArtifactSource = (
  spec: SearchQuerySpec,
  enabled: boolean,
  asked: string,
  held: SearchQuerySpec | null,
) => {
  const offered = useCapability("artifacts");
  const list = useArtifactsNewest({ keepFresh: false });
  const artifacts = offered ? list.data?.artifacts : undefined;
  const versions = useMemo(
    () => artifacts?.map(({ key, newest }) => ({ key, fingerprint: newest.fingerprint })) ?? null,
    [artifacts],
  );
  const searchable = enabled && versions !== null && versions.length > 0;
  const search = useArtifactSearch(searchable ? versions : null, spec);
  const { refetch } = search;
  const answer = searchable ? search.data : undefined;
  const rows = useMemo(
    () => (answer && artifacts ? artifactRows(answer.matches, artifacts) : NO_ROWS),
    [answer, artifacts],
  );
  // Under the same versions and binding only, as they are part of the query's key.
  const heldAnswer = useArtifactSearch(held === null ? null : versions, held ?? spec, {
    ask: false,
  }).data;
  const heldRows = useMemo(
    () => (heldAnswer && artifacts ? artifactRows(heldAnswer.matches, artifacts) : NO_ROWS),
    [heldAnswer, artifacts],
  );

  const load = useLoadArtifacts();
  const { mutate } = load;
  // The search the last load was for: its outcome says nothing about another one.
  const [loadedFor, setLoadedFor] = useState<{ asked: string; versions: unknown } | null>(null);
  const isLoad = loadedFor?.asked === asked && loadedFor.versions === versions;
  const loadArtifacts = useCallback((): void => {
    if (versions === null) return;
    setLoadedFor({ asked, versions });
    mutate({ versions, spec });
  }, [mutate, versions, spec, asked]);

  const notHeld = reasonCount(answer, "not-held");
  const failedToLoad = isLoad && load.isSuccess ? notHeld : 0;
  const tooLarge = reasonCount(answer, "too-large");
  const unsupported = reasonCount(answer, "unsupported");
  const loadingArtifacts = isLoad && load.isPending;
  // Its last answer, if any, is about to be replaced.
  const searching = searchable && (search.isFetching || loadingArtifacts);
  const pending = offered && (isAwaited(list) || searching || (searchable && search.isPending));
  const searchArtifactsAgain = useCallback((): void => {
    // What this finds missing, Load has not tried.
    setLoadedFor(null);
    void refetch();
  }, [refetch]);
  return {
    rows,
    total: answer?.total ?? 0,
    heldRows,
    heldTotal: heldAnswer?.total ?? 0,
    pending,
    toLoad: notHeld - failedToLoad,
    loadArtifacts,
    loadingArtifacts,
    timedOut: answer?.timedOut === true && !searching,
    failed: searchable && search.isError && !searching,
    searchArtifactsAgain,
    problems: offered
      ? [
          ...readProblem(list, "Artifacts"),
          ...(list.data?.truncated ? ["The artifact list is incomplete"] : []),
          ...(searchable && search.isError && !searching ? ["Artifacts couldn't be searched"] : []),
          ...(held === null && answer && answer.total > rows.length
            ? [`Showing the first ${rows.length} of ${answer.total} artifact matches`]
            : []),
          ...(tooLarge > 0
            ? [
                `${count(tooLarge, "artifact")} ${tooLarge === 1 ? "is" : "are"} too large to search`,
              ]
            : []),
          ...(unsupported > 0
            ? [`${count(unsupported, "artifact")} can't be searched: not Markdown or HTML`]
            : []),
          ...(failedToLoad > 0 ? [`${count(failedToLoad, "artifact")} couldn't be loaded`] : []),
          ...(isLoad && load.isError ? ["Loading artifacts failed"] : []),
        ]
      : [],
  };
};

/**
 * Searches the open PR's discussion for `spec` while `enabled`. Asks GitHub nothing for data purr
 * holds, except through `loadArtifacts`.
 *
 * Between one query and the next the last rows stay, to be seen but not used, until the comments
 * are matched; then this query's rows replace all of them, the artifacts' too.
 */
export const useDiscussionSearch = (spec: SearchQuerySpec, enabled: boolean): DiscussionSearch => {
  const tab = useUi(searchTabKey);
  const incarnation = usePrIncarnation(useRoutedPr());
  // Rows of another tab or binding are never shown. Those of another query are, while this one's
  // comments are matched, but never as its own: `current` is false and `rowsQuery` names theirs.
  const place = JSON.stringify([tab, incarnation ?? null]);
  const asked = JSON.stringify([place, querySpecKey(spec)]);

  const local = useLocalSources();
  const { sources } = local;
  const [matched, setMatched] = useState<Matched | null>(null);
  // An emptied or refused query, or another place, ends what was held.
  if (matched !== null && (!enabled || matched.place !== place)) setMatched(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    const run = new AbortController();
    const answer = (found: Pick<Matched, "rows" | "timedOut" | "failed">): void => {
      if (!run.signal.aborted) setMatched({ place, spec, asked, attempt, sources, ...found });
    };
    discussionRows(sources, spec, run.signal).then(
      (found) => answer({ ...found, failed: false }),
      () => answer({ rows: NO_ROWS, timedOut: false, failed: true }),
    );
    return () => run.abort();
    // `asked` holds all of `spec`.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [enabled, asked, sources, attempt]);

  // Not `matched` of another place: that is about to be forgotten, before anything shows.
  const last = enabled && matched?.place === place ? matched : null;
  const mine = last?.asked === asked ? last : null;
  const held = mine === null ? last : null;
  const current = mine?.sources === sources && mine.attempt === attempt;
  const atOnce = enabled && matchedAtOnce(parseSearchQuery(spec));
  const matching = enabled && !current && !atOnce;
  const localRows = useMemo(() => {
    if (last === null) return NO_ROWS;
    return last.sources === sources ? last.rows : stillHeld(last.rows, sources);
  }, [last, sources]);

  const artifacts = useArtifactSource(spec, enabled, asked, held?.spec ?? null);
  const { searchArtifactsAgain } = artifacts;
  // For a first query, artifact rows needn't wait for a regex that is still matching comments.
  const withRows = held ? artifacts.heldRows : mine === null && atOnce ? NO_ROWS : artifacts.rows;
  const rows = useMemo(() => withArtifacts(localRows, withRows), [localRows, withRows]);
  // Artifact matches alone, or an earlier query's rows, are no count of what this one finds.
  const total = mine
    ? localRows.length + artifacts.total
    : held && atOnce
      ? localRows.length + artifacts.heldTotal
      : null;

  const localAgain = current && (mine.timedOut || mine.failed);
  const artifactsAgain = artifacts.timedOut || artifacts.failed;
  const searchAgain = useCallback((): void => {
    if (localAgain) setAttempt((n) => n + 1);
    if (artifactsAgain) searchArtifactsAgain();
  }, [localAgain, artifactsAgain, searchArtifactsAgain]);

  const timeouts = [
    ...(current && mine.timedOut ? ["comments, notes or drafts"] : []),
    ...(artifacts.timedOut ? ["artifacts"] : []),
  ];
  const localPending = local.loading.length > 0;
  const artifactsPending = artifacts.pending;
  const awaits = useCallback(
    (id: string): boolean => (id.startsWith("artifact:") ? artifactsPending : localPending),
    [artifactsPending, localPending],
  );
  return {
    rows,
    rowsQuery: held?.spec ?? spec,
    total,
    first: last === null,
    coverage: {
      loading: [
        ...local.loading,
        ...(artifacts.pending ? ["artifacts"] : []),
        ...(matching ? ["comments, notes and drafts"] : []),
      ],
      problems: [
        ...local.problems,
        ...artifacts.problems,
        ...(current && mine.failed ? ["Comments, notes and drafts couldn't be searched"] : []),
        ...(timeouts.length > 0
          ? [`The regex took too long, so some ${timeouts.join(" and ")} weren't searched`]
          : []),
      ],
      artifactsToLoad: artifacts.toLoad,
    },
    loadArtifacts: artifacts.loadArtifacts,
    loadingArtifacts: artifacts.loadingArtifacts,
    searchAgain: localAgain || artifactsAgain ? searchAgain : null,
    current,
    awaits,
  };
};
