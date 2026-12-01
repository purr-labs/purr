import { useCallback, useState } from "react";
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
import { youOf } from "../lib/you.ts";
import { rereadActing, useActing } from "./acting.ts";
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
 * The logins that count as you, `youOf(auth, viewer)` over the cached auth
 * answer: the server's set while two or more identities can act, else
 * `[viewer]`. Read as `useAuth` reads it (its key carries the current account
 * revision, so the options are built per render under it), but through a
 * disabled observer that fetches nothing: the auth query is `live`
 * (`staleTime` 0), so an enabled observer mounting with a surface (the
 * dashboard, the sessions menu) would ask `GET /api/auth` again each time and
 * change the request log. Stable across renders while its inputs are, with
 * no memo of its own: `youOf` returns the same array for the same `auth.you`
 * (kept by structural sharing) or login.
 */
export const useYou = (viewer: string | null): readonly string[] => youOf(useCachedAuth(), viewer);

/**
 * The auth answer as cached, read through a disabled observer (see `useYou`): what a surface that
 * only needs to know the stored identities, or whether two or more can act (`you`), reads.
 */
export const useCachedAuth = (): AuthPayload | undefined => {
  useAccountRevision();
  return useQuery({ ...authQuery(), enabled: false }).data;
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

/**
 * "Check again" for an identity's needs-authorising orgs (spec §7): asks the
 * server to re-read the identity's reach now (`POST
 * /api/auth/identities/reach-refresh`, the one explicit click that may build
 * a credential), then reads the auth answer and every acting answer again,
 * whose `needsAuthorising` follow the same snapshot. Its own lane, not the
 * auth writes' scope: a check can take up to the server's refresh deadline,
 * and sign-in, Use and Disconnect must not wait behind it. `refresh`
 * resolves whether the check landed, after the re-reads, so a view asks the
 * re-read answers whether an org still needs authorizing; `clearResult`
 * forgets the last error once a view has reported it. Only used by the
 * multi-identity chunk: with one identity nothing needs authorizing.
 */
export const useRefreshIdentityReach = (): {
  refresh: (userId: string) => Promise<boolean>;
  busyUserId: string | null;
  error: string | null;
  clearResult: () => void;
} => {
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationKey: ["identity-reach", "refresh"],
    mutationFn: (userId: string) =>
      post<AuthPayload>("/api/auth/identities/reach-refresh", { userId }),
    onSuccess: () =>
      Promise.all([client.invalidateQueries({ queryKey: authKey() }), rereadActing()]),
  });
  const refresh = async (userId: string): Promise<boolean> => {
    setError(null);
    try {
      await mutation.mutateAsync(userId);
      return true;
    } catch (err) {
      // An answer for an account that has since changed: nothing to show.
      if (!(err instanceof DiscardedResponseError)) {
        setError(err instanceof Error ? err.message : "Couldn't check again");
      }
      return false;
    }
  };
  // Stable, so a view's effect that reports the error runs once per error.
  const clearResult = useCallback(() => setError(null), []);
  return {
    refresh,
    busyUserId: mutation.isPending ? (mutation.variables ?? null) : null,
    error,
    clearResult,
  };
};

/**
 * Keychain Try again (`POST /api/auth/keychain-retry`, the one explicit click
 * that reads the keychain again). `retry` resolves whether the retry was
 * answered; a refused-again keychain is an answer, which the auth and acting
 * answers then name. A failure to post sets `error` and calls `onError`, which
 * reaches a caller that has unmounted by then (a toast's Try again).
 */
export function useKeychainRetry(opts?: {
  onSuccess?: () => void;
  /** The answer itself, for a caller that has unmounted by the time it arrives. */
  onAnswer?: (answer: AuthPayload) => void;
  onError?: (message: string) => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const mutation = useAuthMutation(
    () => post<AuthPayload>("/api/auth/keychain-retry"),
    (_previous, data) => data,
  );
  const busy = useInflight(authKeychainRetryKey);

  const retry = async (): Promise<boolean> => {
    setError(null);
    try {
      await runExclusive(authKeychainRetryKey, async () => {
        const answer = await mutation.mutateAsync();
        opts?.onAnswer?.(answer);
        opts?.onSuccess?.();
      });
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to retry keychain access";
      setError(message);
      opts?.onError?.(message);
      return false;
    }
  };

  return { retry, busy, error };
}
