import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { useAccountRevision } from "./account.ts";
import {
  useMutation,
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryResult,
} from "@tanstack/react-query";
import { webUrl, type WebUrlBuilder } from "@purr/github-refs";
import type { AuthPayload, GhAccountsPayload, PrActingPayload } from "@purr/api-types";
import { api, ApiError, DiscardedResponseError, getAccountRevision, post } from "../api.ts";
import { authKeychainRetryKey, runExclusive, useInflight } from "../lib/inflight.ts";
import { youOf } from "../lib/you.ts";
import { useUi, type UiState } from "../store.ts";
import { ActivePrActingContext, actingOf, rereadActing } from "./acting.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { useResolvedPr } from "./resolve.ts";
import { authKey, ghAccountsKey, prKey, usageKey } from "./keys.ts";

import { scopePr, type PrTab } from "../lib/prRef.ts";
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
 * The cached auth answer (`useCachedAuth`), observed once by `PrRevisionProvider` at the app's
 * root and handed to repeated rows (write labels, identity tags), so a row adds no observer of
 * its own. `null` outside the provider; `undefined` while nothing is cached.
 */
export const CachedAuthContext = createContext<AuthPayload | undefined | null>(null);

/**
 * The host's web origin (`AuthPayload.webOrigin`), what links are built from and compared
 * against: provided once at the app's root by `PrRevisionProvider` from the same cached auth
 * answer as `CachedAuthContext` (a row adds no observer). `undefined` while unknown (never
 * github.com); `null` outside the provider.
 */
export const WebOriginContext = createContext<string | undefined | null>(null);

/**
 * Builds web links on the host's origin (`WebOriginContext`): stable while the origin is, and
 * `undefined` while it is unknown, so a caller renders text or offers no action instead of
 * guessing a host. Reads the context only (no observer); outside the app's root (no provider)
 * it is `undefined`.
 */
export const useWebUrl = (): WebUrlBuilder | undefined => {
  const origin = useContext(WebOriginContext) ?? undefined;
  const webLinks = useUi((state) => state.pr?.webLinks);
  return useMemo(
    () =>
      origin === undefined || webLinks === false
        ? undefined
        : (path: string) => webUrl(origin, path),
    [origin, webLinks],
  );
};

/**
 * Whether the server serves the PR as another identity than the default
 * account: its acting answer names an identity whose revision is not the
 * global one (the default's).
 */
export const servedByAnotherIdentity = (
  acting: PrActingPayload | undefined,
  globalRevision: string | null,
): boolean =>
  acting !== undefined && acting.identityKey !== null && acting.revision !== globalRevision;

/**
 * What write rows name as "as @login" when two or more identities are
 * configured, else null: the PR's tab identity for a PR's row (spec §8.2), or
 * the active identity's login when no PR or tab identity is bound yet. With a
 * single identity signed in, returns null so write controls take no extra
 * horizontal real estate. While the default account is signed out, only a PR
 * another identity serves names one. Observes nothing: the auth answer comes
 * from `CachedAuthContext` and the active PR's acting answer from
 * `ActivePrActingContext` (both provided by `PrRevisionProvider`), so a row
 * per thread adds no observer. A PR other than the active one reads its
 * cached answer.
 */
export const useActingLogin = (pr?: PrTab | null): string | null => {
  const auth = useContext(CachedAuthContext) ?? undefined;
  const active = useContext(ActivePrActingContext);
  if (auth === undefined) return null;
  if (pr?.needsAccount === false) return null;
  const acting =
    pr === undefined || pr === null
      ? undefined
      : active !== null && (active.ref === pr || active.pr === prKey(pr))
        ? active.acting
        : actingOf(pr);
  const multiIdentity = (auth.identities?.length ?? 0) >= 2 || (acting?.choices.length ?? 0) > 0;
  if (!multiIdentity) return null;
  if (auth.state === "signed-in") return acting?.login ?? auth.login;
  // Read, not observed: a move of the global revision re-keys the auth answer, which re-renders.
  return servedByAnotherIdentity(acting, getAccountRevision()) ? (acting?.login ?? null) : null;
};

/**
 * What the change on screen asks of an account: an account (`needs-account`; with no change on
 * screen too), none (`no-account`: a change a local provider serves), or nothing yet (`opening`:
 * a restored tab while the boot answer may still name another change to open, or one restored with
 * its locator alone, while the server reads what it names; a ref it does not resolve, or a read
 * that failed, needs one as any other change). The change's own `needsAccount` decides, as the
 * server sent it. Every notice about the default account stands on this value: none is shown over
 * a change that needs no account.
 */
export type AccountRequirement = "needs-account" | "no-account" | "opening";

/** The change on screen: the PR, or the one a commit view was opened from. */
const screenChange = (state: UiState): PrTab | null =>
  (state.activeCommit === null ? state.pr : scopePr(state.activeCommit.scope)) ?? null;

/** Whether a restored tab stands on screen before the boot answer has settled the route. */
const onProvisionalTab = (state: UiState): boolean =>
  !state.routeSettled && state.pr !== null && state.activeCommit === null;

/**
 * Whether the change on screen needs no account, as its held ref says, with no read. False while
 * a tab known by its locator alone opens: its own load brings the ref that says.
 */
export const useScreenNeedsNoAccount = (): boolean =>
  useUi((state) => screenChange(state)?.needsAccount === false);

/**
 * `AccountRequirement` for the change on screen, as its held ref says, with no read: a tab known
 * by its locator alone is `opening` until its own load brings the ref.
 */
const useHeldAccountRequirement = (): AccountRequirement => {
  const noAccount = useScreenNeedsNoAccount();
  const opening = useUi((state) => {
    const change = screenChange(state);
    return change !== null && change.needsAccount === undefined;
  });
  if (noAccount) return "no-account";
  return opening ? "opening" : "needs-account";
};

/**
 * `AccountRequirement` while the default account is signed out; null while it is not: nothing is
 * read then. A tab known by its locator alone is resolved meanwhile, since the Sign in screen
 * cannot wait for a load it stands in front of; not while the boot answer may still replace it.
 * The Sign in screen and the sign-in notice both stand on this one value.
 */
export const useSignedOutRequirement = (
  auth: AuthPayload | undefined,
): AccountRequirement | null => {
  const signedOut = auth?.state === "signed-out";
  const held = useHeldAccountRequirement();
  const provisional = useUi(onProvisionalTab);
  const locator = useUi((state) => screenChange(state)?.locator ?? null);
  const resolved = useResolvedPr(
    "locator",
    signedOut && !provisional && held === "opening" ? locator : null,
  );
  if (!signedOut) return null;
  if (provisional) return "opening";
  if (held !== "opening") return held;
  if (resolved.isPending) return "opening";
  return resolved.data?.ref?.needsAccount === false ? "no-account" : "needs-account";
};

/**
 * Whether the Sign in screen stands in for what is on screen: the default
 * account is signed out, what is on screen needs an account
 * (`useSignedOutRequirement`), and no other identity serves it. A PR the server
 * serves as another identity (its acting answer, `servedByAnotherIdentity`)
 * stays open, with its toolbar and shortcuts, and the default's sign-in is a
 * notice instead; unless that identity is signed out too (its session refused
 * as `identity-signed-out`). No PR open, or one the default serves: the
 * screen. With one identity every PR is the default's, so it is the default's
 * state alone, as before. With two or more stored identities the server says
 * whether any can act (`anyCanAct`): while one can, nothing is replaced (Browse,
 * the tab switcher and shortcuts stay, and the default's sign-in is a notice);
 * when none can, the screen. Observes nothing but the global revision: the
 * active PR's answer comes from `ActivePrActingContext`.
 */
export const useSignInScreen = (auth: AuthPayload | undefined, sessionError: unknown): boolean => {
  const active = useContext(ActivePrActingContext);
  const requirement = useSignedOutRequirement(auth);
  const globalRevision = useAccountRevision();
  if (auth?.state !== "signed-out" || requirement !== "needs-account") return false;
  if (auth.anyCanAct !== undefined) return !auth.anyCanAct;
  if (active?.pr == null || !servedByAnotherIdentity(active.acting, globalRevision)) return true;
  return sessionError instanceof ApiError && sessionError.code === "identity-signed-out";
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
        void client.invalidateQueries({ queryKey: usageKey() });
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
  refresh: (identityKey: string) => Promise<boolean>;
  busyIdentityKey: string | null;
  error: string | null;
  clearResult: () => void;
} => {
  const client = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationKey: ["identity-reach", "refresh"],
    mutationFn: (identityKey: string) =>
      post<AuthPayload>("/api/auth/identities/reach-refresh", { identityKey }),
    onSuccess: () =>
      Promise.all([client.invalidateQueries({ queryKey: authKey() }), rereadActing()]),
  });
  const refresh = async (identityKey: string): Promise<boolean> => {
    setError(null);
    try {
      await mutation.mutateAsync(identityKey);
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
    busyIdentityKey: mutation.isPending ? (mutation.variables ?? null) : null,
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
