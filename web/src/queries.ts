import {
  type ActingAnswer,
  removeResetMutations,
  rereadActingWhere,
  resetScopedViewerQueries,
  useActingRevision,
  usePrRevisions,
} from "./queries/acting.ts";
import { projectSession } from "./queries/sessionMutations.ts";
import { useQueries, useQuery, type QueryClient } from "@tanstack/react-query";
import type {
  CommitChecksPayload,
  DiffFile,
  DiffResponse,
  PrRefPayload,
  RangeViewPayload,
  SessionPayload,
} from "@purr/api-types";
import { prApiPath } from "@purr/api-types";

import { useCallback, useContext, useEffect, useMemo } from "react";

import { assetProxyEntry } from "@purr/github-refs";

import { api, isPrScoped } from "./api.ts";
import type { CommentLinkContext } from "./lib/commentLinkTarget.ts";
import { deriveCourt, type CourtVerdict } from "./lib/court.ts";
import { NO_PARTICIPANT_KINDS, resolveMentionUrl } from "./lib/mentionLinks.ts";
import { MentionParticipantsContext } from "./queries/participants.ts";
import { DiffSurfaceContext } from "./lib/diffSurface.ts";
import { prRefKey } from "./lib/prRef.ts";
import type { SessionWithRanges } from "./lib/scope.ts";
import { identityFromSession } from "./lib/tabIdentity.ts";
import { closeTabFullPrefetch } from "./lib/fullPrefetch.ts";
import { closeTabReviewOwners } from "./lib/reviewOwners.ts";
import { dropViewReactionTab } from "./lib/viewReaction.ts";
import { queryClient } from "./queryClient.ts";
import { bumpClientEpoch, bumpEpoch, getClientEpoch, getEpoch } from "./queries/clientEpoch.ts";
import { getAccountRevision, getPreviousAccountRevision } from "./api.ts";
import { advanceReviewDemandOnAccountChange, closeTabReviewDemand } from "./lib/reviewDemand.ts";
import { dropQueuedIntents } from "./lib/reviewQueue.ts";
import { upsertTabIdentity, useUi } from "./store.ts";
import { pendingFor } from "./lib/pendingReview.ts";
import { closeTabSnapshot, nextEpochSnapshot } from "./queries/snapshot.ts";
import {
  sessionQuery,
  useSnapshotId,
  composeSession,
  openRangeScopes,
  useRangeViews,
  useCachedSession,
  useConsumerSession,
  useSession,
  SessionContext,
  extractSessionContext,
} from "./queries/session.ts";
import { reviewQuery, useReview, ReviewContext } from "./queries/review.ts";
import { notesQuery, useNotes } from "./queries/notes.ts";
import {
  diffQuery,
  diffQueryOptions,
  diffSnippetQuery,
  diffShapeQuery,
  bulkDiffQuery,
  diffBulkQuery,
  fetchBulkDiff,
  prefetchDiffs,
  shapesByPath,
  useDiff,
  useDiffArrivals,
  useScopeDiff,
  useDiffShapes,
  cachedDiff,
  cachedDiffFile,
  cachedDiffRowCount,
  cachedFresh,
  prefetchDiff,
  prefetchFullDiff,
  excerptQuery,
  useExcerptDiff,
  SNIPPET_CONTEXT,
  DIFF_PREFETCH_STALE_MS,
} from "./queries/diff.ts";

import {
  highlightQuery,
  highlightBulkQuery,
  highlightDisabledQuery,
  fetchHighlight,
  lacksHighlight,
  prefetchHighlights,
} from "./queries/highlight.ts";
import {
  movesQuery,
  moveComparisonQuery,
  movedSinceReviewQuery,
  movedSinceReviewComparisonQuery,
  invalidateMovedSinceReview,
  useMoves,
  useMoveComparison,
  useMovedSinceReview,
  useMovedSinceReviewComparison,
} from "./queries/moves.ts";

import { historyQuery, repoHistoryQuery, useHistory, useRepoHistory } from "./queries/history.ts";
import {
  fileBlameQuery,
  repoFileBlameQuery,
  useFileBlame,
  useRepoFileBlame,
} from "./queries/blame.ts";
import { blobQuery, prBlobQuery, repoBlobQuery, useBlob } from "./queries/blob.ts";
import { rawQuery, rawUrl } from "./queries/raw.ts";
import { patchQuery, patchUrl } from "./queries/patch.ts";
import {
  blobLinesQuery,
  useBlobLines,
  type BlobLinesRequest,
  type BlobLinesState,
} from "./queries/lines.ts";
import { lineMapQuery, fetchLineMap, useLineMaps, type LineMapLookup } from "./queries/linemap.ts";
import {
  lineBeforeQuery,
  fetchLineBefore,
  useCachedLineBefore,
  type LineBeforeAsk,
} from "./queries/lineBefore.ts";
import {
  lineHistoryQuery,
  lineHistoryStepQuery,
  useLineHistory,
  useLineHistoryStep,
  useArmClonePoll,
  type LineHistoryResult,
  type LineHistoryStep,
  type LineHistoryOptions,
} from "./queries/lineHistory.ts";
import {
  nextCommitQuery,
  repoNextCommitQuery,
  fetchNextCommit,
  commitDetailQuery,
  repoCommitDetailQuery,
  useCommitDetail,
  commitDiffQuery,
  repoCommitDiffQuery,
  useCommitDiff,
} from "./queries/commits.ts";
import {
  commentAnchorQuery,
  useCommentAnchor,
  type CommentAnchorTarget,
} from "./queries/commentAnchor.ts";
import { statusQuery, useStatus, STATUS_POLL_INTERVAL_MS } from "./queries/status.ts";
import { checksQuery, useChecks } from "./queries/checks.ts";
import { commitChecksQuery, useCommitChecks } from "./queries/commitChecks.ts";
import { activityQuery, useActivity } from "./queries/activity.ts";
import {
  identityQuery,
  useTabIdentities,
  useConfirmedPulls,
  computeIdentityInterval,
  identityRequestParam,
  MAX_IDENTITY_KEYS_PER_REQUEST,
  collectReferenceKeys,
} from "./queries/identity.ts";
import {
  connectivityQuery,
  useConnectivity,
  CONNECTIVITY_POLL_INTERVAL_MS,
} from "./queries/connectivity.ts";
import {
  cloneQuery,
  useClone,
  fetchCloneState,
  startCloneDeepen,
  cancelCloneDeepen,
  CLONE_POLL_INTERVAL_MS,
} from "./queries/clone.ts";
import { storageQuery, useStorage } from "./queries/storage.ts";
import {
  authQuery,
  CachedAuthContext,
  useAuth,
  useWebUrl,
  WebOriginContext,
} from "./queries/auth.ts";
import { bootQuery } from "./queries/boot.ts";

export {
  reviewQuery,
  useReview,
  ReviewContext,
  notesQuery,
  useNotes,
  highlightQuery,
  highlightBulkQuery,
  highlightDisabledQuery,
  fetchHighlight,
  prefetchHighlights,
  movesQuery,
  moveComparisonQuery,
  movedSinceReviewQuery,
  movedSinceReviewComparisonQuery,
  invalidateMovedSinceReview,
  useMoves,
  useMoveComparison,
  useMovedSinceReview,
  useMovedSinceReviewComparison,
  diffQuery,
  diffQueryOptions,
  diffSnippetQuery,
  diffShapeQuery,
  bulkDiffQuery,
  diffBulkQuery,
  fetchBulkDiff,
  prefetchDiffs,
  shapesByPath,
  useDiff,
  useDiffArrivals,
  useScopeDiff,
  useDiffShapes,
  cachedDiff,
  cachedDiffFile,
  cachedDiffRowCount,
  prefetchDiff,
  prefetchFullDiff,
  excerptQuery,
  useExcerptDiff,
  SNIPPET_CONTEXT,
  DIFF_PREFETCH_STALE_MS,
  historyQuery,
  repoHistoryQuery,
  useHistory,
  useRepoHistory,
  fileBlameQuery,
  repoFileBlameQuery,
  useFileBlame,
  useRepoFileBlame,
  blobQuery,
  prBlobQuery,
  repoBlobQuery,
  useBlob,
  rawQuery,
  rawUrl,
  patchQuery,
  patchUrl,
  blobLinesQuery,
  useBlobLines,
  lineMapQuery,
  fetchLineMap,
  useLineMaps,
  lineBeforeQuery,
  fetchLineBefore,
  useCachedLineBefore,
  lineHistoryQuery,
  lineHistoryStepQuery,
  useLineHistory,
  useLineHistoryStep,
  useArmClonePoll,
  nextCommitQuery,
  repoNextCommitQuery,
  fetchNextCommit,
  commitDetailQuery,
  repoCommitDetailQuery,
  useCommitDetail,
  commitDiffQuery,
  repoCommitDiffQuery,
  useCommitDiff,
  commentAnchorQuery,
  useCommentAnchor,
  statusQuery,
  useStatus,
  STATUS_POLL_INTERVAL_MS,
  checksQuery,
  useChecks,
  commitChecksQuery,
  useCommitChecks,
  activityQuery,
  useActivity,
  identityQuery,
  useTabIdentities,
  useConfirmedPulls,
  computeIdentityInterval,
  identityRequestParam,
  MAX_IDENTITY_KEYS_PER_REQUEST,
  collectReferenceKeys,
  connectivityQuery,
  useConnectivity,
  CONNECTIVITY_POLL_INTERVAL_MS,
  cloneQuery,
  useClone,
  fetchCloneState,
  startCloneDeepen,
  cancelCloneDeepen,
  CLONE_POLL_INTERVAL_MS,
  storageQuery,
  useStorage,
  authQuery,
  useAuth,
};
export type {
  BlobLinesRequest,
  BlobLinesState,
  LineMapLookup,
  LineBeforeAsk,
  LineHistoryResult,
  LineHistoryStep,
  LineHistoryOptions,
  CommentAnchorTarget,
};

import { keyArea, keyPr, prKey } from "./queries/keys.ts";

export * from "./queries/keys.ts";
export * from "./queries/merge.ts";
export * from "./queries/snapshot.ts";
export { bumpClientEpoch, bumpEpoch, getClientEpoch, getEpoch, cachedFresh, lacksHighlight };
export * from "./queries/dependencies.ts";
export * from "./queries/checkAnnotations.ts";
export * from "./queries/search.ts";
export * from "./queries/mentions.ts";
export * from "./queries/userProfile.ts";
export * from "./queries/boot.ts";
export * from "./queries/recentPrs.ts";
export * from "./queries/prSearch.ts";
export * from "./queries/browsePrs.ts";

export const fetchCommitChecks = (ref: PrRefPayload): Promise<CommitChecksPayload> =>
  api<CommitChecksPayload>(`${prApiPath(ref)}/commit-checks`);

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

export const useCommentLinkContext = (): CommentLinkContext => {
  const repo = useCommentRepo();
  const pr = useRoutedPr();
  const session = useSession();
  const origin = useContext(WebOriginContext) ?? undefined;
  const commits = session.data?.commits;
  const headFiles = session.data?.headFiles;
  const confirmedPulls = useConfirmedPulls(repo);
  return useMemo(
    () => ({
      origin,
      repo,
      number: pr?.number,
      revs: commits?.map((commit) => commit.oid) ?? [],
      paths: headFiles?.map((file) => file.path) ?? [],
      confirmedPulls,
    }),
    [origin, repo, pr?.number, commits, headFiles, confirmedPulls],
  );
};

/**
 * The raw `/range` fetch for a fetched scope (a commit range, or "since my
 * last review"); `null` for any other scope. The view query below is the
 * ordinary way in.
 */
import {
  closeTabRequestedRangeScopes,
  rangeViewQuery,
  fetchRangeView,
  rangeViewFailed,
  useRangeViewFailed,
} from "./queries/range.ts";

export { fetchRangeView, rangeViewQuery, rangeViewFailed, useRangeViewFailed };

/** Every view of `ref` the cache holds data for, by scope string. */
export const cachedRangeViews = (
  client: QueryClient,
  ref: PrRefPayload,
  session?: SessionPayload,
): Record<string, RangeViewPayload> => {
  const sess = session ?? client.getQueryData(sessionQuery(ref).queryKey);
  if (!sess) return {};
  const snapshotId = sess.snapshotId ?? "unbound";
  const ws = sess.mode;
  const scopes = new Set<string>();

  for (const rev of sess.sinceRevs ?? []) {
    scopes.add(`since:${rev}`);
  }
  for (const c of sess.commits ?? []) {
    scopes.add(c.oid);
  }
  const sessionRanges = (sess as SessionWithRanges).ranges;
  if (sessionRanges) {
    for (const scope of Object.keys(sessionRanges)) {
      scopes.add(scope);
    }
  }
  for (const scope of openRangeScopes(ref)) {
    scopes.add(scope);
  }

  const views: Record<string, RangeViewPayload> = {};
  for (const scope of scopes) {
    const def = rangeViewQuery(ref, snapshotId, scope, ws);
    const data = client.getQueryData(def.queryKey) ?? sessionRanges?.[scope];
    if (data !== undefined) views[scope] = data;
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

export {
  sessionQuery,
  useSnapshotId,
  composeSession,
  openRangeScopes,
  useRangeViews,
  useCachedSession,
  useConsumerSession,
  useSession,
  SessionContext,
  extractSessionContext,
  type SessionWithRanges,
};
export const sessionQueryOptions = sessionQuery;

/** `ref`'s session as readers see it, from the cache: the stored payload, its cached views, and its pending review writes. */
export const cachedSession = (
  client: QueryClient,
  ref: PrRefPayload,
): SessionWithRanges | undefined => {
  const session = client.getQueryData(sessionQuery(ref).queryKey);
  if (!session) return undefined;
  return composeSession(
    projectSession(client, ref, session),
    cachedRangeViews(client, ref, session),
    pendingFor(ref),
  );
};

/** `ref`'s session as the server has it: the stored payload and its cached views, without pending review writes. */
export const serverCachedSession = (
  client: QueryClient,
  ref: PrRefPayload,
): SessionWithRanges | undefined => {
  const session = client.getQueryData(sessionQuery(ref).queryKey);
  if (!session) return undefined;
  return composeSession(session, cachedRangeViews(client, ref, session));
};

/**
 * A `markdown()`-ready `resolveUrl`, aware of THIS PR's own confirmed actor data
 * (`MentionParticipantsContext`, derived once at the app's root from the cached review and
 * session — no observer here). Every comment, PR body, preview and CI summary passes this
 * rather than relying on `markdown()`'s own well-known-bots-only default — see
 * `lib/mentionLinks.ts`'s module doc for why the difference matters (a real human/org
 * account whose login collides with a well-known bot's). A commit surface reads no PR's
 * participants.
 */
export const useMentionUrlResolver = (): ((login: string) => string | undefined) => {
  const shared = useContext(MentionParticipantsContext);
  const surface = useContext(DiffSurfaceContext);
  const participantKinds =
    shared === null || surface.kind === "commit" ? NO_PARTICIPANT_KINDS : shared;
  const webUrl = useWebUrl();
  return useCallback(
    (login: string) => resolveMentionUrl(login, participantKinds, webUrl),
    [participantKinds, webUrl],
  );
};

/**
 * The epoch and mutation part of an account reset: the non-PR epoch and
 * mutations (but auth writes), and those of the PRs `owns` accepts (every PR
 * by default) with their snapshot notices. A PR's acting query and switch
 * are never touched (`isActingKey`).
 */
export const nextEpoch = (owns: (pr: string) => boolean = () => true): void => {
  bumpClientEpoch();
  const prs = new Set<string>();
  for (const query of queryClient.getQueryCache().getAll()) {
    const pr = keyPr(query.queryKey);
    if (pr !== null) prs.add(pr);
  }
  for (const mutation of queryClient.getMutationCache().getAll()) {
    const pr = mutation.options.mutationKey ? keyPr(mutation.options.mutationKey) : null;
    if (pr !== null) prs.add(pr);
  }
  for (const pr of prs) if (owns(pr)) bumpClientEpoch(pr);
  removeResetMutations(true, owns);
  nextEpochSnapshot(owns);
};

/**
 * The PRs the default account serves as a global change starts: every PR but
 * those whose acting answer names another revision than the previous global
 * one. A PR with no answer (none read yet, it could not be read, or PR
 * scoping is not installed) follows the default. Taken once, before any
 * re-read moves an answer.
 *
 * A second change (B to C) while the first one's (A to B) re-reads are in
 * flight finds those PRs still answering A, so it leaves them out; the first
 * change already reset them. Nothing of C's is missed: each re-read is
 * joined, not cancelled, and `adoptActing` runs that PR's own `resetPr`
 * when it lands on another revision. One that still answers B is corrected
 * by its first response stamped with C, whose mismatch re-reads the answer.
 */
const servedByDefault = (previousRevision: string | null): ((pr: string) => boolean) => {
  const elsewhere = new Set<string>();
  for (const query of queryClient.getQueryCache().getAll()) {
    if (keyArea(query.queryKey) !== "acting") continue;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the acting key holds the acting answer
    const answer = query.state.data as ActingAnswer | undefined;
    const pr = keyPr(query.queryKey);
    if (
      pr !== null &&
      answer !== undefined &&
      query.state.status !== "error" &&
      answer.revision !== previousRevision
    )
      elsewhere.add(pr);
  }
  return (pr) => !elsewhere.has(pr);
};

export const closeTab = (pr: string): void => {
  void queryClient.cancelQueries({ predicate: (query) => keyPr(query.queryKey) === pr });
  queryClient.removeQueries({ predicate: (query) => keyPr(query.queryKey) === pr });
  for (const mutation of queryClient.getMutationCache().findAll({
    predicate: (m) => m.options.mutationKey !== undefined && keyPr(m.options.mutationKey) === pr,
  })) {
    queryClient.getMutationCache().remove(mutation);
  }
  closeTabSnapshot(pr);
  closeTabReviewDemand(pr);
  closeTabReviewOwners(pr);
  closeTabFullPrefetch(pr);
  closeTabRequestedRangeScopes(pr);
  dropViewReactionTab(pr);
};

/**
 * A global account change: resets global state, and the PRs the default
 * account served (`servedByDefault`). A PR served by another identity keeps
 * its queries, mutations, intents, review demand and epoch; its own reset is
 * `resetPr`, which `adoptActing` starts when a re-read moves its revision.
 */
export const handleAccountRevisionChange = async (): Promise<void> => {
  const hadBoot = queryClient
    .getQueryCache()
    .findAll({ queryKey: ["global", "boot"] })
    .some((q) => q.state.data !== undefined);
  const revision = getAccountRevision();
  const previousRevision = getPreviousAccountRevision();
  const owns = servedByDefault(previousRevision);
  const ownsKey = (key: readonly unknown[]): boolean => {
    const pr = keyPr(key);
    return pr === null || owns(pr);
  };
  advanceReviewDemandOnAccountChange(owns);
  // Advance the client epoch and release claims before account reset hooks.
  nextEpoch(owns);
  // Phase 3: clean up account-specific queries via the shared reset helper.
  // The PRs the default account served follow it: their acting answers are
  // read again before any wait, so a second quick change cannot skip it; a
  // re-read in flight is joined, never cancelled (requests are waiting on it).
  const completed = await resetScopedViewerQueries({
    ownsKey,
    nextRevision: revision,
    stillCurrent: () => getAccountRevision() === revision,
    beforeCancel: () => {
      void rereadActingWhere((query) => ownsKey(query.queryKey));
    },
    invalidateMode: "after-remove",
  });
  if (!completed) return;
  dropQueuedIntents(owns);
  if (hadBoot) {
    void queryClient.fetchQuery({ ...bootQuery(), staleTime: 0 }).catch(() => {});
  }
};

/**
 * Resolves an image URL: absolute URLs pass through; relative URLs are resolved
 * to the PR-scoped raw blob endpoint.
 */
/** A transparent pixel: an image whose snapshot is not known yet requests nothing. */
const PENDING_IMAGE_URL =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

export const useImageUrlResolver = (): ((url: string) => string) => {
  const pr = useRoutedPr();
  const boot = useQuery({ ...bootQuery(), enabled: false });
  // The app root's auth answer (no observer of its own here).
  const auth = useContext(CachedAuthContext);
  // The configured host as spelled (`AuthPayload.host`), never the navigation origin: the
  // proxy's eligibility is decided by host. From the auth answer, else boot (which extends
  // it); with neither nothing is guessed: user-content images stay eligible, and an
  // attachment waits for the host.
  const accountHost = auth?.host ?? boot.data?.host ?? "";
  const snapshotId = useSnapshotId(pr, { enabled: false });
  // The account revision a token-bearing attachment is fetched as, which its URL names
  // (`acct`) so the browser's cache never serves it to another account or credential: the
  // PR's acting answer (its bound account, or the default for an unbound PR), else the auth
  // answer's with no PR. While the default is signed out, the acting answer counts only
  // while it stands (a PR bound to a working account still has one); one being re-read, or
  // refused (401) with the answer before it kept, gives way to the auth answer's.
  // Undefined while unknown: the image waits rather than guess.
  const acting = useActingRevision(pr);
  const acct = !(pr && isPrScoped())
    ? auth?.revision
    : auth?.state === "signed-out"
      ? ((acting.stands ? acting.revision : undefined) ?? auth.revision)
      : acting.revision;
  return useCallback(
    (url: string) => {
      let parsed: URL | null = null;
      try {
        parsed = new URL(url);
      } catch {
        parsed = null;
      }
      // An attachment may be private: until the account host is known, whether it is proxied
      // and goes with a token isn't, so it waits rather than load from its host directly.
      const attachment = parsed?.pathname.startsWith("/user-attachments/") === true;
      if (attachment && accountHost === "") return PENDING_IMAGE_URL;
      const entry = parsed ? assetProxyEntry(parsed, accountHost) : null;
      if (parsed && entry) {
        const proxied = `/api/asset-proxy?url=${encodeURIComponent(url)}${
          pr ? `&pr=${encodeURIComponent(prKey(pr))}` : ""
        }`;
        // An attachment that goes without a token names no account (`acct=`), which also
        // keeps it off any URL an older version cached it under.
        if (entry.sendToken) {
          return acct === undefined
            ? PENDING_IMAGE_URL
            : `${proxied}&acct=${encodeURIComponent(acct)}`;
        }
        return attachment ? `${proxied}&acct=` : proxied;
      }
      if (/^https?:\/\//i.test(url)) return url;
      if (!pr) return url;
      // The raw route is snapshot-bound: before the session pin is known there
      // is no snapshot to ask for, so the image waits rather than fetching head.
      if (snapshotId === undefined) return PENDING_IMAGE_URL;
      const cleanPath = url.replace(/^\.?\//, "");
      const snapshotParam =
        snapshotId && snapshotId !== "unbound" ? `&snapshot=${encodeURIComponent(snapshotId)}` : "";
      return `${prApiPath(pr)}/raw?path=${encodeURIComponent(cleanPath)}&rev=head${snapshotParam}`;
    },
    [pr, accountHost, snapshotId, acct],
  );
};

/**
 * Projected line-level coverage for the current scope.
 */
export {
  marksQuery,
  marksQueryOptions,
  useLineWritesIn,
  useMarks,
  composedMarks,
  invalidateMarks,
} from "./queries/marks.ts";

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
 * source purr has, and free: disabled observers read the cache without
 * initiating fetches; they only read what `useSession` already put there while
 * that tab was active. The merge is newest-wins and no-ops by reference, so a
 * tab whose snapshot already says the same thing costs nothing.
 */
export const useSessionIdentities = (tabs: readonly PrRefPayload[]): void => {
  const account = usePrRevisions(tabs);
  const sessionQueries = useMemo(
    () => tabs.map((tab) => ({ ...sessionQuery(tab), enabled: false })),
    [tabs, account],
  );
  const results = useQueries({ queries: sessionQueries });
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
 * (in strip order) that does, else null. Disabled observers over EVERY open tab
 * (no fetch of their own). Exists because the tab card's viewer-relative wording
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
  const account = usePrRevisions(tabs);
  const sessionQueries = useMemo(
    () => tabs.map((tab) => ({ ...sessionQuery(tab), enabled: false })),
    [tabs, account],
  );
  const results = useQueries({ queries: sessionQueries });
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
 * Reading through disabled observers of the canonical definitions is
 * deliberate: this NEVER fetches on its
 * own (that would defeat the "cost stays inside the tab's own budget" design)
 * — it only reads whatever `useSession`/`useReview` already put in the cache
 * while that tab was actually open, reactively (a cache update while the
 * dashboard is visible re-renders this too), through disabled observers that
 * initiate no fetches of their own.
 */
export const useOpenTabCourtVerdicts = (
  refs: readonly PrRefPayload[],
  /** The logins that count as you (`useYou`): the same stable array across renders. */
  you: readonly string[],
): ReadonlyMap<string, CourtVerdict> => {
  const account = usePrRevisions(refs);
  const sessionQueries = useMemo(
    () => refs.map((ref) => ({ ...sessionQuery(ref), enabled: false })),
    [refs, account],
  );
  const sessions = useQueries({ queries: sessionQueries });
  const reviewQueries = useMemo(
    () => refs.map((ref) => ({ ...reviewQuery(ref), enabled: false })),
    [refs, account],
  );
  const reviews = useQueries({ queries: reviewQueries });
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
          you,
        }),
      );
    });
    return verdicts;
    // `sessions`/`reviews` are fresh arrays every render; their own data is
    // what matters, same convention as `useLineMaps` above.
    // oxlint-disable-next-line react-hooks/exhaustive-deps
  }, [refs, you, dataSignature(sessions), dataSignature(reviews)]);
};
