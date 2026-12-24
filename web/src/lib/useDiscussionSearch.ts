// The search of a PR's discussion: everything but artifacts matched in this browser
// (discussionSearch.ts), artifacts by the server, and what neither could cover.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ArtifactSearchPayload } from "@purr/api-types";
import { querySpecKey, type SearchQuerySpec } from "@purr/search-query";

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

/** What an answer leaves out, for the status line. */
export interface Coverage {
  /** The sources still being read or searched, by name. */
  readonly loading: readonly string[];
  /** What is missing or may be out of date, a phrase each. */
  readonly problems: readonly string[];
  /** Artifacts purr doesn't hold, which `loadArtifacts` may bring. */
  readonly artifactsToLoad: number;
}

export interface DiscussionSearch {
  readonly rows: readonly DiscussionRow[];
  /** Every result there is; more than `rows` when the server capped the artifacts'. */
  readonly total: number;
  readonly coverage: Coverage;
  readonly loadArtifacts: () => void;
  readonly loadingArtifacts: boolean;
  /** Searches again what ran out of time or failed; null when nothing did. */
  readonly searchAgain: (() => void) | null;
  /** Whether `rows` answer exactly what is asked now. If not they may be shown, never used. */
  readonly current: boolean;
  /** Whether the row `id` may still arrive. */
  readonly awaits: (id: string) => boolean;
}

/** One run of the local matching, and what it answers. */
interface Matched {
  readonly asked: string;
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

/** How a source's read stands, when that affects the answer. */
const readProblem = (
  { isError, data }: { isError: boolean; data: unknown },
  name: string,
): string[] => {
  if (!isError) return [];
  return [data === undefined ? `${name} couldn't be loaded` : `${name} may be out of date`];
};

/** Everything of the discussion but the artifacts, as the open views show it. */
const useLocalSources = () => {
  const session = useSession();
  // Held data is not read again: opening the search asks GitHub nothing.
  const review = useReview({ readOnMount: false });
  const notes = useNotes();
  const scope = useUi((state) => state.scope);
  const drafts = useUi((state) => state.drafts);
  const draftMeta = useUi((state) => state.draftMeta);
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
        drafts: resolved,
        reviewBody,
      }),
    [pr, headFiles, reviewData, notesData, resolved, reviewBody],
  );

  const truncated = reviewData?.threads.filter((thread) => thread.commentsTruncated).length ?? 0;
  return {
    sources,
    loading: [
      ...(session.isPending ? ["the description"] : []),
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

/** The newest version of each artifact, searched by the server. `asked` names the search. */
const useArtifactSource = (spec: SearchQuerySpec, enabled: boolean, asked: string) => {
  const offered = useCapability("artifacts");
  const list = useArtifactsNewest({ keepFresh: false });
  const artifacts = offered ? list.data?.artifacts : undefined;
  const versions = useMemo(
    () => artifacts?.map(({ key, newest }) => ({ key, fingerprint: newest.fingerprint })) ?? null,
    [artifacts],
  );
  const searchable = enabled && versions !== null && versions.length > 0;
  const search = useArtifactSearch(searchable ? versions : null, spec);
  const answer = searchable ? search.data : undefined;
  const rows = useMemo(
    () => (answer && artifacts ? artifactRows(answer.matches, artifacts) : NO_ROWS),
    [answer, artifacts],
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
  const pending = offered && (list.isPending || (searchable && search.isPending));
  return {
    rows,
    total: answer?.total ?? 0,
    pending,
    toLoad: notHeld - failedToLoad,
    loadArtifacts,
    loadingArtifacts: isLoad && load.isPending,
    timedOut: answer?.timedOut === true,
    failed: searchable && search.isError,
    askAgain: search.refetch,
    problems: offered
      ? [
          ...readProblem(list, "Artifacts"),
          ...(list.data?.truncated ? ["The artifact list is incomplete"] : []),
          ...(searchable && search.isError ? ["Artifacts couldn't be searched"] : []),
          ...(answer && answer.total > rows.length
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
 */
export const useDiscussionSearch = (spec: SearchQuerySpec, enabled: boolean): DiscussionSearch => {
  const tab = useUi(searchTabKey);
  const incarnation = usePrIncarnation(useRoutedPr());
  // Rows of another tab, binding or query are never shown as this one's.
  const asked = JSON.stringify([tab, incarnation ?? null, querySpecKey(spec)]);

  const local = useLocalSources();
  const { sources } = local;
  const [matched, setMatched] = useState<Matched | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    if (!enabled) return undefined;
    const run = new AbortController();
    const answer = (found: Pick<Matched, "rows" | "timedOut" | "failed">): void => {
      if (!run.signal.aborted) setMatched({ asked, sources, ...found });
    };
    discussionRows(sources, spec, run.signal).then(
      (found) => answer({ ...found, failed: false }),
      () => answer({ rows: NO_ROWS, timedOut: false, failed: true }),
    );
    return () => run.abort();
    // `asked` holds all of `spec`.
    // oxlint-disable-next-line react/exhaustive-deps
  }, [enabled, asked, sources, attempt]);

  const mine = enabled && matched?.asked === asked ? matched : null;
  const current = mine?.sources === sources;
  const localRows = useMemo(() => {
    if (mine === null) return NO_ROWS;
    return mine.sources === sources ? mine.rows : stillHeld(mine.rows, sources);
  }, [mine, sources]);

  const artifacts = useArtifactSource(spec, enabled, asked);
  const { askAgain } = artifacts;
  // In the groups' order: artifacts come before notes and drafts.
  const rows = useMemo(() => {
    if (artifacts.rows.length === 0) return localRows;
    const after = localRows.findIndex(
      ({ source }) => source.group === "notes" || source.group === "drafts",
    );
    const at = after === -1 ? localRows.length : after;
    return [...localRows.slice(0, at), ...artifacts.rows, ...localRows.slice(at)];
  }, [localRows, artifacts.rows]);

  const localAgain = mine !== null && (mine.timedOut || mine.failed);
  const artifactsAgain = artifacts.timedOut || artifacts.failed;
  const searchAgain = useCallback((): void => {
    if (localAgain) setAttempt((n) => n + 1);
    if (artifactsAgain) void askAgain();
  }, [localAgain, artifactsAgain, askAgain]);

  const timeouts = [
    ...(mine?.timedOut ? ["comments, notes or drafts"] : []),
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
    total: localRows.length + artifacts.total,
    coverage: {
      loading: [...local.loading, ...(artifacts.pending ? ["artifacts"] : [])],
      problems: [
        ...local.problems,
        ...artifacts.problems,
        ...(mine?.failed ? ["Comments, notes and drafts couldn't be searched"] : []),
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
