import { useQuery, keepPreviousData, type UseQueryResult } from "@tanstack/react-query";
import type { CommentsPayload, DiffFile, SessionPayload } from "@purr/api-types";

import { api } from "./api.ts";
import { useUi } from "./store.ts";

export const sessionKey = ["session"] as const;
export const commentsKey = ["comments"] as const;

export const fetchComments = (): Promise<CommentsPayload> => api<CommentsPayload>("/api/comments");

export const useSession = (): UseQueryResult<SessionPayload> =>
  useQuery({ queryKey: sessionKey, queryFn: () => api<SessionPayload>("/api/session") });

export const useComments = (): UseQueryResult<CommentsPayload> =>
  useQuery({
    queryKey: commentsKey,
    queryFn: () => fetchComments().catch((): CommentsPayload => ({ review: [], issue: [] })),
  });

export const useDiff = (): UseQueryResult<DiffFile[]> => {
  const scope = useUi((state) => state.scope);
  const path = useUi((state) => state.path);
  const context = useUi((state) => state.context);
  const booted = useUi((state) => state.booted);
  return useQuery({
    queryKey: ["diff", scope, path, context],
    enabled: booted && path !== null && scope !== "overview",
    placeholderData: keepPreviousData,
    queryFn: () => {
      const params = new URLSearchParams({ path: path!, context: String(context) });
      if (scope !== "head") params.set("commit", scope);
      return api<DiffFile[]>(`/api/diff?${params}`);
    },
  });
};
