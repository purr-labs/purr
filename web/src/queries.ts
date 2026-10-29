import {
  experimental_streamedQuery,
  useQueries,
  useQuery,
  useQueryClient,
  keepPreviousData,
  type Query,
  type QueryClient,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { ScreenState } from "./lib/fileAnnotations.ts";
import type {
  BlamePayload,
  BlobLinesPayload,
  LineBeforePayload,
  LineHistoryRecord,
  CommitRefPayload,
  NextCommitPayload,
  LineNavigation,
  LineHistoryStart,
  AuthPayload,
  BlobPayload,
  BootPayload,
  ClonePayload,
  BrowsePayload,
  CheckAnnotationsPayload,
  CommitChecksPayload,
  CommitDetailPayload,
  ConnectivityPayload,
  DiffFile,
  DiffBulkPayload,
  DiffResponse,
  DiffShapeFile,
  DiffShapePayload,
  HighlightBulkPayload,
  HighlightPayload,
  HistoryPayload,
  NotesPayload,
  MarksPayload,
  LineMapPayload,
  MentionablePayload,
  MergeOperationsPayload,
  MergeReadPayload,
  MoveComparisonResponse,
  MovesResponse,
  MovedSinceReviewPayload,
  PrActivityPayload,
  PrChecksPayload,
  PrIdentitiesPayload,
  PrInvolvement,
  PrRefPayload,
  RangeViewPayload,
  PrStatusPayload,
  RecentPrsPayload,
  ReviewPayload,
  SearchMode,
  SearchPrsPayload,
  SearchResponse,
  SessionPayload,
  UserProfilePayload,
  DependencyChangesPayload,
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreenPayload,
  DependencyScreenRequestItem,
} from "@purr/api-types";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";

import { notifyManager } from "@tanstack/react-query";
import { assetProxyEntry } from "@purr/github-refs";

import { MAX_DIFF_BULK_PATHS, MAX_HIGHLIGHT_BULK_SIDES } from "@purr/api-types";
import { api, apiNdjson, isOwnerChanged, post } from "./api.ts";
import { emptyPage, reducePage, type PageState } from "./lib/lineHistory.ts";
import type { CommentLinkContext } from "./lib/commentLinkTarget.ts";
import { deriveCourt, type CourtVerdict } from "./lib/court.ts";
import { buildParticipantKinds, resolveMentionUrl } from "./lib/mentionLinks.ts";
import { parsePrRefKey, prRefKey } from "./lib/prRef.ts";
import {
  fetchedScopeQuery,
  formatScope,
  parseScope,
  HEAD_SCOPE,
  type SessionWithRanges,
} from "./lib/scope.ts";
import { nextMovesRequestSeq, tagMovesResponse } from "./lib/moveContext.ts";
import { identityFromSession } from "./lib/tabIdentity.ts";
import { stackGroupKey, stackMembers } from "./lib/tabGroups.ts";
import { adoptMode, modeGen } from "./lib/whitespaceMode.ts";
import { useCachedQueries, useCachedQuery } from "./lib/useCachedQuery.ts";
import type { BlobRef, LineMapLookup } from "./lib/threadPlacement.ts";
import { queryClient } from "./queryClient.ts";
import { DiscardedResponseError, onAccountRevisionChange } from "./api.ts";
import { dropQueuedIntents } from "./lib/reviewQueue.ts";
import { settleMergeOperation } from "./lib/mergeOperations.ts";
import { effectiveContext, prTabKey, upsertTabIdentity, useUi } from "./store.ts";
import { adopts, SupersededAnswer } from "./lib/adoption.ts";
import { handleNewCarryOver, sameCarryOver, toastNewCarryOver } from "./lib/carryOver.ts";
import { getUndoIntentToken } from "./lib/undoToken.ts";
import { need, needAll, needViews } from "./lib/reviewReads.ts";
import {
  applyPendingReview,
  composeMarks,
  lineWritesIn,
  marksScopeOf,
  NO_PENDING,
  pendingFor,
  usePendingReview,
  type PendingReview,
} from "./lib/pendingReview.ts";

/** The path prefix every PR-scoped API route lives under. */
export const prPath = ({ owner, repo, number }: PrRefPayload): string =>
  `/api/pr/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;

/**
 * The `owner/repo#number` string every PR-scoped query key embeds instead of
 * a raw ref object — exported so a query-key predicate (events.ts's
 * `handleScopeBaselineChanged`) can match on the same identity every key
 * factory here already uses, rather than duplicating the format.
 */
export const prKey = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner}/${repo}#${number}`;

export const sessionKey = (ref: PrRefPayload) => ["session", prKey(ref)] as const;
export const reviewKey = (ref: PrRefPayload) => ["review", prKey(ref)] as const;
export const notesKey = (ref: PrRefPayload) => ["notes", prKey(ref)] as const;
export const marksKey = (ref: PrRefPayload, scope: string) =>
  ["marks", prKey(ref), scope || "head"] as const;
/** Every scope's marks for one PR — the prefix a refresh invalidates. */
export const marksPrefix = (ref: PrRefPayload) => ["marks", prKey(ref)] as const;
export const statusKey = (ref: PrRefPayload) => ["pr-status", prKey(ref)] as const;
export const checksKey = (ref: PrRefPayload) => ["pr-checks", prKey(ref)] as const;
export const mergeBoxKey = (ref: PrRefPayload) => ["pr-merge", prKey(ref)] as const;
export const checkAnnotationsKey = (ref: PrRefPayload, scope: string = "head") =>
  ["check-annotations", prKey(ref), scope || "head"] as const;
/** Every commit's annotations for one PR — the prefix an explicit refresh invalidates. */
export const checkAnnotationsPrefix = (ref: PrRefPayload) =>
  ["check-annotations", prKey(ref)] as const;
export const commitChecksKey = (ref: PrRefPayload) => ["commit-checks", prKey(ref)] as const;

export const dependencyChangesPrefix = (ref: PrRefPayload) =>
  ["dependency-changes", prKey(ref)] as const;

export const dependencyChangesKey = (
  ref: PrRefPayload,
  scope?: string,
  base?: string,
  head?: string,
) => ["dependency-changes", prKey(ref), canonicalScope(scope), base ?? "", head ?? ""] as const;

export const dependencyInsightKey = (
  lookup: NonNullable<DependencyChangeItem["lookup"]>,
  previousLookup?: DependencyChangeItem["previousLookup"],
) =>
  [
    "dependency-insight",
    lookup.ecosystem,
    lookup.name,
    lookup.version ?? "",
    lookup.range,
    lookup.pin ?? "",
    previousLookup?.version ?? "",
    previousLookup?.range ?? "",
    previousLookup?.pin ?? "",
  ] as const;

export const fetchDependencyChanges = (
  ref: PrRefPayload,
  scope?: string,
): Promise<DependencyChangesPayload> =>
  api<DependencyChangesPayload>(
    `${prPath(ref)}/dependencies?scope=${encodeURIComponent(scope || "head")}`,
  );

export const fetchDependencyInsight = (
  ref: PrRefPayload,
  lookup: NonNullable<DependencyChangeItem["lookup"]>,
  previousLookup?: DependencyChangeItem["previousLookup"],
  fresh?: boolean,
): Promise<DependencyInsightPayload> => {
  const params = new URLSearchParams({
    ecosystem: lookup.ecosystem,
    name: lookup.name,
    version: lookup.version ?? "",
    range: lookup.range,
  });
  if (lookup.pin) {
    params.set("pin", lookup.pin);
  }
  if (previousLookup?.version) {
    params.set("previousVersion", previousLookup.version);
  }
  if (previousLookup?.range) {
    params.set("previousRange", previousLookup.range);
  }
  if (fresh) params.set("fresh", "1");
  return api<DependencyInsightPayload>(`${prPath(ref)}/dependency-insight?${params.toString()}`);
};

export const fetchDependencyScreenBatch = (
  ref: PrRefPayload,
  items: readonly DependencyScreenRequestItem[],
): Promise<DependencyScreenPayload> =>
  api<DependencyScreenPayload>(`${prPath(ref)}/dependency-screen`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items }),
  });

export const fetchCommitChecks = (ref: PrRefPayload): Promise<CommitChecksPayload> =>
  api<CommitChecksPayload>(`${prPath(ref)}/commit-checks`);

export const fetchCheckAnnotations = (
  ref: PrRefPayload,
  scope: string = "head",
): Promise<CheckAnnotationsPayload> =>
  api<CheckAnnotationsPayload>(
    `${prPath(ref)}/annotations?scope=${encodeURIComponent(scope || "head")}`,
  );

export const fetchReview = (ref: PrRefPayload): Promise<ReviewPayload> =>
  api<ReviewPayload>(`${prPath(ref)}/review`);

/** One blob's highlighting: keyed by the blob oid the diff names, plus the rev and path it is fetched by. */
export const highlightKey = (pr: PrRefPayload, blob: string, rev: string, path: string) =>
  ["highlight", prKey(pr), blob, rev, path] as const;

/** One side's blob, as the diff names it, and where the server finds it. */
export interface HighlightSide {
  blob: string;
  rev: string;
  path: string;
}

/**
 * The sides of `file` that have a blob to highlight: the diff's own blob oid
 * on each side, with the rev the same diff response names for that side and
 * the side's path to fetch it by. A side the diff has no file on (its blob is
 * null) has nothing to highlight.
 *
 * Blob and rev come from one answer. The scope's view can name a newer head
 * than the diff on screen (a push lands in the view before the file's diff
 * refetches); a side keyed by the diff's old blob and the view's new rev
 * would fetch a payload for the new blob, discard it, and leave the rows
 * uncoloured until the new diff arrived.
 */
export const highlightSides = (
  revs: DiffResponse["revs"],
  file: Pick<DiffFile, "path" | "oldPath" | "oldBlob" | "newBlob">,
): { left: HighlightSide | null; right: HighlightSide | null } => ({
  left:
    file.oldPath !== null && file.oldBlob
      ? { blob: file.oldBlob, rev: revs.left, path: file.oldPath }
      : null,
  right:
    file.path !== null && file.newBlob
      ? { blob: file.newBlob, rev: revs.right, path: file.path }
      : null,
});

export const fetchHighlight = (
  pr: PrRefPayload,
  rev: string,
  path: string,
): Promise<HighlightPayload> =>
  api<HighlightPayload>(`${prPath(pr)}/highlight?${new URLSearchParams({ rev, path })}`);

/**
 * The open PR, but only once the top-level route is FINAL. Every PR-scoped query
 * reads the ref through here, which is the single choke point that keeps a
 * provisionally-restored tab from firing requests: each of these routes opens (or
 * builds) a session on the server, and a cold build shells out to git
 * synchronously — so starting one for a PR that `purr <pr>` is about to override
 * blocked the server's event loop cloning the wrong repository.
 */
const useRoutedPr = (): PrRefPayload | null =>
  useUi((state) => (state.routeSettled ? state.pr : null));

/**
 * The repository a comment body's `#123` references resolve against, or
 * `undefined` before the route settles.
 *
 * `markdown()` takes this as an OPTIONAL argument on purpose: with no
 * repository in hand a bare `#123` stays plain text rather than being linked to
 * a guessed repository. Returning `undefined` (not a placeholder) is what makes
 * that fallback reachable — see `lib/githubPipeline.ts`.
 */
export const useCommentRepo = (): { owner: string; repo: string } | undefined => {
  const pr = useRoutedPr();
  return useMemo(
    () => (pr ? { owner: pr.owner, repo: pr.repo } : undefined),
    [pr?.owner, pr?.repo],
  );
};

/**
 * Everything `resolveCommentLink` needs to decide whether a GitHub link in a
 * comment body can be serviced in-app: which repository and PR are routed, and
 * which commits and files this review actually covers.
 *
 * Assembled here rather than in the component so the gates read from ONE place.
 * Every field comes from data already fetched — `useSession`'s `commits[].oid`
 * and `headFiles[].path` — so this adds no request of its own.
 *
 * Before the route settles, or while the session is still loading, the context
 * is deliberately empty and `resolveCommentLink` then refuses everything, so
 * links behave exactly as they do today. That is the correct degradation rather
 * than a gap: intercepting against a half-known review would send the reader
 * somewhere the permalink did not point.
 */
/**
 * Every issue-or-PR reference written in a body, as `owner/repo#number` keys.
 *
 * Mirrors what `githubPipeline` actually linkifies: a bare `#N` and `GH-N`
 * against the current repository, and an explicit `owner/repo#N` against
 * whichever repository it names — cross-repository references are linkified
 * too, and a PR in another repository is openable (`commentLinkTarget.ts`), so
 * they must be confirmable as well.
 *
 * Over-collecting is harmless: an extra number simply comes back unresolved.
 * This therefore does not try to reproduce the renderer's code-span rules.
 */
const CROSS_REPO_REFERENCE = /(?:^|[^\w/])([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)#(\d+)(?!\w)/g;
const OWN_REPO_REFERENCE = /(?:^|[^\w/])(?:#|GH-|gh-)(\d+)(?!\w)/g;

const collectReferenceKeys = (
  bodies: readonly (string | null | undefined)[],
  repo: { owner: string; repo: string } | undefined,
): string[] => {
  const keys = new Set<string>();
  const add = (owner: string, name: string, raw: string): void => {
    const value = Number(raw);
    if (Number.isSafeInteger(value) && value > 0) {
      keys.add(`${owner.toLowerCase()}/${name.toLowerCase()}#${String(value)}`);
    }
  };
  for (const body of bodies) {
    if (!body) continue;
    for (const match of body.matchAll(CROSS_REPO_REFERENCE)) {
      add(match[1]!, match[2]!, match[3]!);
    }
    if (repo) {
      for (const match of body.matchAll(OWN_REPO_REFERENCE)) {
        add(repo.owner, repo.repo, match[1]!);
      }
    }
  }
  return [...keys].toSorted();
};

/**
 * The `owner/repo#N` keys GitHub confirms are PULL REQUESTS, for every `#N`
 * written anywhere in this review.
 *
 * purr's own `#N` linkification emits an `/issues/N` URL, because GitHub shares
 * one numbering space between issues and pull requests. The URL cannot say
 * which it is, so it has to be asked — and until it answers, such links behave
 * exactly as they do today and go to GitHub.
 *
 * ONE request for the whole view, not one per reference or per comment. Every
 * caller derives the same query key from the same cached bodies, so React Query
 * collapses them into a single fetch. The route is already batched and capped
 * server-side, is not PR-scoped (so it can never start a clone), and its answers
 * never go stale — a number does not stop being a pull request.
 */
const useConfirmedPulls = (
  repo: { owner: string; repo: string } | undefined,
): ReadonlySet<string> => {
  const { data: sessionData } = useSession();
  const { data: reviewData } = useReview();
  const keys = useMemo(
    () =>
      collectReferenceKeys(
        [
          sessionData?.pr.body,
          ...(reviewData?.threads.flatMap((thread) => thread.comments.map((c) => c.body)) ?? []),
          ...(reviewData?.conversation.map((comment) => comment.body) ?? []),
        ],
        repo,
      ).slice(0, MAX_IDENTITY_KEYS_PER_REQUEST),
    [sessionData?.pr.body, reviewData?.threads, reviewData?.conversation, repo?.owner, repo?.repo],
  );
  const requested = identityRequestParam(keys);
  const query = useQuery({
    queryKey: identityQueryKey(requested),
    enabled: keys.length > 0,
    staleTime: Infinity,
    retry: false,
    queryFn: () =>
      api<PrIdentitiesPayload>(`/api/prs/identity?prs=${encodeURIComponent(requested)}`),
  });
  const { data } = query;
  return useMemo(() => {
    // A key is only confirmed when GitHub actually answered. A `remote.status`
    // other than `ok` means no remote answer at all, and an ABSENT key means
    // the number is not a pull request the viewer can see — an issue, usually.
    if (data?.remote.status !== "ok") return new Set<string>();
    return new Set(Object.keys(data.identities));
  }, [data]);
};

export const useCommentLinkContext = (): CommentLinkContext => {
  const repo = useCommentRepo();
  const pr = useRoutedPr();
  const session = useSession();
  const commits = session.data?.commits;
  const headFiles = session.data?.headFiles;
  const confirmedPulls = useConfirmedPulls(repo);
  return useMemo(
    () => ({
      repo,
      number: pr?.number,
      revs: commits?.map((commit) => commit.oid) ?? [],
      paths: headFiles?.map((file) => file.path) ?? [],
      confirmedPulls,
    }),
    [repo, pr?.number, commits, headFiles, confirmedPulls],
  );
};

/**
 * The raw `/range` fetch for a fetched scope (a commit range, or "since my
 * last review"); `null` for any other scope. The view query below is the
 * ordinary way in.
 */
export const fetchRangeView = async (
  ref: PrRefPayload,
  scope: string,
): Promise<RangeViewPayload | null> => {
  const query = fetchedScopeQuery(scope);
  if (query === null) return null;
  const gen = modeGen();
  const view = await api<RangeViewPayload>(`${prPath(ref)}/range?${query}`);
  adoptMode(view.mode, gen);
  return view;
};

/**
 * A fetched scope's view is its own query (design 2026-09-29 §1), keyed by
 * PR and scope only: `/range` answers at the server's current head, and the
 * payload names its resolution. A stable key keeps the old view on screen
 * while a refetch runs.
 */
export const rangeViewKey = (ref: PrRefPayload, scope: string) =>
  ["range", prKey(ref), scope] as const;

const rangeViewsKey = (ref: PrRefPayload) => ["range", prKey(ref)] as const;

export const rangeViewQuery = (ref: PrRefPayload, scope: string) => ({
  queryKey: rangeViewKey(ref, scope),
  queryFn: async ({
    signal,
    client = queryClient,
  }: { signal?: AbortSignal; client?: QueryClient } = {}): Promise<RangeViewPayload> => {
    if (signal?.aborted) throw new Error("view fetch stopped");
    const fetch = fetchRangeView(ref, scope);
    const fresh = await fetch;
    if (fresh === null) throw new Error(`not a fetched scope: ${scope}`);
    const cached = client.getQueryData<RangeViewPayload>(rangeViewKey(ref, scope));
    if (adopts(ref, cached, fresh)) return fresh;
    if (cached !== undefined) return cached;
    throw new SupersededAnswer();
  },
  staleTime: Infinity,
  retry: (failures: number, error: Error) =>
    (isOwnerChanged(error) ||
      error instanceof SupersededAnswer ||
      error instanceof DiscardedResponseError) &&
    failures < 5,
  retryDelay: (failures: number) => 250 * 2 ** failures,
  retryOnMount: false,
});

/**
 * Whether a view failed with nothing to show: its query's error state is the
 * record (a view that errors while it still holds data keeps showing it).
 */
export const rangeViewFailed = (client: QueryClient, ref: PrRefPayload, scope: string): boolean => {
  const state = client.getQueryState(rangeViewKey(ref, scope));
  return state?.status === "error" && state.data === undefined;
};

/**
 * `rangeViewFailed` for a component, read from the cache without an observer
 * (an observer would install its own `queryFn` on the shared view query; see
 * `lib/useCachedQuery.ts`).
 */
export const useRangeViewFailed = (ref: PrRefPayload | null, scope: string | null): boolean => {
  const view = useCachedQuery<RangeViewPayload>(
    ref !== null && scope !== null ? rangeViewKey(ref, scope) : ["range", "none"],
  );
  return view.isError && view.data === undefined;
};

/** Every view of `ref` the cache holds data for, by scope string. */
export const cachedRangeViews = (
  client: QueryClient,
  ref: PrRefPayload,
): Record<string, RangeViewPayload> => {
  const views: Record<string, RangeViewPayload> = {};
  for (const query of client.getQueryCache().findAll({ queryKey: rangeViewsKey(ref) })) {
    const scope = query.queryKey[2];
    const data = client.getQueryData<RangeViewPayload>(query.queryKey);
    if (typeof scope === "string" && data !== undefined) views[scope] = data;
  }
  return views;
};

/**
 * The session as readers see it: the server's payload plus its cached views,
 * with the review writes still pending applied on top (pending-optimism spec
 * §2) — composed on read and never stored, so a session refetch can't drop
 * a view and no write of the stored payload has to know what is pending.
 * Known revisions are the union across the PR: the server's set is
 * session-wide, and thread placement is per thread.
 */
export const composeSession = (
  session: SessionPayload | undefined,
  views: Record<string, RangeViewPayload>,
  pending: readonly PendingReview[] = NO_PENDING,
): SessionWithRanges | undefined => {
  if (!session) return undefined;
  const sinceRevs = new Set(session.sinceRevs);
  for (const view of Object.values(views))
    for (const rev of view.sinceRevs ?? []) sinceRevs.add(rev);
  const mergedRanges = { ...(session as SessionWithRanges).ranges, ...views };
  const composed = { ...session, ranges: mergedRanges, sinceRevs: [...sinceRevs] };
  return pending.length === 0 ? composed : applyPendingReview(composed, pending);
};

/** `ref`'s session as readers see it, from the cache: the stored payload, its cached views, and its pending review writes. */
export const cachedSession = (
  client: QueryClient,
  ref: PrRefPayload,
): SessionWithRanges | undefined =>
  composeSession(
    client.getQueryData<SessionPayload>(sessionKey(ref)),
    cachedRangeViews(client, ref),
    pendingFor(ref),
  );

/** `ref`'s session as the server has it: the stored payload and its cached views, without pending review writes. */
export const serverCachedSession = (
  client: QueryClient,
  ref: PrRefPayload,
): SessionWithRanges | undefined =>
  composeSession(
    client.getQueryData<SessionPayload>(sessionKey(ref)),
    cachedRangeViews(client, ref),
  );

export const invalidateMarks = (ref: PrRefPayload): void => {
  void queryClient.invalidateQueries({ queryKey: ["marks", prKey(ref)] });
};

/** A server session payload lands: adopted through `adopts` and views driven by needs. */
export const adoptServerSession = (
  client: QueryClient,
  ref: PrRefPayload,
  payload: SessionPayload,
  asOfGen?: number,
): void => {
  adoptMode(payload.mode, asOfGen);
  const cached = client.getQueryData<SessionPayload>(sessionKey(ref));
  if (adopts(ref, cached, payload)) {
    const { ranges: _ranges, ...plain } = payload as SessionWithRanges;
    client.setQueryData(sessionKey(ref), plain);
    void client.cancelQueries({ queryKey: ["range", prKey(ref)] });
    for (const query of client.getQueryCache().findAll({
      predicate: (q) => q.queryKey[0] === "range" && q.queryKey[1] === prKey(ref),
    })) {
      const scope = query.queryKey[2];
      if (typeof scope === "string") {
        if (client === queryClient) {
          need(ref, { kind: "range", scope }, "fresh");
        } else {
          void client.invalidateQueries({
            queryKey: rangeViewKey(ref, scope),
            refetchType: "none",
          });
        }
      }
    }
    // A moved view (head, base, a re-resolved scope) moves what search read.
    void client.invalidateQueries({ queryKey: ["search", prKey(ref)] });
    if (cached !== undefined) {
      toastNewCarryOver(ref, cached.summary.carryOver, payload.summary.carryOver);
    }
  }
  if (client === queryClient) {
    needAll(ref, "fresh");
  }
};

/** The session query's fetch. */
export const fetchSession = async (
  ref: PrRefPayload,
  _client: QueryClient = queryClient,
  _options: { views?: boolean } = {},
): Promise<SessionPayload> => {
  const gen = modeGen();
  const fresh = await api<SessionPayload>(`${prPath(ref)}/session`);
  adoptMode(fresh.mode, gen);
  return fresh;
};

/**
 * The cached views of `ref`, as a stable object that changes exactly when a
 * view's data does (a view lands, refetches, or is written).
 */
const NO_VIEWS: Record<string, RangeViewPayload> = {};

const useRangeViews = (ref: PrRefPayload | null): Record<string, RangeViewPayload> => {
  const client = useQueryClient();
  const last = useRef<Record<string, RangeViewPayload>>(NO_VIEWS);
  const subscribe = useCallback(
    (notify: () => void) =>
      client.getQueryCache().subscribe((event) => {
        const key = event.query.queryKey;
        if (ref !== null && key[0] === "range" && key[1] === prKey(ref)) notify();
      }),
    [client, ref],
  );
  // The same object until some view's data changes identity, so readers
  // memoized on the session re-run exactly when a view lands or moves.
  const read = useCallback(() => {
    if (ref === null) return NO_VIEWS;
    const views = cachedRangeViews(client, ref);
    const previous = last.current;
    const scopes = Object.keys(views);
    const same =
      scopes.length === Object.keys(previous).length &&
      scopes.every((scope) => views[scope] === previous[scope]);
    if (!same) last.current = views;
    return last.current;
  }, [client, ref]);
  return useSyncExternalStore(subscribe, read, read);
};

/**
 * `ref`'s session with its views, read from the cache without becoming the
 * session's observer (see `lib/useCachedQuery.ts`).
 */
export const useCachedSession = (ref: PrRefPayload | null): SessionWithRanges | undefined => {
  const { data: session } = useCachedQuery<SessionPayload>(
    ref ? sessionKey(ref) : ["session", "none"],
  );
  const views = useRangeViews(ref);
  const pending = usePendingReview(ref);
  // The same inputs give the same object, so readers memoized on it hold.
  // oxlint-disable-next-line @tanstack/query/no-unstable-deps -- `data` is the query cache's own stored reference (useCachedQuery reads it without an observer), unchanged until the payload is written
  return useMemo(() => composeSession(session, views, pending), [session, views, pending]);
};

/**
 * The session query. An answer a review write overtook keeps the cached
 * session (the write's own patch, or a newer adopted read) and invalidates
 * the query, so one fresh read follows once this one settles. Views refresh
 * beside every read (`fetchSession`).
 */
export const sessionQueryOptions = (ref: PrRefPayload) => ({
  queryKey: sessionKey(ref),
  // The server was letting the PR go when this read came: read it again,
  // which acquires it afresh, once the release has had a moment to finish.
  retry: (failures: number, error: Error) =>
    (isOwnerChanged(error) ||
      error instanceof SupersededAnswer ||
      error instanceof DiscardedResponseError) &&
    failures < 5,
  retryDelay: (failures: number) => 250 * 2 ** failures,
  queryFn: async ({
    client = queryClient,
  }: { client?: QueryClient } = {}): Promise<SessionPayload> => {
    const startToken = getUndoIntentToken();
    const fresh = await fetchSession(ref, client);
    const cached = client.getQueryData<SessionPayload>(sessionKey(ref));
    if (adopts(ref, cached, fresh)) {
      if (cached !== undefined) {
        const beforeCarry = cached.summary.carryOver;
        if (
          fresh.summary.carryOver !== null &&
          !sameCarryOver(beforeCarry, fresh.summary.carryOver)
        ) {
          handleNewCarryOver(ref, beforeCarry, fresh.summary.carryOver, startToken);
          needViews(ref, "fresh");
        }
        if (getUndoIntentToken() === startToken) {
          toastNewCarryOver(ref, beforeCarry, fresh.summary.carryOver);
        }
      }
      return fresh;
    }
    if (cached !== undefined) {
      return cached;
    }
    throw new SupersededAnswer();
  },
});

export const useSession = (): UseQueryResult<SessionWithRanges> => {
  const pr = useRoutedPr();
  const views = useRangeViews(pr);
  const pending = usePendingReview(pr);
  const select = useCallback(
    (session: SessionPayload): SessionWithRanges => composeSession(session, views, pending)!,
    [views, pending],
  );
  return useQuery({
    ...(pr
      ? sessionQueryOptions(pr)
      : {
          queryKey: ["session", "none"],
          queryFn: (): Promise<SessionPayload> => Promise.reject(new Error("no PR open")),
        }),
    enabled: pr !== null,
    select,
  });
};

/**
 * The PR's native review data: pending review, threads, conversation. A
 * failure surfaces as the query's error state — components must show it
 * rather than pretend the PR has no threads (an empty payload would hide a
 * real pending review, and submitting against it could split the review).
 * Big payloads stay in React Query's in-memory cache only; nothing here is
 * persisted client-side.
 */
export const useReview = (): UseQueryResult<ReviewPayload> => {
  const pr = useRoutedPr();
  return useQuery({
    queryKey: pr ? reviewKey(pr) : ["review", "none"],
    enabled: pr !== null,
    queryFn: () => fetchReview(pr!),
  });
};

/**
 * A `markdown()`-ready `resolveUrl`, aware of THIS PR's own confirmed actor
 * data (`useReview()` — no extra request, that data is already fetched for
 * any PR view). Every comment/PR-body render call site should pass this
 * rather than relying on `markdown()`'s own well-known-bots-only default —
 * see `lib/mentionLinks.ts`'s module doc for why the difference matters (a
 * real human/org account whose login collides with a well-known bot's).
 */
export const useMentionUrlResolver = (): ((login: string) => string) => {
  const review = useReview().data;
  const participantKinds = useMemo(() => buildParticipantKinds(review), [review]);
  return useCallback(
    (login: string) => resolveMentionUrl(login, participantKinds),
    [participantKinds],
  );
};

const subscribeBootHost = (callback: () => void): (() => void) =>
  queryClient.getQueryCache().subscribe((event) => {
    if (event.query.queryKey[0] === "boot") {
      callback();
    }
  });

const getBootHost = (): string =>
  queryClient.getQueryData<BootPayload>(["boot"])?.host ?? "github.com";

export const isGitHubDerivedQuery = (query: Query): boolean => {
  const first = query.queryKey[0];
  if (typeof first !== "string") return false;
  return (
    first !== "boot" &&
    first !== "connectivity" &&
    first !== "storage" &&
    first !== "auth" &&
    first !== "whitespace-mode"
  );
};

export const authKey = ["auth"] as const;

export const handleAccountRevisionChange = async (
  client: QueryClient = queryClient,
): Promise<void> => {
  await client.cancelQueries({ predicate: isGitHubDerivedQuery });
  client.removeQueries({ predicate: isGitHubDerivedQuery });
  resetTabIdentityAttempts();
  useUi.setState({ identities: {} });
  dropQueuedIntents();
  void client.invalidateQueries({ queryKey: ["boot"], refetchType: "all" });
  void client.invalidateQueries({ queryKey: authKey, refetchType: "all" });
};

onAccountRevisionChange(async () => {
  await handleAccountRevisionChange(queryClient);
});

/**
 * Resolves an image URL: absolute URLs pass through; relative URLs are resolved
 * to the PR-scoped raw blob endpoint.
 */
export const useImageUrlResolver = (): ((url: string) => string) => {
  const pr = useRoutedPr();
  const accountHost = useSyncExternalStore(subscribeBootHost, getBootHost, getBootHost);
  return useCallback(
    (url: string) => {
      const proxied = (() => {
        try {
          return assetProxyEntry(new URL(url), accountHost) !== null;
        } catch {
          return false;
        }
      })();
      if (proxied) return `/api/asset-proxy?url=${encodeURIComponent(url)}`;
      if (/^https?:\/\//i.test(url)) return url;
      if (!pr) return url;
      const cleanPath = url.replace(/^\.?\//, "");
      return `/api/pr/${pr.owner}/${pr.repo}/${String(pr.number)}/raw?path=${encodeURIComponent(cleanPath)}&rev=head`;
    },
    [pr, accountHost],
  );
};

/** Every purr-local note in the PR, resolved fresh against head/known commits. */
export const useNotes = (): UseQueryResult<NotesPayload> => {
  const pr = useRoutedPr();
  return useQuery({
    queryKey: pr ? notesKey(pr) : ["notes", "none"],
    enabled: pr !== null,
    queryFn: () => api<NotesPayload>(`${prPath(pr!)}/notes`),
  });
};

/**
 * Projected line-level coverage for the current scope.
 */
/* ------------------------------------------------ marks write registry */

// The marks cache of a scope is written by two parties: its GET and the
// review writes (optimism, then the merged answer). A GET that was out
// while the scope's coverage changed under it may carry coverage from
// before that change, so it must never land over it. The scope's
// generation therefore advances at every such point: when a marks batch
// for the scope registers and when it settles, and whenever a write made
// in ANY view invalidates the scope (a file check, an undo, a batch in
// another view whose lines this scope also shows). The GET compares.
// Invalidation alone is not enough: it cancels and restarts only a GET
// that has an observer; one running unobserved completes, lands, and
// marks the query fresh.

/**
 * The marks query for one scope.
 */
export const marksQueryOptions = (ref: PrRefPayload, scope: string) => {
  const normalizedScope = scope || "head";
  return {
    queryKey: marksKey(ref, normalizedScope),
    retry: (failures: number, error: Error) =>
      (isOwnerChanged(error) ||
        error instanceof SupersededAnswer ||
        error instanceof DiscardedResponseError) &&
      failures < 5,
    retryDelay: (failures: number) => 250 * 2 ** failures,
    queryFn: async ({
      client = queryClient,
    }: { client?: QueryClient } = {}): Promise<MarksPayload> => {
      const modeAtStart = modeGen();
      const fresh = await api<MarksPayload>(
        `${prPath(ref)}/marks${normalizedScope !== "head" ? `?scope=${encodeURIComponent(normalizedScope)}` : ""}`,
      );
      adoptMode(fresh.mode, modeAtStart);
      const cached = client.getQueryData<MarksPayload>(marksKey(ref, normalizedScope));
      if (adopts(ref, cached, fresh)) return fresh;
      if (cached !== undefined) {
        return cached;
      }
      throw new SupersededAnswer();
    },
  };
};

/** `scope`'s pending line writes, the same array while they are the same entries. */
const useLineWritesIn = (ref: PrRefPayload | null, scope: string): readonly PendingReview[] => {
  const pending = usePendingReview(ref);
  const last = useRef<readonly PendingReview[]>(NO_PENDING);
  const writes = lineWritesIn(pending, scope);
  const same =
    writes.length === last.current.length &&
    writes.every((entry, index) => entry === last.current[index]);
  if (!same) last.current = writes.length === 0 ? NO_PENDING : writes;
  return last.current;
};

/**
 * A scope's marks as the reviewer sees them: the stored payload (only what
 * the server said) with the scope's pending line writes composed on read
 * (pending-optimism spec §2.7). Memoized on the stored payload and the
 * scope's own line writes, so a check elsewhere re-renders nothing here.
 */
export const useMarks = (
  scope: string,
  options?: { enabled?: boolean },
): { data: MarksPayload | undefined } => {
  const pr = useRoutedPr();
  const normalizedScope = marksScopeOf(scope);
  const { data: stored } = useQuery({
    ...(pr
      ? marksQueryOptions(pr, normalizedScope)
      : {
          queryKey: ["marks", "none", normalizedScope],
          queryFn: (): Promise<MarksPayload> => Promise.reject(new Error("no PR open")),
        }),
    enabled: pr !== null && (options?.enabled ?? true),
  });
  const writes = useLineWritesIn(pr, normalizedScope);
  const data = useMemo(
    () => composeMarks(stored, normalizedScope, writes),
    [stored, normalizedScope, writes],
  );
  return { data };
};

/** A scope's marks as the reviewer sees them, read imperatively (the composition `useMarks` returns). */
export const composedMarks = (ref: PrRefPayload, scope: string): MarksPayload | undefined =>
  composeMarks(
    queryClient.getQueryData<MarksPayload>(marksKey(ref, marksScopeOf(scope))),
    scope,
    pendingFor(ref),
  );

/** How often the active PR's refresh-indicator status is re-polled. */
const STATUS_POLL_INTERVAL_MS = 30_000;

/**
 * The refresh-indicator poll: whether the ACTIVE PR's tab has changed
 * upstream since its session was last (re)built. Only the active tab polls
 * — an inactive tab's `enabled: false` query just sits stale until it is
 * switched to, at which point it refetches immediately.
 */
export const useStatus = (): UseQueryResult<PrStatusPayload> => {
  const pr = useRoutedPr();
  return useQuery({
    queryKey: pr ? statusKey(pr) : ["pr-status", "none"],
    enabled: pr !== null,
    refetchInterval: STATUS_POLL_INTERVAL_MS,
    // The interval pauses while the window is hidden, so coming back must
    // re-ask at once. Focus and mount refetches only fire for stale data, and
    // the client default (`Infinity`) never goes stale. The route reads the
    // poller's memory, so re-asking costs no GitHub call.
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: () => api<PrStatusPayload>(`${prPath(pr!)}/status`),
  });
};

/**
 * The header's CI-checks chip and reviewer strip: the poller-refreshed
 * rollup, on the same 30s poll cadence as `useStatus` — both ride the same
 * server-side poll loop (`src/poller.ts`), this is just a second client
 * query for the (differently shaped) data it also now tracks. `session.pr`
 * already seeds the same shape at session-build time (see `prInfo` in
 * `src/server.ts`), so callers should prefer this query's data once it has
 * landed and fall back to the session's for the very first paint.
 */
export const useChecks = (): UseQueryResult<PrChecksPayload> => {
  const pr = useRoutedPr();
  return useQuery({
    queryKey: pr ? checksKey(pr) : ["pr-checks", "none"],
    enabled: pr !== null,
    refetchInterval: STATUS_POLL_INTERVAL_MS,
    queryFn: () => api<PrChecksPayload>(`${prPath(pr!)}/checks`),
  });
};

/**
 * Line annotations published by completed CI check runs as evidence for a view
 * (design: docs/superpowers/specs/2026-09-23-check-annotations-design.md).
 * Keyed by PR and scope string. Enabled when the PR and session are loaded.
 * Data stays until invalidated.
 */
export const useCheckAnnotations = (
  scope: string = "head",
): UseQueryResult<CheckAnnotationsPayload> => {
  const pr = useRoutedPr();
  const session = useSession().data;
  const targetScope = scope || "head";
  const enabled = pr !== null && session !== undefined;

  return useQuery({
    queryKey: pr
      ? checkAnnotationsKey(pr, targetScope)
      : ["check-annotations", "none", targetScope],
    enabled,
    queryFn: () => fetchCheckAnnotations(pr!, targetScope),
  });
};

export const useDependencyChanges = (scope?: string): UseQueryResult<DependencyChangesPayload> => {
  const pr = useRoutedPr();
  const session = useSession().data;
  const show = useUi((state) => state.showDependencyInsights);
  const targetScope = scope || "head";
  const enabled = pr !== null && session !== undefined && show;

  return useQuery({
    queryKey:
      pr && session
        ? dependencyChangesKey(pr, targetScope, session.base, session.head)
        : ["dependency-changes", "none", targetScope, "", ""],
    enabled,
    queryFn: () => fetchDependencyChanges(pr!, targetScope),
  });
};

export const useDependencyInsight = (
  lookup: DependencyChangeItem["lookup"],
  previousLookup?: DependencyChangeItem["previousLookup"],
  options?: { enabled?: boolean },
): UseQueryResult<DependencyInsightPayload> => {
  const pr = useRoutedPr();
  const show = useUi((state) => state.showDependencyInsights);
  const enabled = pr !== null && lookup !== null && show && (options?.enabled ?? true);

  // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- insight is per dependency lookup, independent of the PR
  return useQuery({
    queryKey: lookup
      ? dependencyInsightKey(lookup, previousLookup)
      : ["dependency-insight", "none", "", "", "", "", "", "", ""],
    enabled,
    queryFn: () => fetchDependencyInsight(pr!, lookup!, previousLookup),
    retry: false,
    staleTime: 10 * 60 * 1000,
  });
};

export const DEPENDENCY_SCREEN_BATCH_SIZE = 100;

export const chunkDependencyScreenItems = (
  items: readonly DependencyChangeItem[],
): DependencyChangeItem[][] => {
  const lockfileItems = items.filter((i) => i.origin === "lockfile" && i.lookup !== null);
  const chunks: DependencyChangeItem[][] = [];
  for (let i = 0; i < lockfileItems.length; i += DEPENDENCY_SCREEN_BATCH_SIZE) {
    chunks.push(lockfileItems.slice(i, i + DEPENDENCY_SCREEN_BATCH_SIZE));
  }
  return chunks;
};

const serializeDependencyScreenLookup = (
  lookup?: DependencyChangeItem["lookup"],
  previousLookup?: DependencyChangeItem["previousLookup"],
): string => {
  if (!lookup) return "";
  return [
    "dependency-screen",
    lookup.ecosystem,
    lookup.name,
    lookup.version ?? "",
    lookup.range,
    lookup.pin ?? "",
    lookup.installScripts === null || lookup.installScripts === undefined
      ? ""
      : String(lookup.installScripts),
    previousLookup?.ecosystem ?? "",
    previousLookup?.name ?? "",
    previousLookup?.version ?? "",
    previousLookup?.range ?? "",
    previousLookup?.pin ?? "",
    previousLookup?.installScripts === null || previousLookup?.installScripts === undefined
      ? ""
      : String(previousLookup.installScripts),
  ].join("|");
};

export const dependencyScreenBatchKey = (
  pr: PrRefPayload | null | undefined,
  items: readonly DependencyChangeItem[],
) =>
  [
    "dependency-screens-batch",
    pr ? prKey(pr) : "none",
    items.map((item) => serializeDependencyScreenLookup(item.lookup, item.previousLookup)),
  ] as const;

export interface DependencyScreensResult {
  screenState: (item: DependencyChangeItem) => ScreenState;
}

const DEPENDENCY_SCREEN_STALE_TIME_MS = 10 * 60 * 1000;

const UNSCREENED_ITEM: ScreenState = { screen: null, pending: false, failed: false };

export const useDependencyScreens = (
  items: readonly DependencyChangeItem[] | undefined,
): DependencyScreensResult => {
  const pr = useRoutedPr();
  const show = useUi((state) => state.showDependencyInsights);
  const enabled = pr !== null && show;

  // Batches cover every lockfile item of the view in item order, so every
  // consumer of the same items builds the same query keys and React Query
  // runs each batch once; the screens come from the batch results, so a
  // consumer re-renders when they arrive.
  const batches = useMemo(() => (items ? chunkDependencyScreenItems(items) : []), [items]);

  /* oxlint-disable @tanstack/query/exhaustive-deps */
  const results = useQueries({
    queries: batches.map((batch) => ({
      queryKey: dependencyScreenBatchKey(pr, batch),
      enabled,
      queryFn: async () => {
        const request: DependencyScreenRequestItem[] = batch.map((item) => ({
          lookup: item.lookup!,
          previousLookup: item.previousLookup,
        }));
        return fetchDependencyScreenBatch(pr!, request);
      },
      retry: false,
      staleTime: DEPENDENCY_SCREEN_STALE_TIME_MS,
    })),
  });
  /* oxlint-enable @tanstack/query/exhaustive-deps */

  const resultsSig = results
    .map((r) => `${r.status}:${r.fetchStatus}:${r.dataUpdatedAt}`)
    .join(",");

  const itemStates = useMemo(() => {
    const map = new Map<string, ScreenState>();
    batches.forEach((batch, b) => {
      const res = results[b];
      const hasData = res?.data !== undefined;
      const pending = !hasData && res?.fetchStatus === "fetching";
      // The latest request failed: a screen it could not refresh is kept for its
      // signals but no longer vouches for "no findings".
      const failed = Boolean(res?.isError);
      batch.forEach((item, i) => {
        const screen = res?.data?.screens[i] ?? null;
        map.set(item.id, { screen, pending, failed });
      });
    });
    return map;
    // oxlint-disable-next-line @tanstack/query/no-unstable-deps, react-hooks/exhaustive-deps
  }, [batches, resultsSig]);

  const screenState = useCallback(
    (item: DependencyChangeItem): ScreenState => itemStates.get(item.id) ?? UNSCREENED_ITEM,
    [itemStates],
  );

  return { screenState };
};

/**
 * Retries an insight request, bypassing the server's negative cache.
 */
export const retryDependencyInsight = (
  ref: PrRefPayload,
  lookup: NonNullable<DependencyChangeItem["lookup"]>,
  previousLookup?: DependencyChangeItem["previousLookup"],
): Promise<DependencyInsightPayload> =>
  // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- insight is per dependency lookup, independent of the PR
  queryClient.fetchQuery({
    queryKey: dependencyInsightKey(lookup, previousLookup),
    queryFn: () => fetchDependencyInsight(ref, lookup, previousLookup, true),
    staleTime: 0,
  });

/**
 * CI checks rollups per commit for the PR (GET <pr>/commit-checks).
 * Refetches on check-annotations-updated events.
 */
export const useCommitChecks = (): UseQueryResult<CommitChecksPayload> => {
  const pr = useRoutedPr();
  return useQuery({
    queryKey: pr ? commitChecksKey(pr) : ["commit-checks", "none"],
    enabled: pr !== null,
    queryFn: () => fetchCommitChecks(pr!),
    staleTime: Infinity,
  });
};

/**
 * The merge box's own read (§4.1). Deliberately NOT on the 30s cadence the two
 * queries above share: it costs a real GraphQL call, so it fires on demand only —
 * when the Conversation pane is open — and again when `MergeBox` invalidates it
 * (a `useStatus` `updatedAt` change, or purr's own merge landing).
 *
 * `enabled` gates only on a routed PR and the pane being open. The design's own
 * outline says "and the PR is `OPEN`"; that was one call too frugal — the payload
 * IS the box for every state, including the merged one (which head branch, whether
 * it still exists, which repo), so gating it on OPEN left a merged or closed PR
 * with nothing to render at all rather than GitHub's post-merge state. See
 * `MergeBox`'s own lifecycle override for the instant flip that does not wait on
 * this refetch.
 *
 * `staleTime: 0` because the whole payload is a claim about GitHub's state RIGHT
 * NOW: serving a cached one would hand the user a head pin for a head that has
 * moved, which is the failure §3.3 exists to prevent.
 */
export const useMergeBox = ({ open }: { open: boolean }): UseQueryResult<MergeReadPayload> => {
  const pr = useRoutedPr();
  const query = useQuery({
    queryKey: pr ? mergeBoxKey(pr) : ["pr-merge", "none"],
    enabled: pr !== null && open,
    staleTime: 0,
    // One refusal is not a reason to hammer a GraphQL endpoint; the box shows the
    // error and the user's own refresh (or the next `updatedAt` change) retries.
    retry: false,
    queryFn: () => api<MergeReadPayload>(`${prPath(pr!)}/merge`),
  });
  // Every operation the read carries goes through the one settle path (§4.5).
  useEffect(() => {
    for (const operation of query.data?.operations ?? []) settleMergeOperation(operation);
  }, [query.data]);
  return query;
};

export const mergeOperationsKey = (pr: PrRefPayload) => ["pr-merge-operations", prKey(pr)] as const;

/**
 * Persisted merge operations for a PR without a built session (standalone view in loading/error views).
 * Only reads the server's local merge operation store — zero GitHub calls.
 */
export const useMergeOperations = ({
  open = true,
}: { open?: boolean } = {}): UseQueryResult<MergeOperationsPayload> => {
  const pr = useRoutedPr();
  const query = useQuery({
    queryKey: pr ? mergeOperationsKey(pr) : ["pr-merge-operations", "none"],
    enabled: pr !== null && open,
    staleTime: 0,
    retry: false,
    queryFn: () => api<MergeOperationsPayload>(`${prPath(pr!)}/merge/operations`),
  });
  useEffect(() => {
    for (const operation of query.data?.operations ?? []) settleMergeOperation(operation);
  }, [query.data]);
  return query;
};

/** Sorted so the key is stable regardless of tab strip order — exported so
 * tests can seed the exact cache entry `useActivity` reads/writes. */
export const activityKey = (tabs: readonly PrRefPayload[]) =>
  ["activity", tabs.map(prKey).toSorted().join(",")] as const;

/**
 * The tab indicator's aggregated feed: every OPEN tab's activity in one
 * request, keyed by the same `owner/repo#number` string `prTabKey` (store.ts)
 * computes — so a response entry is looked up by that same key, no
 * re-parsing needed. Polls regardless of which tab is active (this is what
 * lets an INACTIVE tab's dot appear at all), on the same 30s cadence as
 * `useStatus`/`useChecks`, plus an immediate refetch on window focus — the
 * moment a user comes back is exactly when a stale feed is most worth
 * refreshing. `enabled` only when there's at least one tab open.
 */
export const useActivity = (
  tabs: readonly PrRefPayload[],
  active?: PrRefPayload | null,
  visible?: boolean,
): UseQueryResult<Record<string, PrActivityPayload>> => {
  const client = useQueryClient();
  const keys = tabs.map(prKey);
  const activeKey = active ? prKey(active) : null;
  const activeRef = useRef(active);
  activeRef.current = active;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;

  // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- shared activity cache key intentionally omits active/visibility parameters
  const query = useQuery({
    queryKey: activityKey(tabs),
    enabled: keys.length > 0,
    refetchInterval: STATUS_POLL_INTERVAL_MS,
    // Focus only refetches stale data; the client default (`Infinity`) would
    // never be. Same poller-memory read as `useStatus`, so re-asking is free.
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: ({ signal }) => {
      const isVisible = visibleRef.current;
      const currentActive = activeRef.current;
      let url = `/api/activity?prs=${encodeURIComponent(keys.join(","))}`;
      if (isVisible !== false && isVisible !== undefined) {
        const param = currentActive ? encodeURIComponent(prKey(currentActive)) : "";
        url += `&active=${param}`;
      }
      return api<Record<string, PrActivityPayload>>(url, { signal });
    },
  });

  const { refetch } = query;
  const isFirstRender = useRef(true);
  const prevTrigger = useRef({ activeKey, visible });

  useEffect(() => {
    if (isFirstRender.current) {
      isFirstRender.current = false;
      return;
    }
    if (prevTrigger.current.activeKey !== activeKey || prevTrigger.current.visible !== visible) {
      prevTrigger.current = { activeKey, visible };
      if (keys.length > 0) {
        void (async () => {
          await client.cancelQueries({ queryKey: activityKey(tabs) });
          void refetch({ cancelRefetch: true });
        })();
      }
    }
  }, [activeKey, visible, keys.length, refetch, client, tabs]);

  return query;
};

/* ------------------------------------------------------------ tab identity */

/**
 * Which tabs have already had an identity call made FOR them this page session
 * — a module-level latch, like the finder's own, because it is a fact about the
 * page's history rather than any component's state (`PrTabs` remounts on every
 * route change and must not re-ask). Cleared by `resetTabIdentityAttempts`.
 */
const attemptedIdentities = new Set<string>();

/**
 * The keys whose last attempt did NOT come back `ok` — an offline/rate-limited/
 * budget-refused/errored answer, or a transport failure. They stay in
 * `attemptedIdentities` (so a third tab opening while GitHub is down cannot
 * re-ask for the first two, which is how an offline strip storms), and this is
 * what the ONE reconnect retry re-arms. Deliberately not "tabs with no
 * identity": an offline answer can still carry a saved TITLE, and a
 * title-only snapshot is exactly the thing that most deserves the retry.
 */
const unresolvedIdentities = new Set<string>();

/**
 * How long after a failed attempt the next connectivity edge may re-ask, by
 * consecutive-failure count. One retry per PAGE SESSION was the first version of
 * this rule and it was wrong in the way that matters most: two consecutive
 * non-`ok` answers (a slow GitHub, a token that needed refreshing) left a tab at
 * tier 0 — a bare `purr#7` — for the rest of the page session even after GitHub
 * came back, which is the user's original complaint in miniature.
 *
 * So: one retry per FAILURE, gated by a backoff, which is what keeps a flapping
 * link from storming. A success clears it. The last entry is the cap, so an
 * hour-long outage costs one request every ten minutes at worst, and only when
 * the connection actually transitions.
 */
const IDENTITY_RETRY_BACKOFF_MS = [30_000, 120_000, 600_000];

/** Consecutive non-`ok` outcomes; indexes `IDENTITY_RETRY_BACKOFF_MS`. */
let identityFailures = 0;
/** Wall-clock ms before which a connectivity edge must NOT re-ask. */
let identityRetryNotBefore = 0;
/** Read through a variable so a test can pin it — see `resetTabIdentityAttempts`. */
let identityClock: () => number = Date.now;

/** Test-only: forget which tabs have been asked about (and the retry backoff),
 * so each test starts from a real first boot — called by `resetUi` in
 * test/fixtures.tsx. `clock` pins the backoff's own clock for a test that needs
 * to step over it without waiting; omitted, it is `Date.now`. */
export const resetTabIdentityAttempts = (clock?: () => number): void => {
  attemptedIdentities.clear();
  unresolvedIdentities.clear();
  identityFailures = 0;
  identityRetryNotBefore = 0;
  identityClock = clock ?? Date.now;
};

/**
 * The most keys ONE identity request may name — the server's own `MAX_PR_KEYS`
 * cap, mirrored here so a strip larger than that is CHUNKED rather than
 * silently truncated by the route (which drops the overflow, and the client
 * would then mark every key attempted and never ask about the dropped ones
 * again). Chunks are sequential, not parallel: the in-flight pin below is what
 * sequences them, so the budget still sees one reservation at a time.
 */
export const MAX_IDENTITY_KEYS_PER_REQUEST = 64;

/** Keyed by the `?prs=` string the request would carry — sorted, so the key is
 * stable regardless of strip order. Exported so a test can seed or inspect the
 * exact cache entry the hook reads. */
export const identityQueryKey = (requested: string) => ["pr-identity", requested] as const;

/** The `?prs=` value for a set of tab keys: sorted and comma-joined. */
export const identityRequestParam = (keys: readonly string[]): string => keys.toSorted().join(",");

/**
 * The tab strip's boot batch (design §5): ONE `GET /api/prs/identity` for every
 * open tab that has not been asked about yet this page session, at most once per
 * tab — plus, for the tabs whose answer was not `ok`, one retry per failure when
 * GitHub comes back, rate-limited by `IDENTITY_RETRY_BACKOFF_MS`. A strip larger
 * than the route's `MAX_PR_KEYS` cap is chunked (sequentially) rather than
 * silently truncated.
 *
 * Why every restored tab is "wanted" at the first render even when it HAS a
 * snapshot: that snapshot is from the last launch, hours old, and one call
 * refreshes all of them. That is the whole reason the call is batched.
 *
 * What deliberately never happens here: a periodic poll (a never-activated
 * tab's identity is confirmed once per page session, and that is the trade §11
 * accepts), a retry storm (`retry: false`, and the shared `queryClient` never
 * refetches on its own — `staleTime: Infinity`, no focus/reconnect refetch), a
 * fetch on hover or focus, and any PR-SCOPED request whatsoever: this route is
 * not PR-scoped, so it can never start a session or a clone. It is therefore
 * also not gated on `routeSettled` — there is nothing here for `purr <pr>` to
 * override.
 */
export const useTabIdentities = (tabs: readonly PrRefPayload[]): void => {
  const client = useQueryClient();
  // Cache-only through `useCachedQuery`, which registers NO observer: the
  // offline indicator's own `useConnectivity` keeps this key fresh, this hook
  // must not add a request of its own just to learn whether it may make one,
  // and — the part that cost a real bug — a cache-only OBSERVER would install
  // its own `queryFn` onto the shared connectivity query on every re-render of
  // the strip. See `lib/useCachedQuery.ts`'s header.
  const online = useCachedQuery<ConnectivityPayload>(connectivityKey).data?.online;
  const [, recompute] = useState(0);

  /**
   * The key set of the request currently in flight, if any. It PINS the query
   * key for as long as that request lasts, which is what makes a tab opened
   * mid-flight wait for the answer instead of widening the query key —
   * abandoning the in-flight query (whose result would then land under a key
   * nothing reads) and re-asking for the tabs already being asked about.
   */
  const inFlight = useRef<string | null>(null);
  const wantedKeys = tabs.map(prKey).filter((key) => !attemptedIdentities.has(key));
  // Chunked at the route's own cap: past it the server DROPS the overflow, and
  // the tabs it dropped would be marked attempted having never been asked. The
  // remainder is picked up by the render after this request settles.
  const chunk = wantedKeys.slice(0, MAX_IDENTITY_KEYS_PER_REQUEST);
  const requested = inFlight.current ?? identityRequestParam(chunk);
  const query = useQuery({
    queryKey: identityQueryKey(requested),
    enabled: requested !== "",
    retry: false,
    queryFn: () =>
      api<PrIdentitiesPayload>(`/api/prs/identity?prs=${encodeURIComponent(requested)}`),
  });

  const fetching = query.fetchStatus === "fetching";
  useEffect(() => {
    if (fetching) inFlight.current = requested;
  }, [fetching, requested]);

  // On SETTLE — success or failure alike — every key in the request is marked
  // attempted (an unbounded re-ask is how an offline strip storms), and whatever
  // came back is merged in with the server's own `asOf` (`upsertTabIdentity`
  // keeps a fresher session's fields; §2.1). A non-`ok` outcome ALSO records
  // those keys as unresolved, which is what the one reconnect retry re-arms —
  // being asked about and being answered are different facts.
  const settled = query.isSuccess || query.isError;
  const identities = query.data?.identities;
  // `remote?.` and not `remote.`: the type says the field is always there, but
  // this is a WIRE payload — a truncated body, an older server, or a test stub
  // answering `{}` must not throw out of a render (it did, before this round).
  const remoteStatus: string | undefined = query.data?.remote?.status;
  useEffect(() => {
    if (!settled) return;
    const answered = remoteStatus === "ok";
    for (const key of requested.split(",")) {
      if (!key) continue;
      attemptedIdentities.add(key);
      if (answered) unresolvedIdentities.delete(key);
      else unresolvedIdentities.add(key);
    }
    if (answered) {
      // A real answer clears the backoff outright: the NEXT failure, whenever it
      // comes, gets the full 30s-first ladder rather than inheriting a penalty
      // from an outage that is over.
      identityFailures = 0;
      identityRetryNotBefore = 0;
    } else {
      const step = Math.min(identityFailures, IDENTITY_RETRY_BACKOFF_MS.length - 1);
      identityFailures += 1;
      identityRetryNotBefore = identityClock() + (IDENTITY_RETRY_BACKOFF_MS[step] ?? 0);
    }
    for (const [key, identity] of Object.entries(identities ?? {})) {
      const ref = parsePrRefKey(key);
      if (ref) upsertTabIdentity(ref, identity);
    }
    if (inFlight.current === null) return;
    inFlight.current = null;
    // None of these latches is React state, so this is what lets the render
    // after a settle notice them (the next chunk, or a newcomer tab).
    recompute((count) => count + 1);
  }, [settled, requested, identities, remoteStatus]);

  // GitHub coming back re-asks the tabs whose last answer was not `ok` — once
  // per failure, and never sooner than the backoff allows, so a flapping link
  // costs one request per backoff window rather than one per flap.
  const wasOnline = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    const before = wasOnline.current;
    wasOnline.current = online;
    if (before !== false || online !== true) return;
    if (identityClock() < identityRetryNotBefore) return;
    let forgotten = false;
    for (const tab of tabs) {
      const key = prKey(tab);
      if (!unresolvedIdentities.has(key)) continue;
      attemptedIdentities.delete(key);
      unresolvedIdentities.delete(key);
      forgotten = true;
    }
    if (!forgotten) return;
    // Drop the cached ANSWERS too, or the retry is a no-op: a 200 carrying
    // `remote.status: "offline"` is a cache HIT under the same key set, and
    // `staleTime: Infinity` means the re-armed request would never leave. Every
    // entry under this prefix is stale by definition the moment we decide to
    // retry, and nothing else reads them.
    client.removeQueries({ queryKey: ["pr-identity"] });
    // The latches are module state, so nothing re-renders off them — this is
    // what makes the newly-wanted set reach the query above.
    recompute((count) => count + 1);
  }, [online, tabs, client]);
};

/**
 * Forgets `keys` in the identity page-session latches and evicts every
 * `["pr-identity", …]` cache entry, so `useTabIdentities`'s NEXT render
 * batches a fresh request that includes them (design §2.2's two stack
 * triggers). The eviction is broad (every identity query, not just
 * `keys`'s own) — same reasoning as the reconnect retry above: with
 * `staleTime: Infinity`, a narrower removal would leave a stale cached
 * answer served forever under some other key set that also names one of
 * `keys`.
 */
export const refreshIdentities = (client: QueryClient, keys: readonly string[]): void => {
  if (keys.length === 0) return;
  for (const key of keys) {
    attemptedIdentities.delete(key);
    unresolvedIdentities.delete(key);
  }
  client.removeQueries({ queryKey: ["pr-identity"] });
};

/**
 * §2.2's two stack refresh triggers, both funneled through `refreshIdentities`:
 * (1) the active tab's session lands a fresh build — every OPEN sibling in
 * ITS stack is re-asked; (2) any tracked tab's activity feed reports a
 * `state` or `commits` event — the whole stack that tab belongs to is
 * re-asked. Both read their source CACHE-ONLY (`useCachedQuery`, no
 * observer of its own): the session is `useSession`'s to own and the
 * activity feed is `useActivity`'s, both already running in
 * `SessionTelemetry`. This hook only reacts to values already in the
 * shared cache; it never fetches anything itself.
 */
export const useStackIdentityRefresh = (): void => {
  const client = useQueryClient();
  const tabs = useUi((state) => state.tabs);
  const identities = useUi((state) => state.identities);
  const pr = useUi((state) => state.pr);

  const sessionUpdatedAt = useCachedQuery<SessionPayload>(
    pr ? sessionKey(pr) : (["session", "none"] as const),
  ).dataUpdatedAt;
  // Keyed by the active PR's own key, NOT a single shared scalar: switching
  // the active tab from stacked PR A to stacked PR B must compare B's
  // `dataUpdatedAt` against B's OWN last-seen watermark (bootstrapping it on
  // first sight), never against whatever A's session happened to leave
  // behind — a bare `useRef(0)` either fires spuriously on a mere tab switch
  // (B's first timestamp exceeds A's leftover one) or swallows a real
  // rebuild of B (B's first timestamp is smaller than A's).
  const lastSession = useRef(new Map<string, number>());
  useEffect(() => {
    if (!pr || sessionUpdatedAt <= 0) return;
    const key = prTabKey(pr);
    const previous = lastSession.current.get(key);
    if (previous === undefined) {
      lastSession.current.set(key, sessionUpdatedAt);
      return;
    }
    if (sessionUpdatedAt <= previous) return;
    lastSession.current.set(key, sessionUpdatedAt);
    const stack = identities[key]?.stack;
    if (!stack) return;
    const groupKey = stackGroupKey(pr, stack.number);
    refreshIdentities(client, stackMembers(tabs, identities, groupKey).map(prTabKey));
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- `tabs`/`identities` are read at trigger time, not tracked for re-firing; only `pr`/`sessionUpdatedAt` should re-run this effect
  }, [pr, sessionUpdatedAt, client]);

  const activity = useCachedQuery<Record<string, PrActivityPayload>>(activityKey(tabs)).data;
  const cursor = useRef(new Map<string, string>());
  useEffect(() => {
    if (!activity) return;
    const groupsToRefresh = new Set<string>();
    for (const tab of tabs) {
      const key = prTabKey(tab);
      const payload = activity[key];
      if (!payload) continue;
      const seen = cursor.current.get(key);
      // A cursor of "" (rather than leaving the key unset) is the bootstrap
      // baseline for a tab that starts quiet (`events: []`): every real ISO
      // timestamp sorts after "", so its first genuine event is still seen as
      // new. Leaving `newest` (and so the cursor) unset for an empty event
      // list would instead make that later first event look like the
      // bootstrap sighting itself, and the trigger would never fire for a
      // tab that had nothing queued when this hook first mounted.
      const newest = payload.events[0]?.at ?? "";
      if (seen !== undefined) {
        const stack = identities[key]?.stack;
        if (stack) {
          const relevant = payload.events.some(
            // A lower layer entering or leaving the queue moves the layers
            // above it too (async-merge §3.10).
            (event) =>
              (event.type === "state" || event.type === "commits" || event.type === "queue") &&
              event.at > seen,
          );
          if (relevant) groupsToRefresh.add(stackGroupKey(tab, stack.number));
        }
      }
      cursor.current.set(key, newest);
    }
    if (groupsToRefresh.size === 0) return;
    const keys = new Set<string>();
    for (const groupKey of groupsToRefresh) {
      for (const member of stackMembers(tabs, identities, groupKey)) keys.add(prTabKey(member));
    }
    refreshIdentities(client, [...keys]);
  }, [activity, tabs, identities, client]);
};

/** A stable-ARITY signature of a `useQueries` result array's `data`, safe to
 * drop into a `useMemo`/`useEffect` dependency array in place of a
 * variable-length spread (`...results.map(...)`) — spreading changes the
 * dependency ARRAY's own length whenever the underlying list's length changes
 * (a tab opened or closed), which is exactly the "The final argument passed to
 * useMemo changed size between renders" React dev-mode error
 * `useStripViewerLogin` and `useOpenTabCourtVerdicts` were both tripping on
 * every open/close. Joining each entry's `dataUpdatedAt` (react-query bumps it
 * on every `data` change, including a direct `setQueryData`) into ONE string is
 * always exactly one dependency-array slot, however many entries there are. */
const dataSignature = (results: readonly { dataUpdatedAt: number }[]): string =>
  results.map((result) => result.dataUpdatedAt).join(",");

/**
 * Every open tab whose session is ALREADY in the cache writes its own identity
 * snapshot (design §5's "a session lands or refreshes" row) — the richest
 * source purr has, and free: `useCachedQueries` reads the cache without
 * observing it, so this never fetches anything and never touches another
 * observer's options; it only reads what `useSession` already put there while
 * that tab was active. The merge is newest-wins and no-ops by reference, so a
 * tab whose snapshot already says the same thing costs nothing.
 */
export const useSessionIdentities = (tabs: readonly PrRefPayload[]): void => {
  const results = useCachedQueries<SessionPayload>(tabs.map(sessionKey));
  const signature = dataSignature(results);
  useEffect(() => {
    tabs.forEach((ref, index) => {
      const result = results[index];
      if (!result?.data || result.dataUpdatedAt <= 0) return;
      upsertTabIdentity(ref, identityFromSession(result.data, result.dataUpdatedAt));
    });
    // `results` is a fresh array every render; its own data is what matters —
    // `signature` (every entry's `dataUpdatedAt`, joined) is that, in one
    // stable dependency slot. Same convention as `useStripViewerLogin` below.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, signature]);
};

/**
 * The tab strip's shared `viewerLogin` (tab-tooltip-card layer): the
 * active tab's own session if it has one, else the first cached session
 * (in strip order) that does, else null. Cache-only over EVERY open tab
 * (`useCachedQueries` — no observer, so no fetch of its own AND no chance of
 * capturing the shared session query's `queryFn`). Exists because the tab card's viewer-relative wording
 * (the review pill's "you", the court's "your court") needs a login for
 * an INACTIVE tab too, and `session.viewerLogin` is the same login for
 * every PR the same `gh` session covers — reading only the active tab's
 * (the pre-card code's own choice) is why an inactive tab's dot ignored
 * `review-requested` before this layer.
 */
export const useStripViewerLogin = (
  tabs: readonly PrRefPayload[],
  activeKey: string | null,
): string | null => {
  const results = useCachedQueries<SessionPayload>(tabs.map(sessionKey));
  return useMemo(() => {
    let firstLogin: string | null = null;
    let activeLogin: string | null = null;
    tabs.forEach((ref, index) => {
      const login = results[index]?.data?.viewerLogin ?? null;
      if (login === null) return;
      if (firstLogin === null) firstLogin = login;
      if (activeKey !== null && prKey(ref) === activeKey) activeLogin = login;
    });
    return activeLogin ?? firstLogin;
    // `results` is a fresh array every render; its own data is what matters,
    // same convention as `useLineMaps`/`useOpenTabCourtVerdicts` above.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [tabs, activeKey, dataSignature(results)]);
};

/**
 * How often GitHub-connectivity is re-checked. Deliberately lighter-weight
 * and more frequent than the 30s per-PR status poll: the endpoint reads
 * in-memory state (no gh call), and the offline indicator plus the
 * post-reconnect sync snackbars should react within a beat, not half a
 * minute. `navigator.onLine` events additionally force an immediate refetch
 * (see `OfflineIndicator`).
 */
const CONNECTIVITY_POLL_INTERVAL_MS = 10_000;

export const connectivityKey = ["connectivity"] as const;

/**
 * Every query family whose CONTENT depends on GitHub being reachable, and which
 * therefore has to be re-asked the moment purr reconnects.
 *
 * Reconnect used to invalidate `["review"]` alone. Everything else kept the
 * answer it got while offline — and `pr-search` and `pr-browse` hold theirs for a
 * 60s `staleTime`, so the landing went on reporting "Offline — showing what purr
 * already has" for the best part of a minute after `/api/connectivity` said
 * online, with no way to force a refresh.
 *
 * Deliberately NOT here: `session` (rebuilding one is expensive and the diff it
 * holds does not go stale from a reconnect — `POST refresh` is the explicit path),
 * `diff`/`blame`/`linemap` (content-addressed by blob, so an offline answer is
 * still correct), and `boot` (a launch fact, not a GitHub read).
 */
export const CONNECTIVITY_DEPENDENT_KEYS = [
  ["review"],
  ["notes"],
  ["pr-status"],
  ["pr-checks"],
  // A failed annotations read has no other way back: its key only moves when a
  // check completes, so without this a transient error sticks.
  ["check-annotations"],
  ["activity"],
  ["pr-search"],
  ["pr-browse"],
  ["recent-prs"],
] as const;

/** Whether `gh` can reach GitHub, plus the offline outbox's sync state. */
export const useConnectivity = (): UseQueryResult<ConnectivityPayload> =>
  useQuery({
    queryKey: connectivityKey,
    refetchInterval: CONNECTIVITY_POLL_INTERVAL_MS,
    queryFn: () => api<ConnectivityPayload>("/api/connectivity"),
  });

/** The diff for one file — each split panel queries its own `path`. */
export const useDiff = (path: string | null): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const context = useUi(effectiveContext);
  const booted = useUi((state) => state.booted);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  return useQuery({
    ...(pr !== null && path !== null
      ? diffQueryOptions(pr, scope, path, context, hideWhitespace)
      : {
          queryKey: ["diff", "none", scope, path, context, hideWhitespace],
          queryFn: (): Promise<DiffResponse> => Promise.reject(new Error("no file open")),
        }),
    enabled: pr !== null && booted && path !== null,
    placeholderData: keepPreviousData,
  });
};

/**
 * One file's diff query: its key and fetcher, shared by `useDiff` and review
 * navigation (which reads and fills the same cache without opening the file).
 * `hideWhitespace` in the key keeps the two variants cached separately, so
 * toggling never evicts or refetches the other one. It lands at once, even in
 * place of rows on screen: they render plain until the new blobs'
 * highlighting arrives, which the diff never waits for.
 */
export const diffQueryOptions = (
  pr: PrRefPayload,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
): { queryKey: readonly unknown[]; queryFn: () => Promise<DiffResponse> } => ({
  queryKey: ["diff", prKey(pr), scope, path, context, hideWhitespace],
  queryFn: (): Promise<DiffResponse> =>
    api<DiffResponse>(diffUrl(pr, scope, path, context, hideWhitespace)),
});

/** GET …/diff for one file of `scope`, or for all of them when `path` is null. */
const diffUrl = (
  pr: PrRefPayload,
  scope: string,
  path: string | null,
  context: number,
  hideWhitespace: boolean,
): string => {
  const params = new URLSearchParams({ context: String(context) });
  if (path !== null) params.set("path", path);
  if (scope !== "head") params.set("commit", scope);
  if (hideWhitespace) params.set("ws", "hide");
  return `${prPath(pr)}/diff?${params}`;
};

export const canonicalScope = (raw: string | null | undefined): string => {
  const parsed = parseScope(raw);
  return parsed ? formatScope(parsed) : raw || HEAD_SCOPE;
};

export const movesKey = (ref: PrRefPayload, scope: string, _base?: string, _head?: string) =>
  ["moves", prKey(ref), canonicalScope(scope)] as const;

/**
 * Detected code moves across the current review scope.
 * Keyed by PR and canonical scope string so that query key identity is stable,
 * distinct per scope, and avoids client-side revision resolution.
 */
export const useMoves = (options: { enabled?: boolean } = {}): UseQueryResult<MovesResponse> => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const booted = useUi((state) => state.booted);
  const isEnabled = (options.enabled ?? true) && pr !== null && booted;
  return useQuery({
    queryKey: pr ? movesKey(pr, scope) : ["moves", "none"],
    enabled: isEnabled,
    // Deliberately NO placeholderData: keepPreviousData so stale-scope data never decorates current rows.
    queryFn: async () => {
      const params = new URLSearchParams();
      const parsed = parseScope(scope);
      if (parsed && parsed.kind !== "head") {
        params.set("commit", formatScope(parsed));
      } else if (scope && scope !== "head") {
        params.set("commit", scope);
      }
      const query = params.toString();
      const scopeKey = canonicalScope(scope);
      const seq = nextMovesRequestSeq(scopeKey);
      const res = await api<MovesResponse>(`${prPath(pr!)}/moves${query ? `?${query}` : ""}`);
      return tagMovesResponse(res, seq);
    },
  });
};

export const moveComparisonKey = (
  ref: PrRefPayload,
  id: string,
  scope: string,
  base: string,
  head: string,
) => ["move-compare", prKey(ref), id, scope, base, head] as const;

/**
 * On-demand comparison details for one detected code move.
 * Validates expected revisions against current scope.
 */
export const useMoveComparison = (
  id: string | null,
  expectedBase?: string,
  expectedHead?: string,
): UseQueryResult<MoveComparisonResponse> => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const booted = useUi((state) => state.booted);
  const base = expectedBase && expectedBase.length > 0 ? expectedBase : undefined;
  const head = expectedHead && expectedHead.length > 0 ? expectedHead : undefined;
  return useQuery({
    queryKey:
      pr && id && base && head
        ? moveComparisonKey(pr, id, scope, base, head)
        : ["move-compare", "none"],
    enabled: pr !== null && booted && Boolean(id && base && head),
    queryFn: () => {
      const params = new URLSearchParams({
        id: id!,
        base: base!,
        head: head!,
      });
      if (scope !== "head") params.set("commit", scope);
      return api<MoveComparisonResponse>(`${prPath(pr!)}/moves/compare?${params}`);
    },
  });
};

export const movedSinceReviewKey = (ref: PrRefPayload) =>
  ["moves-since-review", prKey(ref)] as const;

export const invalidateMovedSinceReview = (ref: PrRefPayload): void => {
  void queryClient.invalidateQueries({ queryKey: movedSinceReviewKey(ref) });
};

/**
 * Witnesses of code reviewed at an earlier push that has since moved.
 */
export const useMovedSinceReview = (
  ref?: PrRefPayload | null,
  options: { enabled?: boolean } = {},
): UseQueryResult<MovedSinceReviewPayload> => {
  const currentPr = useUi((state) => state.pr);
  const pr = ref !== undefined ? ref : currentPr;
  const booted = useUi((state) => state.booted);
  const isEnabled = (options.enabled ?? true) && pr !== null && booted;
  return useQuery({
    queryKey: pr ? movedSinceReviewKey(pr) : ["moves-since-review", "none"],
    enabled: isEnabled,
    queryFn: () => {
      return api<MovedSinceReviewPayload>(`${prPath(pr!)}/moves/since-review`);
    },
  });
};

export const movedSinceReviewComparisonKey = (ref: PrRefPayload, id: string) =>
  ["move-since-review-compare", prKey(ref), id] as const;

/**
 * Placement comparison for a moved-since-review witness.
 */
export const useMovedSinceReviewComparison = (
  id: string | null,
): UseQueryResult<MoveComparisonResponse> => {
  const pr = useUi((state) => state.pr);
  const booted = useUi((state) => state.booted);
  return useQuery({
    queryKey:
      pr && id ? movedSinceReviewComparisonKey(pr, id) : ["move-since-review-compare", "none"],
    enabled: pr !== null && booted && Boolean(id),
    retry: false,
    queryFn: () => {
      const params = new URLSearchParams({ id: id! });
      return api<MoveComparisonResponse>(`${prPath(pr!)}/moves/since-review/compare?${params}`);
    },
  });
};

/** The cache key `useDiff` reads one file's diff at one set of display prefs under. */
export const diffKey = (
  pr: PrRefPayload,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
) => ["diff", prKey(pr), scope, path, context, hideWhitespace] as const;

/** How many context lines a changed-since-review snippet shows around its change. */
export const SNIPPET_CONTEXT = 3;

/**
 * One file's diff at a scope other than the view's own: a changed-since-review
 * snippet (spec §5.8). Three lines of context, and whitespace changes always
 * shown, since the server clips a write to the whitespace-sensitive diff.
 */
export const useScopeDiff = (scope: string, path: string): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr ? diffKey(pr, scope, path, SNIPPET_CONTEXT, false) : ["diff", "none"],
    enabled: pr !== null,
    queryFn: () => api<DiffResponse>(diffUrl(pr!, scope, path, SNIPPET_CONTEXT, false)),
  });
};

export const shapeKey = (pr: PrRefPayload, scope: string, head: string, hideWhitespace: boolean) =>
  ["shape", prKey(pr), scope, head, hideWhitespace] as const;

const shapesByPath = (data: DiffShapePayload): ReadonlyMap<string, DiffShapeFile> =>
  new Map(data.files.map((file) => [file.path, file]));

/**
 * Every file's shape across the scope (GET …/shape), by path: what the folder
 * view estimates never-rendered sections from. Keyed by the head too, so a
 * push is a new shape.
 */
export const useDiffShapes = (enabled: boolean): ReadonlyMap<string, DiffShapeFile> | undefined => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  const head = useSession().data?.head ?? null;
  return useQuery({
    queryKey: pr && head ? shapeKey(pr, scope, head, hideWhitespace) : ["shape", "none"],
    enabled: enabled && pr !== null && head !== null,
    staleTime: Infinity,
    queryFn: () => {
      const params = new URLSearchParams();
      if (scope !== "head") params.set("commit", scope);
      if (hideWhitespace) params.set("ws", "hide");
      return api<DiffShapePayload>(`${prPath(pr!)}/shape?${params}`);
    },
    select: shapesByPath,
  }).data;
};

/** How long a prefetched diff counts as fresh. */
export const DIFF_PREFETCH_STALE_MS = 5 * 60_000;

/** How long a prefetched entry no pane reads is kept (the app's own default is the session). */
const PREFETCH_GC_MS = 10 * 60_000;

/**
 * Fills the exact cache entry `useDiff` reads for this context. A prefetch no
 * pane goes on to read is collected after 10 minutes (the app's own default
 * keeps entries for the session); a pane that reads it raises it to that.
 */
export const prefetchDiff = (
  pr: PrRefPayload,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
): Promise<void> =>
  queryClient.prefetchQuery({
    queryKey: diffKey(pr, scope, path, context, hideWhitespace),
    queryFn: () => api<DiffResponse>(diffUrl(pr, scope, path, context, hideWhitespace)),
    staleTime: DIFF_PREFETCH_STALE_MS,
    gcTime: PREFETCH_GC_MS,
  });

/** Whether the cache holds `queryKey`'s data, not invalidated and younger than `staleMs`. */
export const cachedFresh = (queryKey: readonly unknown[], staleMs: number): boolean => {
  const state = queryClient.getQueryState(queryKey);
  return (
    state?.data !== undefined && !state.isInvalidated && Date.now() - state.dataUpdatedAt < staleMs
  );
};

/**
 * Many files' diffs in one request (POST …/diff/bulk), each into the exact
 * entry `useDiff` reads for it: the server answers each path exactly as its
 * own GET …/diff would, so nothing here is inferred.
 */
export const prefetchDiffs = async (
  pr: PrRefPayload,
  scope: string,
  paths: readonly string[],
  context: number,
  hideWhitespace: boolean,
  client: QueryClient = queryClient,
): Promise<void> => {
  for (let start = 0; start < paths.length; start += MAX_DIFF_BULK_PATHS) {
    const chunk = paths.slice(start, start + MAX_DIFF_BULK_PATHS);
    const keys = chunk.map((path) => diffKey(pr, scope, path, context, hideWhitespace));
    const batch = post<DiffBulkPayload>(`${prPath(pr)}/diff/bulk`, {
      paths: chunk,
      context,
      ...(hideWhitespace ? { ws: "hide" } : {}),
      ...(scope === "head" ? {} : { commit: scope }),
    }).then(({ diffs }) => diffs);
    // Each file's entry is a fetch of its own from the moment the batch is
    // sent, as `useDiff`'s would be: a pane that mounts meanwhile joins it,
    // and the view-moved reaction's cancel reaches it, so a batch asked under
    // a resolution that has since moved never lands as fresh.
    await Promise.allSettled(
      keys.map((queryKey, index) =>
        // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- the batch answers for exactly the path the key names
        client.prefetchQuery({
          queryKey,
          queryFn: async () => {
            const diff = (await batch)[index];
            if (!diff) throw new Error(`no diff for ${chunk[index]} in the batch`);
            return diff;
          },
          staleTime: DIFF_PREFETCH_STALE_MS,
          gcTime: PREFETCH_GC_MS,
        }),
      ),
    );
  }
};

/**
 * Many sides' highlighting in one request (POST …/highlight/bulk), each into
 * the exact entry `useBlobHighlight` reads for that side's blob (which checks
 * the payload's blob against the diff's, as for a single fetch).
 */
export const prefetchHighlights = async (
  pr: PrRefPayload,
  sides: readonly { blob: string; rev: string; path: string }[],
  client: QueryClient = queryClient,
): Promise<void> => {
  for (let start = 0; start < sides.length; start += MAX_HIGHLIGHT_BULK_SIDES) {
    const chunk = sides.slice(start, start + MAX_HIGHLIGHT_BULK_SIDES);
    const answer = post<HighlightBulkPayload>(`${prPath(pr)}/highlight/bulk`, {
      sides: chunk.map(({ rev, path }) => ({ rev, path })),
    });
    // Each side's entry is fetching from the moment the batch is sent: a row
    // that mounts meanwhile joins it rather than asking for the same side in
    // a GET of its own. A side the server has no file for is answered as
    // having no highlighting (its own GET would find none either).
    const keys = chunk.map((side) => highlightKey(pr, side.blob, side.rev, side.path));
    await Promise.allSettled(
      chunk.map((side, index) =>
        // oxlint-disable-next-line @tanstack/query/exhaustive-deps -- the batch answers for exactly the side the key names
        client.prefetchQuery({
          queryKey: keys[index]!,
          queryFn: async (): Promise<HighlightPayload> =>
            (await answer).sides[index] ?? { blob: side.blob, language: null, lines: null },
          staleTime: Infinity,
          gcTime: PREFETCH_GC_MS,
          retry: false,
        }),
      ),
    );
    // A batch that failed outright says nothing about its sides: their
    // entries are reset, so a row showing one asks for it with its own GET
    // (an entry left failed would stay uncoloured, `retry: false`).
    if (
      await answer.then(
        () => false,
        () => true,
      )
    ) {
      await Promise.all(keys.map((queryKey) => client.resetQueries({ queryKey, exact: true })));
    }
  }
};

/** Whether `side`'s highlighting is neither cached nor already being fetched. */
export const lacksHighlight = (
  pr: PrRefPayload,
  side: HighlightSide,
  client: QueryClient = queryClient,
): boolean => {
  const state = client.getQueryState(highlightKey(pr, side.blob, side.rev, side.path));
  return state?.data === undefined && state?.fetchStatus !== "fetching";
};

/** Prefetches full context in the background so switching context is instantaneous. */
export const prefetchFullDiff = (
  pr: PrRefPayload | null,
  scope: string,
  path: string | null,
  hideWhitespace: boolean,
): void => {
  if (!pr || !path) return;
  void prefetchDiff(pr, scope, path, 100000, hideWhitespace);
};

/**
 * How many rows one file's diff renders at the current display prefs, if that
 * diff is already in the cache — otherwise `undefined`.
 *
 * The folder view's section placeholders need this. Churn (`additions +
 * deletions`, all `FileView` carries) describes a narrow-context diff; at full
 * context the same file renders its whole length, and a placeholder sized from
 * churn under-reserves by a factor that switches the near-set virtualizer off.
 * Anything already fetched (the files the reader has seen, or the idle
 * prefetch has fetched at Full context) can answer exactly instead of guessing.
 *
 * A plain cache read, deliberately not a subscription: it only ever widens a
 * placeholder estimate, and a section that has rendered has a real measurement
 * anyway.
 */
export const cachedDiffRowCount = (
  pr: PrRefPayload | null,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
): number | undefined => {
  const file = pr ? cachedDiffFile(pr, scope, path, context, hideWhitespace) : undefined;
  return file ? file.hunks.reduce((total, hunk) => total + hunk.lines.length, 0) : undefined;
};

/** One file's diff at one set of display prefs, if it is in the cache (a plain read). */
export const cachedDiffFile = (
  pr: PrRefPayload,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
): DiffFile | undefined => cachedDiff(pr, scope, path, context, hideWhitespace)?.file;

/** `cachedDiffFile`, with the revs of the response it is cached in. */
export const cachedDiff = (
  pr: PrRefPayload,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
): { file: DiffFile; revs: DiffResponse["revs"]; response: DiffResponse } | undefined => {
  const diff = queryClient.getQueryData<DiffResponse>(
    diffKey(pr, scope, path, context, hideWhitespace),
  );
  const file = diff?.files.find((entry) => (entry.displayPath ?? entry.path) === path);
  return diff && file ? { file, revs: diff.revs, response: diff } : undefined;
};

/** The whole-PR diff at one set of display prefs — the folder view's warm-up
 * fetch, and its own cache entry so repeat callers dedupe. */
export const bulkDiffKey = (
  pr: PrRefPayload,
  scope: string,
  context: number,
  hideWhitespace: boolean,
) => ["diff-bulk", prKey(pr), scope, context, hideWhitespace] as const;

/**
 * Fetches ONE diff covering every file and seeds the per-file query cache from
 * it, so the folder view's sections find their diffs already there instead of
 * each issuing its own request.
 *
 * Routed through `ensureQueryData` rather than a bare `api()` call. As a raw
 * fetch it had no dedupe, no in-flight coalescing and no `staleTime` check, so
 * every caller re-issued the entire multi-MB payload — and one of the callers
 * is a `mouseenter` on the "Full" button, which meant re-fetching the whole PR
 * on every hover.
 */
export const fetchBulkDiff = async (
  pr: PrRefPayload,
  scope: string,
  context: number,
  hideWhitespace: boolean,
): Promise<DiffResponse | null> => {
  let response: DiffResponse;
  try {
    response = await queryClient.ensureQueryData({
      queryKey: bulkDiffKey(pr, scope, context, hideWhitespace),
      queryFn: () => api<DiffResponse>(diffUrl(pr, scope, null, context, hideWhitespace)),
    });
  } catch {
    // Each file's own diff query owns and shows the error.
    return null;
  }
  const prTab = prKey(pr);
  // One notification pass for the whole seed, not one per file: an F-file PR
  // was F separate cache writes, each waking its own observers.
  notifyManager.batch(() => {
    for (const file of response.files) {
      const filePath = file.displayPath ?? file.path;
      if (!filePath) continue;
      const key = ["diff", prTab, scope, filePath, context, hideWhitespace] as const;
      // Don't clobber a per-file entry that is already there: it was fetched
      // for this exact key and carries its own `whitespaceOnly`, which a bulk
      // response cannot reconstruct per file.
      if (queryClient.getQueryData<DiffResponse>(key) !== undefined) continue;
      queryClient.setQueryData(key, {
        revs: response.revs,
        files: [file],
        // A bulk response reports `whitespaceOnly` for the REQUEST, not per
        // file, so it is genuinely unknown here. `false` is the honest default
        // for a file that has hunks — and a file with no hunks under `ws=hide`
        // is exactly the whitespace-only case, so flag that one.
        whitespaceOnly: hideWhitespace && file.hunks.length === 0,
      });
    }
  });
  return response;
};
/** How wide the excerpt diff is fetched — mirrors the widest `x` context step. */
const EXCERPT_CONTEXT = 100000;

export const excerptKey = (ref: PrRefPayload, path: string) =>
  ["excerpt", prKey(ref), path] as const;

/** Every excerpt of one PR — the prefix a refresh invalidates. */
export const excerptPrefix = (ref: PrRefPayload) => ["excerpt", prKey(ref)] as const;

/**
 * The review inbox's per-thread diff excerpt source: one file's HEAD diff at
 * full context, on a dedicated key — never the tab's scoped diff. Thread
 * anchors are head-relative and frequently sit on context lines outside the
 * tab's context setting, and `ws=hide` could drop the anchor row, so neither
 * the scope, the context, nor the whitespace toggle participates here.
 */
export const useExcerptDiff = (
  path: string | null,
  enabled: boolean,
): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr && path !== null ? excerptKey(pr, path) : ["excerpt", "none"],
    enabled: enabled && pr !== null && path !== null,
    queryFn: () => api<DiffResponse>(diffUrl(pr!, "head", path, EXCERPT_CONTEXT, false)),
  });
};

export const lineMapKey = (ref: PrRefPayload, from: BlobRef, to: BlobRef) =>
  ["linemap", prKey(ref), from.rev, from.path, to.rev, to.path] as const;

/**
 * The blob-to-blob line maps a diff pane needs to place its threads (see
 * lib/threadPlacement.ts `lineMapRequests`): one query per distinct (from,
 * to) pair, returned as the lookup `placeThreads` consumes — undefined for a
 * pair still loading, `"failed"` for one whose request errored (the thread
 * is then listed as unplaceable with that reason, never guessed onto a row).
 * Blobs are immutable, so a loaded map never goes stale.
 */
export const useLineMaps = (requests: readonly { from: BlobRef; to: BlobRef }[]): LineMapLookup => {
  const pr = useUi((state) => state.pr);
  const results = useQueries({
    queries: requests.map(({ from, to }) => ({
      queryKey: pr ? lineMapKey(pr, from, to) : ["linemap", "none", from.rev, to.rev],
      enabled: pr !== null,
      staleTime: Infinity,
      retry: false,
      queryFn: () => fetchLineMap(pr!, from, to),
    })),
  });
  return useMemo(() => {
    const loaded = new Map<string, LineMapPayload | "failed">();
    requests.forEach(({ from, to }, index) => {
      const result = results[index];
      const value = result?.data ?? (result?.isError ? "failed" : undefined);
      if (value) loaded.set(`${from.rev}\0${from.path}\0${to.rev}\0${to.path}`, value);
    });
    return (from, to) => loaded.get(`${from.rev}\0${from.path}\0${to.rev}\0${to.path}`);
    // `results` is a fresh array every render; its data/error states are what matter.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [requests, ...results.map((result) => result.data ?? result.isError)]);
};

/**
 * The FULL-FIDELITY `deriveCourt` verdict for whichever of `refs` already
 * have a session AND a review payload sitting in the query cache — i.e.
 * PRs that are (or were) open tabs, since only `useSession`/`useReview`
 * ever populate those keys, and only for a PR that's actually been routed
 * to at least once (see `useRoutedPr`'s own doc).
 *
 * Why this exists: the PR dashboard's own row court dot (`browseCourt.ts`'s
 * `deriveCourtForRow`) is built from a lighter search-row shape with NO
 * per-row thread data (an accepted, documented gap) — so for a PR that's
 * ALSO open as a tab, the header's chip (built from the real session +
 * review payloads, full thread data included) and the dashboard's row
 * could show two DIFFERENT verdicts for the very same PR on the very same
 * screen (final-batch review, item 6 — confirmed live: header "smoke's
 * court" (R5) vs. dashboard row "reviewer1's court — pushed after changes
 * requested" (R6), same PR). Reusing the header's own inputs for any row
 * this cache already has them for removes the disagreement outright,
 * rather than just documenting it as another gap.
 *
 * Reading through `useCachedQueries` is deliberate: this NEVER fetches on its
 * own (that would defeat the "cost stays inside the tab's own budget" design)
 * — it only reads whatever `useSession`/`useReview` already put in the cache
 * while that tab was actually open, reactively (a cache update while the
 * dashboard is visible re-renders this too) — and, unlike the
 * `useQuery({ enabled: false })` form it replaces, it registers no observer, so
 * it cannot capture the shared session/review `queryFn`.
 */
export const useOpenTabCourtVerdicts = (
  refs: readonly PrRefPayload[],
  viewerLogin: string | null,
): ReadonlyMap<string, CourtVerdict> => {
  const sessions = useCachedQueries<SessionPayload>(refs.map(sessionKey));
  const reviews = useCachedQueries<ReviewPayload>(refs.map(reviewKey));
  return useMemo(() => {
    const verdicts = new Map<string, CourtVerdict>();
    refs.forEach((ref, index) => {
      const session = sessions[index]?.data;
      const review = reviews[index]?.data;
      if (!session || !review) return;
      verdicts.set(
        prRefKey(ref),
        deriveCourt({
          review: session.pr.review,
          prState: session.pr.state,
          isDraft: session.pr.isDraft,
          lifecycle: session.pr.lifecycle,
          threads: review.threads,
          author: session.pr.author ?? "",
          viewerLogin,
        }),
      );
    });
    return verdicts;
    // `sessions`/`reviews` are fresh arrays every render; their own data is
    // what matters, same convention as `useLineMaps` above.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [refs, viewerLogin, dataSignature(sessions), dataSignature(reviews)]);
};

/** One line map, fetched directly — the composer's head-anchor translation uses this through `queryClient.fetchQuery`. */
export const fetchLineMap = (
  ref: PrRefPayload,
  from: BlobRef,
  to: BlobRef,
): Promise<LineMapPayload> => {
  const params = new URLSearchParams({
    from: from.rev,
    fromPath: from.path,
    to: to.rev,
    toPath: to.path,
  });
  return api<LineMapPayload>(`${prPath(ref)}/linemap?${params}`);
};

export const blobLinesKey = (
  ref: PrRefPayload,
  rev: string,
  path: string,
  from: number,
  to: number,
) => ["lines", prKey(ref), rev, path, from, to] as const;

/** One blob-line range request (see `useBlobLines`). */
export interface BlobLinesRequest {
  rev: string;
  path: string;
  from: number;
  to: number;
}

/**
 * One blob-line range's fate. `"failed"` is deliberately NOT folded into
 * `"loading"`: with `retry: false` and `staleTime: Infinity` an errored range
 * never resolves on its own, so a caller that could not tell the two apart
 * would leave its thread "still locating…" forever (see `useThreadPlacements`'
 * `expansionFate`, which turns this into the `lines-failed` reason).
 */
export type BlobLinesState =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "loaded"; payload: BlobLinesPayload };

const LINES_LOADING: BlobLinesState = { status: "loading" };

/**
 * The blob-line ranges a diff pane needs to expand context around its
 * threads (lib/threadPlacement.ts `contextRegions`): one query per range,
 * returned as a lookup of each range's `BlobLinesState`. Blobs are immutable,
 * so a loaded range never goes stale — and an errored one only retries when
 * something explicitly resets these keys (the unplaced block's Retry button,
 * or a PR refresh).
 */
export const useBlobLines = (
  requests: readonly BlobLinesRequest[],
): ((request: BlobLinesRequest) => BlobLinesState) => {
  const pr = useUi((state) => state.pr);
  const results = useQueries({
    queries: requests.map(({ rev, path, from, to }) => ({
      queryKey: pr ? blobLinesKey(pr, rev, path, from, to) : ["lines", "none", rev, path, from, to],
      enabled: pr !== null,
      staleTime: Infinity,
      retry: false,
      queryFn: () => {
        const params = new URLSearchParams({ rev, path, from: String(from), to: String(to) });
        return api<BlobLinesPayload>(`${prPath(pr!)}/lines?${params}`);
      },
    })),
  });
  const resultsSig = results.map((r) => (r.data ? 1 : r.isError ? 2 : 0)).join(",");
  return useMemo(() => {
    const states = new Map<string, BlobLinesState>();
    requests.forEach(({ rev, path, from, to }, index) => {
      const result = results[index];
      const state: BlobLinesState | null = result?.data
        ? { status: "loaded", payload: result.data }
        : result?.isError
          ? { status: "failed" }
          : null;
      if (state) states.set(`${rev}\0${path}\0${from}\0${to}`, state);
    });
    return ({ rev, path, from, to }) =>
      states.get(`${rev}\0${path}\0${from}\0${to}`) ?? LINES_LOADING;
    // `results` is a fresh array every render; `resultsSig` captures data/error transitions with a fixed-size dependency array.
  }, [requests, resultsSig]);
};

/**
 * The key prefixes of ONE PR's two placement lookups — line maps and
 * context-row ranges. Per-PR, deliberately: these are the caches a diff pane
 * cannot recover from on its own (`staleTime: Infinity`, `retry: false`,
 * because blobs are immutable and one success is forever), and a bare
 * `["lines"]` prefix would reach across every open tab, file and pane.
 */
const placementPrefixes = (ref: PrRefPayload): (readonly unknown[])[] => [
  ["linemap", prKey(ref)],
  ["lines", prKey(ref)],
];

/** A query sitting on an error — the only kind a retry has anything to fix. */
const isErrored = (query: Query): boolean => query.state.status === "error";

/**
 * Refetches ONLY the failed placement lookups of one PR — the unplaced
 * block's "Retry". Scoped by the error predicate as well as by the PR,
 * because every SUCCESSFUL range is a row already on screen: clearing those
 * too would drop rows purr has (a placed thread would briefly un-place) and
 * re-request immutable data that cannot have changed. `resetQueries` clears
 * the error state, which is what lets an errored query fetch again at all.
 */
export const retryFailedPlacementFetches = async (ref: PrRefPayload): Promise<void> => {
  await Promise.all(
    placementPrefixes(ref).map((queryKey) =>
      queryClient.resetQueries({ queryKey, predicate: isErrored }),
    ),
  );
};

/**
 * Marks one PR's placement lookups stale so they fetch again — what an
 * explicit PR refresh does. Invalidate, not reset: the rows on screen are
 * still correct while the request is in flight, and resetting would blank
 * them (every placed thread flickering back to "still locating…") for data
 * that is about to come back identical.
 */
export const invalidatePlacementFetches = async (ref: PrRefPayload): Promise<void> => {
  await Promise.all(
    placementPrefixes(ref).map((queryKey) => queryClient.invalidateQueries({ queryKey })),
  );
};

/**
 * Waits for the excerpt and placement reads a just-adopted review started: a
 * thread on a file nothing showed before mounts its excerpt (and placement)
 * queries when the panes render the new review, after a refresh has already
 * re-asked the ones on screen. The panes render on the task after the cache
 * write (TanStack batches its notifications to the next task), so yield one,
 * then join whatever is in flight without starting anything new.
 */
export const settleReviewMountedReads = async (ref: PrRefPayload): Promise<void> => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  await Promise.all(
    [excerptPrefix(ref), ...placementPrefixes(ref)].map((queryKey) =>
      queryClient.refetchQueries({ queryKey, fetchStatus: "fetching" }, { cancelRefetch: false }),
    ),
  );
};

export const cloneKey = (repo: string) => ["clone", repo] as const;

/** How often a RUNNING download is re-polled. Nothing polls when none is. */
const CLONE_POLL_INTERVAL_MS = 1_000;

/**
 * The open PR's clone: how much of its history is downloaded, and how far a
 * running download has got. Deliberately repo-scoped, not PR-scoped — the
 * route it reads never opens a session or creates a clone, so a poll can
 * never trigger work.
 *
 * `enabled` is the whole cost story: a complete clone makes ZERO requests,
 * and only a clone with a job actually running is polled, once a second, for
 * a few hundred bytes served out of memory.
 */
export const useClone = (
  repo: string | null,
  enabled: boolean,
  /**
   * Whether THIS observer drives the 1 Hz poll. A refetch interval belongs to an
   * observer, not to a query, so two components watching this key each ran their
   * own timer and the server answered twice a second for one download. Exactly
   * one caller polls (the header chip, mounted whenever a PR is open); every
   * other view of the same key rides its results — same query, same cache entry,
   * one request per second in total. See `useCloneHistory` in
   * `components/HistoryIndicator.tsx`, which is the only place either is called.
   */
  poll = true,
): UseQueryResult<ClonePayload> => {
  const ready = enabled && repo !== null && repo !== "";
  return useQuery({
    queryKey: ready ? cloneKey(repo) : ["clone", "none"],
    enabled: ready,
    queryFn: () => api<ClonePayload>(`/api/storage/clone/${repo!}`),
    refetchInterval: (query) =>
      poll && query.state.data?.state === "deepening" ? CLONE_POLL_INTERVAL_MS : false,
    // A 404 (`clone_missing`) and a 503 (`deepen_disabled`) are both permanent
    // verdicts about this server, not transient failures worth retrying at 1 Hz.
    retry: false,
  });
};

/**
 * Reads `repo`'s clone state once, straight into the shared cache — so every
 * observer of `cloneKey(repo)` (the header chip, the Blame banner) sees the
 * answer, and an imperative caller can await one.
 */
export const fetchCloneState = async (repo: string): Promise<ClonePayload> => {
  const payload = await api<ClonePayload>(`/api/storage/clone/${repo}`);
  queryClient.setQueryData(cloneKey(repo), payload);
  return payload;
};

/**
 * Arms the clone poll off a blame/history answer that says this clone is still
 * shallow.
 *
 * The poll only starts once this client's OWN clone data says `deepening`, and
 * that data is otherwise re-read only when a session payload arrives — so a
 * download the SERVER started went unobserved: the `on-demand` trigger fires on
 * the very blame/history request whose answer this is, and a second window's
 * `Download now` (or a Settings-modal Retry) starts one at any time. The chip
 * and the banner then sat on `◌ shallow`, offering to start a download that was
 * already running.
 *
 * A shallow ANSWER is the trigger — not the panel opening — because by the time
 * one exists the server has already run its trigger, so there is no race with
 * the request that armed it. Once per answer (`dataUpdatedAt`), and only for a
 * shallow one: a complete clone's blame never asks for anything.
 */
const useArmClonePoll = (shallow: boolean, updatedAt: number): void => {
  const pr = useUi((state) => state.pr);
  const repo = pr ? `${pr.owner}/${pr.repo}` : null;
  const armed = useRef(0);
  useEffect(() => {
    if (!shallow || repo === null || updatedAt === 0 || armed.current === updatedAt) return;
    armed.current = updatedAt;
    void queryClient.invalidateQueries({ queryKey: cloneKey(repo) });
  }, [shallow, repo, updatedAt]);
};

/** Starts (or retries) the background download of `repo`'s full history. */
export const startCloneDeepen = async (repo: string): Promise<void> => {
  await post<ClonePayload>(`/api/storage/clone/${repo}/deepen`);
  await queryClient.invalidateQueries({ queryKey: cloneKey(repo) });
};

/**
 * Stops `repo`'s running download. The clone keeps every step already
 * committed, so this is a pause rather than a discard — asking again resumes
 * from where it stopped.
 */
export const cancelCloneDeepen = async (repo: string): Promise<void> => {
  await post<ClonePayload>(`/api/storage/clone/${repo}/cancel`);
  await queryClient.invalidateQueries({ queryKey: cloneKey(repo) });
};

/**
 * Marks THIS PR's blame and file-history results stale. Called when a clone
 * transitions to `full`: every annotated answer computed while the clone was
 * shallow is now knowably improvable, and an open Blame panel should repaint
 * exact data rather than keep showing `≤ sha` rows until the user reopens it.
 */
export const invalidateHistoryDependentQueries = async (ref: PrRefPayload): Promise<void> => {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["fileBlame", prKey(ref)] }),
    queryClient.invalidateQueries({ queryKey: ["fileBlame", `${ref.owner}/${ref.repo}`] }),
    queryClient.invalidateQueries({ queryKey: ["history", prKey(ref)] }),
    queryClient.invalidateQueries({ queryKey: ["lineHistory", prKey(ref)] }),
  ]);
};

/** The step after a commit view's entry, read ahead for `Earlier`. */
export interface LineHistoryStep {
  page: PageState;
  /** The walk the page is from: the view's own, or the one that replaced it. */
  walk: LineNavigation["walk"];
}

/**
 * The step after a commit view's entry in its line's history (Part 3's
 * `Earlier`): one raw entry, nothing collapsed, so every step is a stop.
 *
 * A `stale` answer means the clone's history changed (a deepen) under the
 * walk. A deepen only adds history past the walk's old boundary, so this
 * view's entry keeps its index: the new walk is read from there, and used
 * only when that entry is still this view's commit.
 */
export const useLineHistoryStep = (commit: CommitRefPayload): UseQueryResult<LineHistoryStep> => {
  const pr = useUi((state) => state.pr);
  const nav = commit.nav;
  return useQuery({
    queryKey:
      pr && nav
        ? ["lineHistory", prKey(pr), "step", nav.walk.id, nav.walk.deep, nav.index, commit.oid]
        : ["lineHistory", "none"],
    enabled: pr !== null && nav !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
    retry: false,
    queryFn: async ({ signal }) => {
      const read = async (
        walk: string | null,
        from: number,
        visible: 1 | 3,
      ): Promise<PageState> => {
        const { start, deep, scope } = nav!.walk;
        const params = new URLSearchParams({
          rev: start.rev,
          path: start.path,
          line: String(start.line),
          side: start.side,
          deep: deep ? "1" : "0",
          ws: "show",
          ignored: "show",
          from: String(from),
          visible: String(visible),
          scope,
          ...(walk === null ? {} : { walk }),
        });
        let state = emptyPage();
        for await (const record of apiNdjson<LineHistoryRecord>(
          `${prPath(pr!)}/line-history?${params}`,
          signal,
        )) {
          state = reducePage(state, record);
        }
        return state;
      };
      const index = nav!.index;
      const first = await read(nav!.walk.id, index + 1, 1);
      if (first.end?.reason !== "stale") return { page: first, walk: nav!.walk };
      const again = await read(null, index, 3);
      const here = again.entries.find((entry) => entry.index === index);
      if (here?.commit.oid !== commit.oid) {
        return {
          page: {
            ...emptyPage(),
            end: {
              reason: "stale",
              nextIndex: index,
              message: "this line's history changed — open it again from its blame",
            },
          },
          walk: nav!.walk,
        };
      }
      return {
        page: { ...again, entries: again.entries.filter((entry) => entry.index > index) },
        walk: { ...nav!.walk, id: again.walk?.id ?? nav!.walk.id },
      };
    },
  });
};

/** How a line's history is projected: which entries collapse, and how far it searches. */
export interface LineHistoryOptions {
  deep: boolean;
  ws: "hide" | "show";
  ignored: "collapse" | "show";
}

/** Everything that names one walk and its projection; pages add `from` and the walk id. */
const lineHistoryBase = (ref: PrRefPayload, start: LineHistoryStart, options: LineHistoryOptions) =>
  [
    "lineHistory",
    prKey(ref),
    start.rev,
    start.path,
    start.line,
    start.side,
    options.deep,
    options.ws,
    options.ignored,
  ] as const;

interface PageParams {
  from: number;
  walk: string | null;
}

export interface LineHistoryResult {
  pages: PageState[];
  /** The last page is loading. */
  loading: boolean;
  /** The last page failed before its stream finished (its records, if any, are kept). */
  error: Error | null;
  canShowOlder: boolean;
  showOlder: () => void;
  /** Asks for the last page again: after a pause, an error, or missing objects. */
  retry: () => void;
}

/**
 * One line's history, a page at a time (design 2026-10-03 §2.7). Pages chain:
 * each continues from the previous page's `nextIndex` under the walk id the
 * first returned. A stale walk (the clone's history changed) starts over.
 */
export const useLineHistory = (
  start: LineHistoryStart | null,
  options: LineHistoryOptions,
): LineHistoryResult => {
  const pr = useUi((state) => state.pr);
  const identity = pr && start ? JSON.stringify([prKey(pr), start, options]) : null;
  const [chain, setChain] = useState<{ identity: string | null; pages: PageParams[] }>({
    identity,
    pages: [{ from: 0, walk: null }],
  });
  // A different line or projection starts its own chain, from the top.
  const pages = chain.identity === identity ? chain.pages : [{ from: 0, walk: null }];
  if (chain.identity !== identity) setChain({ identity, pages });

  const results = useQueries({
    queries: pages.map((page) => ({
      queryKey:
        pr && start
          ? [...lineHistoryBase(pr, start, options), page.from, page.walk ?? "new"]
          : ["lineHistory", "none"],
      enabled: pr !== null && start !== null,
      staleTime: Number.POSITIVE_INFINITY,
      retry: false,
      queryFn: experimental_streamedQuery<LineHistoryRecord, PageState>({
        streamFn: ({ signal }) => {
          const params = new URLSearchParams({
            rev: start!.rev,
            path: start!.path,
            line: String(start!.line),
            side: start!.side,
            deep: options.deep ? "1" : "0",
            ws: options.ws,
            ignored: options.ignored,
            from: String(page.from),
            visible: page.from === 0 ? "3" : "10",
            ...(page.walk === null ? {} : { walk: page.walk }),
          });
          return apiNdjson<LineHistoryRecord>(`${prPath(pr!)}/line-history?${params}`, signal);
        },
        reducer: reducePage,
        initialValue: emptyPage(),
        // A retried page keeps showing what it had until the new answer is complete.
        refetchMode: "replace",
      }),
    })),
  });
  const data = results.map((result) => result.data ?? emptyPage());
  const last = results.at(-1);
  const lastPage = data.at(-1);
  const walkId = data[0]?.walk?.id ?? null;
  const stale = data.some((page) => page.end?.reason === "stale");

  useEffect(() => {
    if (!stale || !pr || !start) return;
    queryClient.removeQueries({ queryKey: lineHistoryBase(pr, start, options) });
    setChain({ identity, pages: [{ from: 0, walk: null }] });
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the identity covers pr, start and options
  }, [stale, identity]);

  useArmClonePoll(data[0]?.walk?.history === "shallow", results[0]?.dataUpdatedAt ?? 0);

  const end = lastPage?.end ?? null;
  const canShowOlder = end?.reason === "more" && walkId !== null;
  return {
    pages: data,
    loading: last?.fetchStatus === "fetching" && end === null,
    error: last?.error ?? null,
    canShowOlder,
    showOlder: () => {
      if (!canShowOlder || !end) return;
      setChain({ identity, pages: [...pages, { from: end.nextIndex, walk: walkId }] });
    },
    retry: () => {
      void last?.refetch();
    },
  };
};

export const fileBlameKey = (
  ref: PrRefPayload | null,
  owner: string,
  repo: string,
  path: string,
  rev: string,
  ignoreRevs = true,
) =>
  [
    "fileBlame",
    ref ? prKey(ref) : `${owner}/${repo}`,
    path,
    rev,
    ignoreRevs ? "ignore" : "plain",
  ] as const;

export const useFileBlame = (
  path: string | null,
  rev: string | null,
  enabled: boolean,
): UseQueryResult<BlamePayload> => {
  const pr = useUi((state) => state.pr);
  const session = useSession().data;
  const owner = pr?.owner ?? session?.repo.split("/")[0] ?? "";
  const repo = pr?.repo ?? session?.repo.split("/")[1] ?? "";
  const ready = enabled && path !== null && rev !== null && owner !== "" && repo !== "";
  return useQuery({
    queryKey: ready ? fileBlameKey(pr, owner, repo, path, rev) : ["fileBlame", "none"],
    enabled: ready,
    staleTime: 60_000,
    queryFn: () => {
      if (pr) {
        return api<BlamePayload>(
          `${prPath(pr)}/blame?path=${encodeURIComponent(path!)}&rev=${encodeURIComponent(rev!)}&all=true&ignoreRevs=1`,
        );
      }
      return api<BlamePayload>(
        `/api/repos/${owner}/${repo}/blame?path=${encodeURIComponent(path!)}&rev=${encodeURIComponent(rev!)}&all=true&ignoreRevs=1`,
      );
    },
  });
};

/**
 * Standard blame of a whole file at ANY revision the clone holds, through the
 * repository route (the PR route only accepts the PR's own revisions): the
 * file-at-commit pane's gutter.
 */
export const useRepoFileBlame = (
  owner: string,
  repo: string,
  path: string | null,
  rev: string | null,
  enabled: boolean,
  ignoreRevs: boolean,
): UseQueryResult<BlamePayload> => {
  const ready = enabled && path !== null && rev !== null && owner !== "" && repo !== "";
  return useQuery({
    queryKey: ready
      ? fileBlameKey(null, owner, repo, path, rev, ignoreRevs)
      : ["fileBlame", "none"],
    enabled: ready,
    staleTime: 60_000,
    queryFn: () =>
      api<BlamePayload>(
        `/api/repos/${owner}/${repo}/blame?path=${encodeURIComponent(path!)}&rev=${encodeURIComponent(rev!)}&all=true&ignoreRevs=${ignoreRevs ? "1" : "0"}`,
      ),
  });
};

/** Where a commit's line was in its parent ("Blame before this change"). */
/** One "Blame before this change" lookup: a block's line at its commit, under the history its blame saw. */
export interface LineBeforeAsk {
  owner: string;
  repo: string;
  rev: string;
  path: string;
  line: number;
  history: string;
}

const lineBeforeKey = (ask: LineBeforeAsk) =>
  ["lineBefore", ask.owner, ask.repo, ask.rev, ask.path, ask.line, ask.history] as const;

/**
 * Where a block's line was before its commit (design 2026-10-03 Part 4),
 * through the query cache: an answer about the history is kept, under the
 * history it was found in; a retry is not, so asking again asks the server.
 */
export const fetchLineBefore = async (ask: LineBeforeAsk): Promise<LineBeforePayload> => {
  const queryKey = lineBeforeKey(ask);
  const answer = await queryClient.fetchQuery({
    queryKey,
    staleTime: Number.POSITIVE_INFINITY,
    queryFn: () =>
      api<LineBeforePayload>(
        `/api/repos/${ask.owner}/${ask.repo}/line-before?${new URLSearchParams({
          rev: ask.rev,
          path: ask.path,
          line: String(ask.line),
        })}`,
      ),
  });
  if (answer.kind === "retry") queryClient.removeQueries({ queryKey, exact: true });
  return answer;
};

/** A lookup's kept answer, if it was asked before under the same history. */
export const cachedLineBefore = (ask: LineBeforeAsk): LineBeforePayload | undefined =>
  queryClient.getQueryData(lineBeforeKey(ask));

let lineBeforeAnswers = 0;
const subscribeLineBefore = (onChange: () => void): (() => void) =>
  queryClient.getQueryCache().subscribe((event) => {
    if (event.query.queryKey[0] !== "lineBefore") return;
    if (event.type !== "added" && event.type !== "removed" && event.type !== "updated") return;
    lineBeforeAnswers++;
    onChange();
  });

/**
 * Re-renders whenever a line-before answer is kept or dropped, wherever it
 * was asked: a block one pane learns can't go back is disabled in every
 * pane showing it.
 */
export const useLineBeforeAnswers = (): number =>
  useSyncExternalStore(subscribeLineBefore, () => lineBeforeAnswers);

export const blobKey = (
  owner: string,
  repo: string,
  path: string,
  rev: string,
  pr: PrRefPayload | null,
) => ["blob", owner, repo, path, rev, pr ? prKey(pr) : "none"] as const;

export const useBlob = (
  owner: string,
  repo: string,
  path: string | null,
  rev: string | null,
  enabled: boolean = true,
): UseQueryResult<BlobPayload> => {
  const pr = useUi((state) => state.pr);
  const ready = enabled && path !== null && rev !== null && owner !== "" && repo !== "";
  return useQuery({
    queryKey: ready ? blobKey(owner, repo, path, rev, pr) : ["blob", "none"],
    enabled: ready,
    staleTime: 5 * 60_000,
    queryFn: () => {
      if (pr && pr.owner === owner && pr.repo === repo) {
        return api<BlobPayload>(
          `${prPath(pr)}/blob?path=${encodeURIComponent(path!)}&rev=${encodeURIComponent(rev!)}`,
        );
      }
      return api<BlobPayload>(
        `/api/repos/${owner}/${repo}/blob?path=${encodeURIComponent(path!)}&rev=${encodeURIComponent(rev!)}`,
      );
    },
  });
};

export const commitDetailKey = (
  owner: string,
  repo: string,
  oid: string,
  pr: PrRefPayload | null,
  parent?: string,
) => ["commitDetail", owner, repo, oid, pr ? prKey(pr) : "none", parent ?? "first"] as const;

/**
 * The commit after `oid` (design 2026-10-03 Part 3): asked only when Next
 * commit is clicked, and kept, since a commit's place in history doesn't
 * change. Through the PR route when the commit is in the open PR's repo, so
 * the server walks toward the PR's head.
 */
export const fetchNextCommit = (
  owner: string,
  repo: string,
  oid: string,
): Promise<string | null> => {
  const pr = useUi.getState().pr;
  const inPr = pr !== null && pr.owner === owner && pr.repo === repo;
  return queryClient
    .fetchQuery({
      queryKey: ["nextCommit", owner, repo, oid, inPr ? prKey(pr) : "repo"],
      staleTime: Number.POSITIVE_INFINITY,
      queryFn: () =>
        api<NextCommitPayload>(
          inPr
            ? `${prPath(pr)}/commit/next?oid=${encodeURIComponent(oid)}`
            : `/api/repos/${owner}/${repo}/commits/${encodeURIComponent(oid)}/next`,
        ),
    })
    .then((payload) => payload.next);
};

export const useCommitDetail = (
  owner: string,
  repo: string,
  oid: string | null,
  enabled: boolean = true,
  parent?: string,
): UseQueryResult<CommitDetailPayload> => {
  const pr = useUi((state) => state.pr);
  const ready = enabled && oid !== null && owner !== "" && repo !== "";
  return useQuery({
    queryKey: ready ? commitDetailKey(owner, repo, oid, pr, parent) : ["commitDetail", "none"],
    enabled: ready,
    staleTime: 5 * 60_000,
    queryFn: () => {
      const withParent = parent ? `parent=${encodeURIComponent(parent)}` : "";
      if (pr && pr.owner === owner && pr.repo === repo) {
        return api<CommitDetailPayload>(
          `${prPath(pr)}/commit?oid=${encodeURIComponent(oid!)}${withParent ? `&${withParent}` : ""}`,
        );
      }
      return api<CommitDetailPayload>(
        `/api/repos/${owner}/${repo}/commits/${encodeURIComponent(oid!)}${withParent ? `?${withParent}` : ""}`,
      );
    },
  });
};

export const commitDiffKey = (
  owner: string,
  repo: string,
  oid: string,
  path: string | undefined,
  ws: boolean | undefined,
  pr: PrRefPayload | null,
  parent?: string,
) =>
  [
    "commitDiff",
    owner,
    repo,
    oid,
    path ?? "",
    ws ?? false,
    pr ? prKey(pr) : "none",
    parent ?? "first",
  ] as const;

export const useCommitDiff = (
  owner: string,
  repo: string,
  oid: string | null,
  options: { path?: string; ws?: boolean; enabled?: boolean; parent?: string } = {},
): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  const enabled = (options.enabled ?? true) && oid !== null && owner !== "" && repo !== "";
  return useQuery({
    queryKey: enabled
      ? commitDiffKey(owner, repo, oid, options.path, options.ws, pr, options.parent)
      : ["commitDiff", "none"],
    enabled,
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = new URLSearchParams();
      if (options.path) params.set("path", options.path);
      if (options.ws) params.set("ws", "hide");
      if (options.parent) params.set("parent", options.parent);
      const qs = params.toString() ? `?${params.toString()}` : "";
      if (pr && pr.owner === owner && pr.repo === repo) {
        params.set("oid", oid!);
        return api<DiffResponse>(`${prPath(pr)}/commit/diff?${params.toString()}`);
      }
      return api<DiffResponse>(
        `/api/repos/${owner}/${repo}/commits/${encodeURIComponent(oid!)}/diff${qs}`,
      );
    },
  });
};

export const historyKey = (ref: PrRefPayload, path: string, rev: string) =>
  ["history", prKey(ref), path, rev] as const;

/** The Blame panel's file-history list, up to `rev` (the scope's head-side rev). */
export const useHistory = (
  path: string | null,
  rev: string | null,
  enabled: boolean,
): UseQueryResult<HistoryPayload> => {
  const pr = useUi((state) => state.pr);
  const ready = enabled && pr !== null && path !== null && rev !== null;
  const query = useQuery({
    queryKey: ready ? historyKey(pr, path, rev) : ["history", "none"],
    enabled: ready,
    queryFn: () => {
      const params = new URLSearchParams({ path: path!, rev: rev! });
      return api<HistoryPayload>(`${prPath(pr!)}/history?${params}`);
    },
  });
  useArmClonePoll(query.data?.history === "shallow", query.dataUpdatedAt);
  return query;
};

export interface SearchParams {
  q: string;
  mode: SearchMode;
  ctx: number;
  scope: string;
  path: string | null;
  hideWhitespace: boolean;
}

/** `ctx` only affects `context`-mode results, so it's dropped from the other modes' keys. */
export const searchKey = (ref: PrRefPayload, p: SearchParams) =>
  [
    "search",
    prKey(ref),
    p.q,
    p.mode,
    p.mode === "context" ? p.ctx : null,
    p.scope,
    p.path,
    p.mode === "repo" ? null : p.hideWhitespace,
  ] as const;

export const useSearch = (p: SearchParams, enabled: boolean): UseQueryResult<SearchResponse> => {
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr ? searchKey(pr, p) : ["search", "none"],
    enabled: enabled && pr !== null && p.q.length > 0,
    placeholderData: keepPreviousData,
    queryFn: () => {
      const params = new URLSearchParams({ q: p.q, mode: p.mode });
      if (p.mode === "context") params.set("ctx", String(p.ctx));
      if (p.scope !== "head") params.set("scope", p.scope);
      if (p.path !== null) params.set("path", p.path);
      if (p.mode !== "repo" && p.hideWhitespace) params.set("ws", "hide");
      return api<SearchResponse>(`${prPath(pr!)}/search?${params}`);
    },
  });
};

export const mentionableKey = (ref: PrRefPayload, query: string) =>
  ["mentionable", prKey(ref), query] as const;

/**
 * @-mention candidates for the active PR: participants (author, commenters)
 * merged with the repo's mentionable users, narrowed by `query`. `query` is
 * only ever the popup's typed fragment (never the full textarea value), so
 * it produces a handful of distinct keys per PR — no separate debouncing
 * here, callers debounce before calling this (see `MentionAutocomplete.tsx`).
 * `staleTime` mirrors the server's own cache TTL: re-asking within it would
 * just hit the server's cache anyway.
 */
export const useMentionable = (
  query: string,
  enabled: boolean,
): UseQueryResult<MentionablePayload> => {
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr ? mentionableKey(pr, query) : (["mentionable", "none", query] as const),
    enabled: enabled && pr !== null,
    staleTime: 5 * 60_000,
    queryFn: () => {
      const params = query ? `?q=${encodeURIComponent(query)}` : "";
      return api<MentionablePayload>(`${prPath(pr!)}/mentionable${params}`);
    },
  });
};

export const userProfileKey = (login: string) => ["user-profile", login.toLowerCase()] as const;

/**
 * A GitHub user's hovercard profile, keyed by login (case-insensitively, to
 * share one cache entry no matter which comment/PR surfaced the name).
 * `staleTime` mirrors the server's own ~10-minute cache — re-hovering the
 * same author within it just hits React Query's cache, never a request.
 */
export const useUserProfile = (login: string | null): UseQueryResult<UserProfilePayload> =>
  useQuery({
    queryKey: userProfileKey(login ?? ""),
    enabled: login !== null && login.length > 0,
    staleTime: 10 * 60_000,
    queryFn: () => api<UserProfilePayload>(`/api/user/${encodeURIComponent(login!)}`),
  });

/**
 * How long the boot answer may hold the first paint. This call gates the whole
 * route (`usePrRoute`), so a server that accepts the connection and then stalls
 * used to leave a restored tab on "Opening…" indefinitely — no error, no retry,
 * nothing to click. Past the deadline the fetch aborts, the query errors, and the
 * route settles as "no CLI PR", which is the same answer an unreachable boot
 * endpoint deserves.
 */
export const BOOT_TIMEOUT_MS = 4000;

/** The PR the server pre-opened at launch (the no-arg fast path). */
export const useBoot = (enabled: boolean): UseQueryResult<BootPayload> =>
  useQuery({
    queryKey: ["boot"],
    enabled,
    staleTime: Infinity,
    queryFn: () => api<BootPayload>("/api/boot", { signal: AbortSignal.timeout(BOOT_TIMEOUT_MS) }),
    // A boot answered across an account switch is discarded while the
    // revision resyncs; asking again keeps the PR the CLI opened.
    retry: (failures: number, error: Error) =>
      error instanceof DiscardedResponseError && failures < 5,
    retryDelay: (failures: number) => 250 * 2 ** failures,
  });

/** The account auth state (status, login, source, host, device flow, credentialStorage). */
export const useAuth = (): UseQueryResult<AuthPayload> =>
  useQuery({
    queryKey: authKey,
    queryFn: () => api<AuthPayload>("/api/auth"),
    refetchInterval: (query) => {
      if (query.state.data?.device?.state === "pending") {
        return 1_000;
      }
      return query.state.data?.retryAfterMs ?? false;
    },
  });

/** Saved purr sessions plus the cwd repo's open PRs, for the landing list. */
export const useRecentPrs = (): UseQueryResult<RecentPrsPayload> =>
  useQuery({
    queryKey: ["recent-prs"],
    queryFn: () => api<RecentPrsPayload>("/api/prs/recent"),
  });

/**
 * The scoped PR search for the selector. `query` should already be debounced.
 *
 * Runs for EVERY query including the empty one, because under a repo/owner
 * chip the response is not only text hits: it carries the scope's open-PR
 * prefetch and the query-independent `yours` tier, which are exactly what an
 * empty query should list. Cheap to ask — the rules about which queries are
 * worth a gh spawn (digits-only, under two characters) live on the server,
 * where the spawning happens, so asking never costs GitHub budget.
 *
 * `keepPreviousData` holds the last results on screen while the next
 * keystroke's search is in flight, and `staleTime` mirrors the server cache.
 */
export const usePrSearch = (query: string, scope: string): UseQueryResult<SearchPrsPayload> =>
  useQuery({
    queryKey: ["pr-search", scope, query],
    // Previous results only bridge between two non-empty queries; a cleared
    // input must not keep showing (or flagging errors from) the last search.
    placeholderData: query.length > 0 ? keepPreviousData : undefined,
    staleTime: 60_000,
    // TanStack's signal is passed through so an unmounted selector (or a
    // superseded keystroke) actually CANCELS its request: the server watches the
    // same abort and releases the query's parked slot rather than searching for
    // nobody. See `coalesced` in src/search.ts.
    queryFn: ({ signal }) =>
      api<SearchPrsPayload>(
        `/api/prs/search?q=${encodeURIComponent(query)}&scope=${encodeURIComponent(scope)}`,
        { signal },
      ),
  });

/** What the PR dashboard's fetch varies on — a 1:1 mirror of `/api/prs/browse`'s
 * own query params (see src/browse.ts). */
export interface BrowseParams {
  scope: string;
  filter: PrInvolvement;
  state: "open" | "closed";
  sort: "updated-desc" | "created-desc";
  /** Only meaningful with `state: "closed"`. */
  recentlyClosed: boolean;
  /** The opt-in unresolved-thread count — only meaningful for `filter: "author"`. */
  unresolvedThreads: boolean;
}

export const browseKey = (params: BrowseParams) =>
  [
    "pr-browse",
    params.scope,
    params.filter,
    params.state,
    params.sort,
    params.recentlyClosed,
    params.unresolvedThreads,
  ] as const;

/**
 * `/api/prs/browse`'s URL for one page. Exported (not just used inside
 * `useBrowsePrs`) so "load more" — a plain imperative fetch, not another
 * cached query — builds the exact same URL with `after` added; one place
 * spells out the mapping from `BrowseParams` to query params.
 */
export const browseUrl = (params: BrowseParams, after?: string): string => {
  const search = new URLSearchParams({
    scope: params.scope,
    filter: params.filter,
    state: params.state,
    sort: params.sort,
  });
  if (params.recentlyClosed) search.set("recentlyClosed", "1");
  if (params.unresolvedThreads) search.set("unresolved", "1");
  if (after !== undefined) search.set("after", after);
  return `/api/prs/browse?${search.toString()}`;
};

/**
 * The PR dashboard's data source (design §3.5). `refetchInterval` is a
 * PARAMETER, not a constant, because the gating (visible + focused + budget
 * headroom) lives in the component — see `PrBrowser.tsx`'s
 * `useBrowseRefreshInterval`.
 */
export const useBrowsePrs = (
  params: BrowseParams,
  refetchInterval: number | false,
): UseQueryResult<BrowsePayload> =>
  useQuery({
    queryKey: browseKey(params),
    staleTime: 60_000,
    refetchInterval,
    // A filter click swaps the queryKey; without this the table would blank
    // to a loading state on every click instead of holding the last rows
    // until the new page lands — the same "degraded keeps rows" idea (§3.7)
    // extended to an ordinary in-flight fetch, not just a failed one.
    placeholderData: keepPreviousData,
    queryFn: () => api<BrowsePayload>(browseUrl(params)),
  });
