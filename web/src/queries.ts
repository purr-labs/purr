import { useQuery, keepPreviousData, type UseQueryResult } from "@tanstack/react-query";
import type {
  BootPayload,
  DiffResponse,
  LabelsPayload,
  PrRefPayload,
  RecentPrsPayload,
  ReviewPayload,
  SearchPrsPayload,
  SessionPayload,
} from "@purr/api-types";

import { api } from "./api.ts";
import { useUi } from "./store.ts";

/** The path prefix every PR-scoped API route lives under. */
export const prPath = ({ owner, repo, number }: PrRefPayload): string =>
  `/api/pr/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;

const prKey = ({ owner, repo, number }: PrRefPayload): string => `${owner}/${repo}#${number}`;

export const sessionKey = (ref: PrRefPayload) => ["session", prKey(ref)] as const;
export const reviewKey = (ref: PrRefPayload) => ["review", prKey(ref)] as const;
export const labelsKey = (ref: PrRefPayload) => ["labels", prKey(ref)] as const;

export const fetchReview = (ref: PrRefPayload): Promise<ReviewPayload> =>
  api<ReviewPayload>(`${prPath(ref)}/review`);

export const useSession = (): UseQueryResult<SessionPayload> => {
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr ? sessionKey(pr) : ["session", "none"],
    enabled: pr !== null,
    queryFn: () => api<SessionPayload>(`${prPath(pr!)}/session`),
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
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr ? reviewKey(pr) : ["review", "none"],
    enabled: pr !== null,
    queryFn: () => fetchReview(pr!),
  });
};

/** Every purr-local label in the PR, resolved fresh against head/known commits. */
export const useLabels = (): UseQueryResult<LabelsPayload> => {
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr ? labelsKey(pr) : ["labels", "none"],
    enabled: pr !== null,
    queryFn: () => api<LabelsPayload>(`${prPath(pr!)}/labels`),
  });
};

/** The diff for one file — each split panel queries its own `path`. */
export const useDiff = (path: string | null): UseQueryResult<DiffResponse> => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const context = useUi((state) => state.context);
  const booted = useUi((state) => state.booted);
  const hideWhitespace = useUi((state) => state.hideWhitespace);
  return useQuery({
    // `hideWhitespace` in the key keeps the two variants cached separately,
    // so toggling never evicts or refetches the other one.
    queryKey: ["diff", pr ? prKey(pr) : "none", scope, path, context, hideWhitespace],
    enabled: pr !== null && booted && path !== null && scope !== "overview",
    placeholderData: keepPreviousData,
    queryFn: () => {
      const params = new URLSearchParams({ path: path!, context: String(context) });
      if (scope !== "head") params.set("commit", scope);
      if (hideWhitespace) params.set("ws", "hide");
      return api<DiffResponse>(`${prPath(pr!)}/diff?${params}`);
    },
  });
};

/** The PR the server pre-opened at launch (the no-arg fast path). */
export const useBoot = (enabled: boolean): UseQueryResult<BootPayload> =>
  useQuery({
    queryKey: ["boot"],
    enabled,
    staleTime: Infinity,
    queryFn: () => api<BootPayload>("/api/boot"),
  });

/** Saved purr sessions plus the cwd repo's open PRs, for the landing list. */
export const useRecentPrs = (): UseQueryResult<RecentPrsPayload> =>
  useQuery({
    queryKey: ["recent-prs"],
    queryFn: () => api<RecentPrsPayload>("/api/prs/recent"),
  });

/**
 * The gh-backed PR search for the selector. `query` should already be
 * debounced; recents answer the empty query, so this only runs with text.
 * `keepPreviousData` holds the last results on screen while the next
 * keystroke's search is in flight, and `staleTime` mirrors the server cache.
 */
export const usePrSearch = (query: string): UseQueryResult<SearchPrsPayload> =>
  useQuery({
    queryKey: ["pr-search", query],
    enabled: query.length > 0,
    // Previous results only bridge between two non-empty queries; a cleared
    // input must not keep showing (or flagging errors from) the last search.
    placeholderData: query.length > 0 ? keepPreviousData : undefined,
    staleTime: 30_000,
    queryFn: () => api<SearchPrsPayload>(`/api/prs/search?q=${encodeURIComponent(query)}`),
  });
