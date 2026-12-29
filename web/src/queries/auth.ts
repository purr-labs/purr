import { createContext, useCallback, useContext, useMemo, useState } from "react";
import { useHostRevision } from "./account.ts";
import { useMutation, useQueryClient, type DefaultError } from "@tanstack/react-query";
import { webUrl, type WebUrlBuilder } from "@purr/github-refs";
import type { AuthPayload, GhAccountsPayload, PrActingPayload } from "@purr/api-types";
import { api, ApiError, DiscardedResponseError, post } from "../api.ts";
import { accountsOn, originOn } from "../lib/accounts.ts";
import { defaultRevisionOf, hostNamed } from "../lib/hostRevisions.ts";
import { authKeychainRetryKey, runExclusive, useInflight } from "../lib/inflight.ts";
import { useUi, type UiState } from "../store.ts";
import { ActivePrActingContext, actingOf, rereadActing } from "./acting.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { useResolvedPr } from "./resolve.ts";
import { AccountsContext, useAccountsHost, useAuth, useSignInHost } from "./hosts.ts";
import { ghAccountsKey, prKey, usagePrefix } from "./keys.ts";

import { scopePr, type PrTab } from "../lib/prRef.ts";

/**
 * The path of one of `host`'s sign-in routes, `tail` being what follows `auth/`. Throws while a
 * view doesn't know its server yet.
 */
export const authPath = (host: string | undefined, tail: string): string => {
  if (host === undefined) throw new Error("purr hasn't said which server it is on yet");
  return `/api/hosts/${encodeURIComponent(host)}/auth/${tail}`;
};

export { useAuth } from "./hosts.ts";

/**
 * The web origin (`originOn`) of the server a surface reads from, what its links are built from and
 * compared against: provided with each read scope (`ReadScopeProvider`), from `AccountsContext` (a
 * row adds no observer). `undefined` while unknown (never github.com), and where nothing says which
 * of several servers it is; `null` outside the app's root.
 */
export const WebOriginContext = createContext<string | undefined | null>(null);

/** The web origin of the server something is on, `outside` standing in outside the app's root. */
export const useOriginOn = (host: string | undefined): string | undefined | null => {
  const accounts = useContext(AccountsContext);
  const outside = useContext(WebOriginContext);
  return accounts === undefined ? outside : originOn(accounts, host);
};

/**
 * Builds web links on the surface's server (`WebOriginContext`), or on the one of `on`, for a list
 * that has something of several: stable while the origin is, and
 * `undefined` while it is unknown, so a caller renders text or offers no action instead of
 * guessing a host. Reads contexts only (no observer); outside the app's root (no provider)
 * it is `undefined`.
 */
export const useWebUrl = (on?: { readonly host?: string }): WebUrlBuilder | undefined => {
  const surface = useContext(WebOriginContext);
  const own = useOriginOn(on?.host);
  const origin = (on === undefined ? surface : own) ?? undefined;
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
 * account: its acting answer names an identity whose revision is not
 * its server's default's.
 */
export const servedByAnotherIdentity = (
  acting: PrActingPayload | undefined,
  defaultRevision: string | null,
): boolean =>
  acting !== undefined && acting.identityKey !== null && acting.revision !== defaultRevision;

/**
 * What write rows name as "as @login" when two or more identities are
 * configured, over all servers, else null: the PR's tab identity for a PR's row (spec §8.2), or
 * its server's active identity when no tab identity is bound yet, with the server's name where
 * another server has the same login. With a
 * single identity signed in, returns null so write controls take no extra
 * horizontal real estate. While the default account is signed out, only a PR
 * another identity serves names one. Observes nothing: the accounts come
 * from `AccountsContext` and the active PR's acting answer from
 * `ActivePrActingContext` (both provided by `PrRevisionProvider`), so a row
 * per thread adds no observer. A PR other than the active one reads its
 * cached answer.
 */
export const useActingLogin = (pr?: PrTab | null): string | null => {
  const accounts = useContext(AccountsContext);
  const auth = accountsOn(accounts, pr?.host);
  const active = useContext(ActivePrActingContext);
  if (auth === undefined) return null;
  if (pr?.needsAccount === false) return null;
  const acting =
    pr === undefined || pr === null
      ? undefined
      : active !== null && (active.ref === pr || active.pr === prKey(pr))
        ? active.acting
        : actingOf(pr);
  const multiIdentity =
    (accounts?.identities.length ?? 0) >= 2 || (acting?.choices.length ?? 0) > 0;
  if (!multiIdentity) return null;
  // Read, not observed: a move of the default account's revision changes `auth`, which re-renders.
  const another = servedByAnotherIdentity(acting, hostNamed(auth.host)?.revision ?? null);
  if (auth.state !== "signed-in" && !another) return null;
  const login = acting?.login ?? (auth.state === "signed-in" ? auth.login : null);
  const named = accounts?.identities.find(
    (identity) => identity.host === auth.host && identity.login === login,
  );
  return named?.shownLogin ?? login;
};

/**
 * What the change on screen asks of an account: an account (`needs-account`; with no change on
 * screen too), none (`no-account`: a change a local provider serves), or nothing yet (`opening`:
 * a restored tab while purr may still say it was started on another change, or one restored with
 * its locator alone, while the server reads what it names; a ref it does not resolve, or a read
 * that failed, needs one as any other change). The change's own `needsAccount` decides, as the
 * server sent it. Every notice about the default account stands on this value: none is shown over
 * a change that needs no account.
 */
export type AccountRequirement = "needs-account" | "no-account" | "opening";

/** The change on screen: the PR, or the one a commit view was opened from. */
const screenChange = (state: UiState): PrTab | null =>
  (state.activeCommit === null ? state.pr : scopePr(state.activeCommit.scope)) ?? null;

/**
 * The accounts the view on screen is about: those of its change's server, or with no change those
 * `useAccountsHost` names. Undefined until they are known.
 */
export const useScreenAuth = (): AuthPayload | undefined => {
  const none = useUi((state) => screenChange(state) === null);
  const host = useUi((state) => screenChange(state)?.host);
  const accountsHost = useAccountsHost();
  return useAuth(none ? accountsHost : host).data;
};

/**
 * The accounts a sign-in on screen would be to: those of its change's server, or with no change
 * those of a server once none has an account that can act (`useSignInHost`).
 */
export const useSignInAuth = (): AuthPayload | undefined => {
  const none = useUi((state) => screenChange(state) === null);
  const host = useUi((state) => screenChange(state)?.host);
  const signedOut = useSignInHost();
  return useAuth(none ? (signedOut ?? undefined) : host).data;
};

/** Whether a restored tab stands on screen before the route is settled. */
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
 * cannot wait for a load it stands in front of. The Sign in screen and the sign-in notice both
 * stand on this one value.
 */
export const useSignedOutRequirement = (
  auth: AuthPayload | undefined,
): AccountRequirement | null => {
  const signedOut = auth?.state === "signed-out";
  const held = useHeldAccountRequirement();
  const provisional = useUi(onProvisionalTab);
  const locator = useUi((state) => screenChange(state)?.locator ?? null);
  const resolved = useResolvedPr("locator", signedOut && held === "opening" ? locator : null);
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
 * when none can, the screen. Observes nothing but its server's default account's revision: the
 * active PR's answer comes from `ActivePrActingContext`.
 */
export const useSignInScreen = (auth: AuthPayload | undefined, sessionError: unknown): boolean => {
  const active = useContext(ActivePrActingContext);
  const requirement = useSignedOutRequirement(auth);
  const defaultRevision = useHostRevision(auth?.host);
  if (auth?.state !== "signed-out" || requirement !== "needs-account") return false;
  if (auth.anyCanAct !== undefined) return !auth.anyCanAct;
  if (active?.pr == null || !servedByAnotherIdentity(active.acting, defaultRevision)) return true;
  return sessionError instanceof ApiError && sessionError.code === "identity-signed-out";
};

/** gh's own accounts for `host`, once it is known: what "Use GitHub CLI" offers as choices. */
export const ghAccountsQuery = (
  host: string | undefined,
): QueryDef<GhAccountsPayload, DefaultError, ReturnType<typeof ghAccountsKey>> =>
  defineQuery({
    class: "on-demand",
    account: "viewer",
    queryKey: ghAccountsKey(host ?? ""),
    enabled: host !== undefined,
    staleTime: 0,
    retry: false,
    queryFn: ({ signal }) => api<GhAccountsPayload>(authPath(host, "gh-accounts"), { signal }),
  });

/**
 * A write of `host`'s sign-in or accounts, sent as the account shown when it was asked for.
 * Authentication writes share one scope so their server-side order is preserved. By the time one
 * is done, the server's accounts have been read after it (`api`): its own answer is only its
 * outcome, and is never what the page holds of them.
 */
export function useAuthMutation<T>(host: string | undefined, mutationFn: () => Promise<T>) {
  const client = useQueryClient();
  const revisionNow = (): string | null => (host === undefined ? null : defaultRevisionOf(host));
  const mutation = useMutation({
    mutationKey: ["auth", "write"],
    scope: { id: "auth" },
    mutationFn: (revision: string | null) => {
      if (revision !== revisionNow()) {
        throw new DiscardedResponseError("Account changed before authentication was dispatched");
      }
      return mutationFn();
    },
    onSettled: () => {
      if (client.isMutating({ mutationKey: ["auth", "write"] }) === 1) {
        void client.invalidateQueries({ queryKey: usagePrefix });
      }
    },
  });
  return { ...mutation, mutateAsync: () => mutation.mutateAsync(revisionNow()) };
}

/**
 * "Check again" for the needs-authorising orgs of an identity of `host` (spec §7): asks the
 * server to re-read the identity's reach now (`POST
 * …/auth/identities/reach-refresh`, the one explicit click that may build
 * a credential), then reads every acting answer again, whose
 * `needsAuthorising` follow the same snapshot; the server's accounts are read
 * after any auth write (`api`). Its own lane, not the auth writes' scope: a
 * check can take up to the server's refresh deadline, and sign-in, Use and
 * Disconnect must not wait behind it. `refresh`
 * resolves whether the check landed, after the re-reads, so a view asks the
 * re-read answers whether an org still needs authorizing; `clearResult`
 * forgets the last error once a view has reported it. Only used by the
 * multi-identity chunk: with one identity nothing needs authorizing.
 */
export const useRefreshIdentityReach = (
  host: string | undefined,
): {
  refresh: (identityKey: string) => Promise<boolean>;
  busyIdentityKey: string | null;
  error: string | null;
  clearResult: () => void;
} => {
  const [error, setError] = useState<string | null>(null);
  const mutation = useMutation({
    mutationKey: ["identity-reach", "refresh"],
    mutationFn: (identityKey: string) =>
      post<AuthPayload>(authPath(host, "identities/reach-refresh"), { identityKey }),
    onSuccess: () => rereadActing(),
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
 * Keychain Try again (`POST …/auth/keychain-retry`, the one explicit click
 * that reads the keychain again). `retry` resolves whether the retry was
 * answered; a refused-again keychain is an answer, which the auth and acting
 * answers then name. A failure to post sets `error` and calls `onError`, which
 * reaches a caller that has unmounted by then (a toast's Try again).
 */
export function useKeychainRetry(
  host: string | undefined,
  opts?: {
    onSuccess?: () => void;
    /** The answer itself, for a caller that has unmounted by the time it arrives. */
    onAnswer?: (answer: AuthPayload) => void;
    onError?: (message: string) => void;
  },
) {
  const [error, setError] = useState<string | null>(null);
  const mutation = useAuthMutation(host, () => post<AuthPayload>(authPath(host, "keychain-retry")));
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
