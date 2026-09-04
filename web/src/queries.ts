import { useQuery, keepPreviousData, type UseQueryResult } from "@tanstack/react-query";
import type {
  BootPayload,
  CommentsPayload,
  DiffFile,
  PrRefPayload,
  RecentPrsPayload,
  SessionPayload,
} from "@purr/api-types";

import { api } from "./api.ts";
import { useUi } from "./store.ts";

/** The path prefix every PR-scoped API route lives under. */
export const prPath = ({ owner, repo, number }: PrRefPayload): string =>
  `/api/pr/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${number}`;

const prKey = ({ owner, repo, number }: PrRefPayload): string => `${owner}/${repo}#${number}`;

export const sessionKey = (ref: PrRefPayload) => ["session", prKey(ref)] as const;
export const commentsKey = (ref: PrRefPayload) => ["comments", prKey(ref)] as const;

export const fetchComments = (ref: PrRefPayload): Promise<CommentsPayload> =>
  api<CommentsPayload>(`${prPath(ref)}/comments`);

export const useSession = (): UseQueryResult<SessionPayload> => {
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr ? sessionKey(pr) : ["session", "none"],
    enabled: pr !== null,
    queryFn: () => api<SessionPayload>(`${prPath(pr!)}/session`),
  });
};

export const useComments = (): UseQueryResult<CommentsPayload> => {
  const pr = useUi((state) => state.pr);
  return useQuery({
    queryKey: pr ? commentsKey(pr) : ["comments", "none"],
    enabled: pr !== null,
    queryFn: () => fetchComments(pr!).catch((): CommentsPayload => ({ review: [], issue: [] })),
  });
};

export const useDiff = (): UseQueryResult<DiffFile[]> => {
  const pr = useUi((state) => state.pr);
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const context = useUi((state) => state.context);
  const booted = useUi((state) => state.booted);
  return useQuery({
    queryKey: ["diff", pr ? prKey(pr) : "none", scope, path, context],
    enabled: pr !== null && booted && path !== null && scope !== "overview",
    placeholderData: keepPreviousData,
    queryFn: () => {
      const params = new URLSearchParams({ path: path!, context: String(context) });
      if (scope !== "head") params.set("commit", scope);
      return api<DiffFile[]>(`${prPath(pr!)}/diff?${params}`);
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
