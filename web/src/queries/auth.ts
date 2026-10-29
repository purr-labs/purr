import { useAccountRevision } from "./account.ts";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { AuthPayload } from "@purr/api-types";
import { api, DiscardedResponseError, getAccountRevision } from "../api.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { authKey } from "./keys.ts";

export const authQuery = (): QueryDef<AuthPayload, DefaultError, ReturnType<typeof authKey>> =>
  defineQuery({
    class: "live",
    account: "viewer",
    queryKey: authKey(),
    queryFn: ({ signal }) => api<AuthPayload>("/api/auth", { signal }),
    refetchInterval: (query) => {
      if (query.state.data?.device?.state === "pending") {
        return 1_000;
      }
      return query.state.data?.retryAfterMs ?? false;
    },
    terminal: () => false,
  });

export const useAuth = (): UseQueryResult<AuthPayload> => {
  useAccountRevision();
  return useQuery(authQuery());
};

/** Authentication writes share one scope so their server-side order is preserved. */
export function useAuthMutation<T>(
  mutationFn: () => Promise<T>,
  apply: (previous: AuthPayload, result: T) => AuthPayload,
) {
  const client = useQueryClient();
  const mutation = useMutation({
    mutationKey: ["auth", "write"],
    scope: { id: "auth" },
    mutationFn: (revision: string | null) => {
      if (revision !== getAccountRevision()) {
        throw new DiscardedResponseError("Account changed before authentication was dispatched");
      }
      return mutationFn();
    },
    onMutate: async (revision) => {
      await client.cancelQueries({ queryKey: authKey() });
      return { revision };
    },
    onSuccess: (result, _variables, context) => {
      if (context?.revision !== getAccountRevision()) return;
      client.setQueryData<AuthPayload>(authKey(), (previous) =>
        previous === undefined ? undefined : apply(previous, result),
      );
    },
    onSettled: () => {
      if (client.isMutating({ mutationKey: ["auth", "write"] }) === 1) {
        void client.invalidateQueries({ queryKey: authKey() });
      }
    },
  });
  return { ...mutation, mutateAsync: () => mutation.mutateAsync(getAccountRevision()) };
}
