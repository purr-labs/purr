import { useState } from "react";
import { useAccountRevision } from "./account.ts";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { AuthPayload, GhAccountsPayload, PrRefPayload } from "@purr/api-types";
import { api, DiscardedResponseError, getAccountRevision, post } from "../api.ts";
import { authKeychainRetryKey, runExclusive, useInflight } from "../lib/inflight.ts";
import { useActing } from "./acting.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { authKey, ghAccountsKey } from "./keys.ts";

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
      return false;
    },
    terminal: () => false,
  });

export const useAuth = (): UseQueryResult<AuthPayload> => {
  useAccountRevision();
  return useQuery(authQuery());
};

/**
 * What write rows name as "as @login" while signed in, else null: the PR's
 * tab identity for a PR's row (spec §7), the active identity's login with no
 * PR, or while the PR's acting answer names no identity (an unbound PR, which
 * the default serves) or is not known yet.
 */
export const useActingLogin = (pr?: PrRefPayload | null): string | null => {
  const auth = useAuth().data;
  const acting = useActing(pr ?? null);
  if (auth?.state !== "signed-in") return null;
  return acting?.login ?? auth.login;
};

/** gh's own accounts for the host: what "Use GitHub CLI" offers as choices. */
export const ghAccountsQuery = (): QueryDef<
  GhAccountsPayload,
  DefaultError,
  ReturnType<typeof ghAccountsKey>
> =>
  defineQuery({
    class: "on-demand",
    account: "viewer",
    queryKey: ghAccountsKey(),
    staleTime: 0,
    retry: false,
    queryFn: ({ signal }) => api<GhAccountsPayload>("/api/auth/gh-accounts", { signal }),
  });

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

export function useKeychainRetry(opts?: { onSuccess?: () => void }) {
  const [error, setError] = useState<string | null>(null);
  const mutation = useAuthMutation(
    () => post<AuthPayload>("/api/auth/keychain-retry"),
    (_previous, data) => data,
  );
  const busy = useInflight(authKeychainRetryKey);

  const retry = async (): Promise<void> => {
    setError(null);
    try {
      await runExclusive(authKeychainRetryKey, async () => {
        await mutation.mutateAsync();
        opts?.onSuccess?.();
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to retry keychain access");
    }
  };

  return { retry, busy, error };
}
