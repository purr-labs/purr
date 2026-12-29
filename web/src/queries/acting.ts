// The identity a PR's tab acts as (spec §7, §8.1): one TanStack query per PR
// over `GET …/acting`, written only through `adoptActing`. It is the per-PR
// form of the global account revision: PR-scoped keys carry the PR's revision,
// and the api layer names the PR's identity and revision on its requests
// through the resolver installed here.

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  matchQuery,
  useMutation,
  useQueries,
  useQuery,
  type MutationFilters,
  type Query,
  type UseMutationResult,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  prApiPath,
  type ActingChoice,
  type ActingNeedsAuthorisingPayload,
  type PrActingBody,
  type PrActingPayload,
  type PrForgetRememberedBody,
  type PrLocated,
  type PrResolveResult,
  type RememberedPayload,
  type RememberScope,
} from "@purr/api-types";
import {
  apiWithIncarnation,
  ApiError,
  captureWriteBinding,
  DiscardedResponseError,
  isPrScoped,
  isTransientError,
  sendWithIncarnation,
  setPrScopeResolver,
  type WriteBinding,
} from "../api.ts";
import { directNeedsAccount, hasDetails, scopePr, type PrTab } from "../lib/prRef.ts";
import { resolvePr, resolvePrQuery } from "./resolve.ts";
import { advanceReviewDemandOnAccountChange } from "../lib/reviewDemand.ts";
import { dropQueuedIntents } from "../lib/reviewQueue.ts";
import { queryClient } from "../queryClient.ts";
import { adoptPrDetails, clearTabRouteVia, setTabActing, useUi, type UiState } from "../store.ts";
import { soleHost, subscribeAccountRevision } from "../lib/hostRevisions.ts";
import type { ActivityList } from "./activity.ts";
import { bumpClientEpoch, getClientEpoch } from "./clientEpoch.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import type { IdentityList } from "./identity.ts";
import {
  accountOfKey,
  keyArea,
  keyPr,
  prKey,
  prPrefix,
  prOfKey,
  resolvePrKey,
  isAiSettingsWriteKey,
} from "./keys.ts";
import { nextEpochSnapshot } from "./snapshot.ts";

/** The acting answer as cached: the server's, its binding incarnation, and the previous revision. */
export interface ActingAnswer extends PrActingPayload {
  /**
   * Client-side only: the revision this PR's previous acting answer named,
   * changed only when the revision changes; null until it first does (or when
   * retired by a binding incarnation change).
   */
  previousRevision: string | null;
  /**
   * The binding incarnation from the acting response's `X-Purr-Incarnation`
   * header: moved only by acting answers, never by content answers.
   */
  incarnation: string | null;
}

export const actingKey = (ref: PrLocated | string): readonly ["pr", string, "acting"] =>
  ["pr", prKey(ref), "acting"] as const;

/** The switch mutation's key: one switch of a PR's tab at a time. */
export const actingSwitchKey = (
  ref: PrLocated | string,
): readonly ["pr", string, "acting", "switch"] => ["pr", prKey(ref), "acting", "switch"] as const;

/**
 * The acting query and the switch mutation, by name: an account reset never
 * cancels or removes them. Neither key has an account segment, so the reset's
 * revision rule would otherwise select them, and the reset they caused would
 * cancel the answer, or the switch, that caused it.
 */
export const isActingKey = (key: readonly unknown[] | undefined): boolean =>
  key !== undefined && keyArea(key) === "acting";

/** A query whose answer is the viewer's own (review, merge, usage…): an account reset removes it. */
export const holdsViewerAnswer = (query: Query<any, any, any, any>): boolean => {
  if (isActingKey(query.queryKey)) return false;
  const area = keyArea(query.queryKey);
  return (
    query.meta?.account === "viewer" ||
    (query.meta?.account === undefined && (area === "review" || area === "merge"))
  );
};

/**
 * Retires what a PR's tab read under a binding that has ended, in one step: its profiles
 * and minted asset URLs (reset, so their views show nothing until read again), and every
 * answer kept under another revision, which could only come back as a placeholder.
 */
const retireBinding = (pr: string, nextRevision: string): void => {
  const owned = (key: readonly unknown[]): boolean => prOfKey(key) === pr && !isActingKey(key);
  void queryClient.resetQueries({
    predicate: (query) => {
      if (!owned(query.queryKey)) return false;
      const area = keyArea(query.queryKey);
      return area === "user-profile" || area === "asset-urls";
    },
  });
  queryClient.removeQueries({
    predicate: (query) => {
      if (!owned(query.queryKey)) return false;
      const account = accountOfKey(query.queryKey);
      return account !== undefined && account !== nextRevision;
    },
  });
};

/**
 * Removes the mutations an account reset ends: those outside any PR (but auth writes and those of
 * this machine's AI settings) whose key `ownsKey` accepts, and those of the PRs `owns` accepts (but
 * a PR's switch).
 */
export const removeResetMutations = (
  ownsKey: (key: readonly unknown[] | undefined) => boolean,
  owns: (pr: string) => boolean,
): void => {
  const cache = queryClient.getMutationCache();
  for (const mutation of cache.getAll()) {
    const key = mutation.options.mutationKey;
    if (key?.[0] === "auth" || isActingKey(key) || isAiSettingsWriteKey(key)) continue;
    const pr = key === undefined ? null : keyPr(key);
    if (pr === null ? ownsKey(key) : owns(pr)) cache.remove(mutation);
  }
};

/** Non-reactive: the PR's cached acting answer, if any. */
export const actingOf = (ref: PrLocated | string): ActingAnswer | undefined =>
  queryClient.getQueryData<ActingAnswer>(actingKey(ref));

/**
 * Whether the answer carries an unanswered notice (a routing guess with
 * `from: null` or a re-route with `from` set): nobody has kept, switched or
 * remembered it yet, so its first content write must still ask (spec §8.2).
 */
const hasUnansweredNotice = (answer: PrActingPayload | undefined): boolean =>
  answer?.notice != null;

let choicesPrefetcher: (() => void) | null = null;

/**
 * Registers the one-time prefetcher for the lazy multi-identity UI chunk, kept
 * inside `App-*.js` so `acting-*.js` adds no second dynamic-import parent edge
 * in the bundle graph.
 */
export const setIdentityChoicesPrefetcher = (fn: () => void): void => {
  choicesPrefetcher = fn;
};

/**
 * The single write point for a PR's acting answer (what `adoptHosts` is for
 * the servers' accounts): called by the acting query's `queryFn`, whose result
 * TanStack stores. An answer identical to the cached one keeps its
 * `previousRevision`, so structural sharing keeps the cached object and
 * nothing re-renders. It also records the identity the tab is served as
 * (`tabActing`, the persisted preference a restored tab names on its first
 * acting request); an unchanged identity writes nothing. An unanswered notice
 * (guess or re-route) is not recorded (and forgets an earlier entry): a
 * relaunched tab names no identity, so the server routes it again and its
 * first write still asks. Keep, a switch or a remember clears the notice, and
 * that answer records it. An answer with choices starts the one-time prefetch
 * of the multi-identity UI chunk.
 */
export const adoptActing = (
  ref: PrLocated | string,
  payload: PrActingPayload,
  incarnation: string | null = null,
): ActingAnswer => {
  const previous = actingOf(ref);
  const moved = previous !== undefined && previous.revision !== payload.revision;
  // A rebind can keep the revision (another identity under the same one): the binding's
  // incarnation says so, as no content answer can.
  const rebound =
    previous !== undefined &&
    previous.incarnation !== null &&
    incarnation !== null &&
    previous.incarnation !== incarnation;
  const previousRevision = rebound
    ? null
    : moved
      ? previous.revision
      : previous === undefined
        ? null
        : previous.previousRevision;
  const key = prKey(ref);
  if (rebound) retireBinding(key, payload.revision);
  // Started, not awaited: answers stamped with the old revision are
  // discarded by adoption meanwhile, and its synchronous part (the epoch,
  // mutations, intents) runs before the new answer is stored, so the PR's
  // views re-key only after it.
  if (moved || rebound) void resetPr(key, payload.revision);
  if (payload.choices.length > 0) choicesPrefetcher?.();
  setTabActing(key, hasUnansweredNotice(payload) ? null : payload.identityKey);
  clearTabRouteVia(key);
  return { ...payload, previousRevision, incarnation };
};

/**
 * Shared account-scope query reset used by both `resetPr` (one PR) and
 * `handleAccountRevisionChange` (a server + default-served PRs): cancels and
 * removes obsolete viewer queries of other revisions, and marks GitHub queries
 * at `nextRevision` stale so revisited revisions refresh cleanly.
 */
export const resetScopedViewerQueries = async ({
  ownsKey,
  nextRevision,
  stillCurrent,
  beforeCancel,
  invalidateMode,
}: {
  ownsKey: (key: readonly unknown[]) => boolean;
  nextRevision: string | null;
  stillCurrent: () => boolean;
  beforeCancel?: () => void;
  invalidateMode: "before-cancel" | "after-remove";
}): Promise<boolean> => {
  const invalidateAtNext = (cancelRefetch?: boolean): void => {
    void queryClient.invalidateQueries(
      {
        predicate: (query) =>
          ownsKey(query.queryKey) &&
          query.meta?.account === "github" &&
          accountOfKey(query.queryKey) === nextRevision,
      },
      cancelRefetch === undefined ? undefined : { cancelRefetch },
    );
  };
  if (invalidateMode === "before-cancel") {
    invalidateAtNext(false);
  }
  const hashes = new Set(
    queryClient
      .getQueryCache()
      .findAll({
        predicate: (query) => {
          if (!ownsKey(query.queryKey) || !holdsViewerAnswer(query)) return false;
          const account = accountOfKey(query.queryKey);
          return account === undefined || account !== nextRevision;
        },
      })
      .map((query) => query.queryHash),
  );
  beforeCancel?.();
  await queryClient.cancelQueries({ predicate: (query) => hashes.has(query.queryHash) });
  if (!stillCurrent()) return false;
  queryClient.removeQueries({ predicate: (query) => hashes.has(query.queryHash) });
  if (invalidateMode === "after-remove") {
    invalidateAtNext();
  }
  return true;
};

/**
 * The per-PR form of `handleAccountRevisionChange`, run when the PR's tab
 * moves to another revision (a switch, a re-route, its account's own
 * change): bumps the PR's epoch; removes its mutations; forgets its snapshot
 * notice; advances its review demand; drops its queued intents; cancels and
 * removes its viewer queries of other revisions; marks its GitHub queries of
 * the new revision stale. Nothing of another PR is touched, and neither the
 * PR's acting query nor its switch (`isActingKey`).
 */
export const resetPr = async (pr: string, nextRevision: string): Promise<void> => {
  const epoch = bumpClientEpoch(pr);
  const owns = (key: string): boolean => key === pr;
  removeResetMutations(() => false, owns);
  nextEpochSnapshot(owns);
  advanceReviewDemandOnAccountChange(owns);
  dropQueuedIntents(owns);
  // Before the new answer is stored, so only answers kept from an earlier
  // visit to that revision are marked: the PR's views fetch them once when
  // they re-key. A read already in flight is joined, never restarted.
  await resetScopedViewerQueries({
    ownsKey: (key) => keyPr(key) === pr,
    nextRevision,
    stillCurrent: () => getClientEpoch(pr) === epoch,
    invalidateMode: "before-cancel",
  });
};

/** How soon an acting read lost to a transient failure is asked again. */
export const ACTING_RECOVERY_MS = 5_000;

/**
 * Re-read only by the `pr-acting` event, a discarded response's `stale(pr)`,
 * an `identity-changed` answer and the global account handler: never on
 * mount, reconnect, an interval, or focus while it has an answer (the
 * resolution class). Only a read lost to a transient failure (purr not
 * answering) is asked again, on focus (the class's own rule) and on an
 * interval: the PR's views wait on this answer.
 *
 * Its lifetime is TanStack's own: the client's default `gcTime`, no
 * override. While its tab is open the answer is never collected, because
 * `OpenTabRevisionsProvider` holds an observer on it
 * (`useOpenTabRevisionsValue`), so a background tab whose views are unmounted
 * keeps its revision and its requests never wait on a re-read; `closeTab`
 * removes it with every other query of the PR. An answer read for a PR with
 * no tab (an inbox action's `ensureActing`) is unobserved and goes after
 * `gcTime`, like any other answer; the next action reads it again. An
 * infinite `gcTime` here would keep those answers until reload and would
 * hide this query from the perf build's short `gcTime`.
 */
export const actingQuery = (
  ref: PrLocated,
): QueryDef<ActingAnswer, Error, ReturnType<typeof actingKey>> =>
  defineQuery({
    class: "resolution",
    account: "local",
    queryKey: actingKey(ref),
    staleTime: Number.POSITIVE_INFINITY,
    // A read lost to a transient failure is asked again until it lands: the
    // PR's views wait on it, and a desktop window that keeps focus would
    // otherwise never ask (no answer, so no Retry either).
    refetchInterval: (query) =>
      query.state.status === "error" && isTransientError(query.state.error)
        ? ACTING_RECOVERY_MS
        : false,
    retry: (failures: number, error: unknown) =>
      error instanceof DiscardedResponseError && failures < 5,
    retryDelay: (failures: number) => 250 * 2 ** failures,
    queryFn: async ({ signal }) => {
      // A tab opened by locator alone asks the server whether the change has an account at all.
      if (needsAccountOfRef(ref) === undefined && !(await ensureRef(ref))) {
        throw new Error("This change needs no account");
      }
      const request = initialActingRequest(ref);
      const res = await apiWithIncarnation<PrActingPayload>(request.path, {
        signal,
        headers: request.headers,
      });
      return adoptActing(ref, res.data, res.incarnation);
    },
  });

/**
 * A tab with no acting answer yet names the identity it was last served as
 * (`tabActing`, restored at launch) in `X-Purr-Identity`; `GET …/acting` is
 * the one PR request that goes out before the answer exists. When there is no
 * `tabActing` entry either, a tab opened from a dashboard involvement row
 * appends the row's `via` params (`tabRouteVia`, spec §8.1 step 3). Once an answer is cached,
 * neither is added here: the api layer names the answer's identity (unless it
 * carries an unanswered notice), and `adoptActing` has cleared `tabRouteVia`.
 */
const initialActingRequest = (
  ref: PrLocated,
): { path: string; headers: Record<string, string> | undefined } => {
  const base = `${prApiPath(ref)}/acting`;
  if (actingOf(ref) !== undefined) return { path: base, headers: undefined };
  const key = prKey(ref);
  const { tabActing, tabRouteVia } = useUi.getState();
  const remembered = tabActing[key];
  if (remembered !== undefined) {
    return { path: base, headers: { "X-Purr-Identity": remembered } };
  }
  const via = tabRouteVia[key];
  return {
    path:
      via === undefined
        ? base
        : `${base}?${via.map((identityKey) => `via=${encodeURIComponent(identityKey)}`).join("&")}`,
    headers: undefined,
  };
};

/**
 * Marks the acting answers `select` accepts invalidated and re-reads each at
 * once, observed or not; a re-read in flight is joined, never cancelled
 * (requests are waiting on it). `invalidateQueries({ refetchType: "all" })`
 * re-reads the active answers and the unobserved ones, but skips a query
 * whose only observers are disabled (TanStack's `Query.isDisabled()`): every
 * background tab's answer, held by `OpenTabRevisionsProvider`'s keep-alive
 * observers. Those are read with `fetchQuery`, which ignores `enabled` and,
 * the answer being invalidated, reads it again (or joins the read in flight).
 * They are found through the open tabs, whose refs (as spelled) the
 * `queryFn` needs. Only a tab whose answer was read (or refused) is read
 * again: the keep-alive gives a never-read tab an empty cache entry, and
 * that tab waits for its first read when it is opened, as TanStack leaves an
 * unobserved query that never fetched. Only selected answers are read: one
 * already invalidated by something else is not this re-read's to start.
 */
export const rereadActingWhere = (
  select: (query: Query<any, any, any, any>) => boolean,
): Promise<void> => {
  const matches = (query: Query<any, any, any, any>): boolean =>
    keyArea(query.queryKey) === "acting" && select(query);
  const cache = queryClient.getQueryCache();
  const background = useUi.getState().tabs.filter((tab) => {
    if (needsAccountOfRef(tab) === false) return false;
    const query = cache.find({ queryKey: actingKey(tab), exact: true });
    return query !== undefined && query.isFetched() && query.isDisabled() && matches(query);
  });
  const reread = queryClient.invalidateQueries(
    { predicate: matches, refetchType: "all" },
    { cancelRefetch: false },
  );
  return Promise.all([
    reread,
    ...background.map((tab) => queryClient.fetchQuery(actingQuery(tab)).catch(() => undefined)),
  ]).then(() => undefined);
};

/**
 * Re-reads every PR's acting answer: after a change only the server sees
 * whole (an identity removed), so idle tabs learn it before their next write.
 * A re-read in flight is joined.
 */
export const rereadActing = (): Promise<void> => rereadActingWhere(() => true);

/**
 * Re-reads the acting answers that carry an unanswered notice (a routing guess
 * or a re-route), as the event stream reconnects: the server may have
 * restarted and lost their bindings, and a `pr-acting` sent meanwhile is gone.
 * An optimisation, not the guarantee: such a tab's reads name no identity
 * anyway (`isGuess`), and a write on an unrouted PR routes first, so its first
 * write still asks; this only re-learns it sooner. Answered tabs are not read:
 * with one identity there is never a notice, so nothing is asked.
 */
export const rereadUnansweredGuesses = (): Promise<void> =>
  rereadActingWhere((query) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the acting key holds the acting answer
    hasUnansweredNotice(query.state.data as ActingAnswer | undefined),
  );

/** A switch of a PR's tab: the identity to act as, and how far to remember it (spec §7). */
export interface SwitchActingVariables {
  identityKey: string;
  /** Also remember `identityKey` for the PR's repo or owner; absent: this tab only. */
  remember?: RememberScope;
}

/** The PR's switch and forget answers land here, as the acting query's do. */
const adoptAnswer = (
  ref: PrLocated,
  payload: PrActingPayload,
  incarnation: string | null = null,
): void => {
  queryClient.setQueryData(actingKey(ref), adoptActing(ref, payload, incarnation));
};

/** What the acting query had read when a switch or forget started. */
interface ActingWriteContext {
  /** Its reads landed (answers and failures), and whether it was marked stale. */
  readonly reads: string;
  /** A read was in flight, and the write cancelled it. */
  readonly cancelled: boolean;
}

const actingReadsOf = (ref: PrLocated): string => {
  const state = queryClient.getQueryState(actingKey(ref));
  return state === undefined
    ? ""
    : `${state.dataUpdateCount}:${state.errorUpdateCount}:${state.isInvalidated}`;
};

/**
 * The lifecycle a switch and a forget share (TanStack's optimistic-update
 * pattern): `onMutate` cancels an acting read in flight, so an answer read
 * before the write cannot land over its answer; `onSuccess` adopts the
 * write's answer, then, when a re-read was asked for while the write ran (a
 * read in flight, landed, or marked stale meanwhile), reads again, cancelling
 * the one in flight, so the asked-for read happens after the write. A failed
 * write reads again in place of the read it cancelled.
 */
const actingWriteLifecycle = (ref: PrLocated) => {
  let latestIncarnation: string | null = null;
  return {
    recordIncarnation: (incarnation: string | null): void => {
      latestIncarnation = incarnation;
    },
    lifecycle: {
      onMutate: async (): Promise<ActingWriteContext> => {
        const cancelled = queryClient.getQueryState(actingKey(ref))?.fetchStatus === "fetching";
        await queryClient.cancelQueries({ queryKey: actingKey(ref), exact: true });
        return { reads: actingReadsOf(ref), cancelled };
      },
      onSuccess: (
        payload: PrActingPayload,
        _variables: unknown,
        context: ActingWriteContext | undefined,
      ): void => {
        const state = queryClient.getQueryState(actingKey(ref));
        const askedMeanwhile =
          state !== undefined &&
          (state.fetchStatus === "fetching" || actingReadsOf(ref) !== context?.reads);
        adoptAnswer(ref, payload, latestIncarnation);
        if (askedMeanwhile) rereadAfterWrite(ref);
      },
      // A failed write adopted nothing, so the read it cancelled is asked again.
      onSettled: (
        _payload: PrActingPayload | undefined,
        error: Error | null,
        _variables: unknown,
        context: ActingWriteContext | undefined,
      ): void => {
        if (error !== null && context?.cancelled === true) rereadAfterWrite(ref);
      },
    },
  };
};

/**
 * Reads the PR's acting answer again after a write: cancels a read in flight
 * (it predates the write; the write's adopted answer stays, as a manual
 * update is what a cancel reverts to), then re-reads through
 * `rereadActingWhere`, which also reaches a background tab whose only
 * observers are disabled.
 */
const rereadAfterWrite = (ref: PrLocated): void => {
  const filters = { queryKey: actingKey(ref), exact: true };
  void queryClient
    .cancelQueries(filters)
    .then(() => rereadActingWhere((query) => matchQuery(filters, query)))
    .catch(() => undefined);
};

/**
 * Switches a PR's tab to another identity (`PUT …/acting`; the bound id is
 * Keep), optionally remembering it for the PR's repo or owner, then adopts
 * the answer, which starts the PR's reset when the revision moved. One
 * switch per PR at a time (`actingSwitchKey`); the chip that starts it is
 * disabled while the PR has pending mutations, so a write still posting is
 * never forgotten by the reset.
 */
export const useSwitchActing = (
  ref: PrLocated,
): UseMutationResult<PrActingPayload, Error, SwitchActingVariables, ActingWriteContext> => {
  const { recordIncarnation, lifecycle } = actingWriteLifecycle(ref);
  return useMutation({
    ...lifecycle,
    mutationKey: actingSwitchKey(ref),
    scope: { id: `acting-switch:${prKey(ref)}` },
    mutationFn: async ({ identityKey, remember }: SwitchActingVariables) => {
      const res = await sendWithIncarnation<PrActingPayload>("PUT", `${prApiPath(ref)}/acting`, {
        identityKey,
        remember,
      } satisfies PrActingBody);
      recordIncarnation(res.incarnation);
      return res.data;
    },
  });
};

/**
 * Forgets the identity remembered for the PR's repo or owner (`DELETE
 * …/acting/remembered`), then adopts the answer. The variable is the choice
 * the control showed (`remembered` as rendered, captured when the user acted),
 * so a choice another window changed meanwhile is never forgotten: the server
 * refuses it (409 `remembered-changed`), and the answer is re-read to show the
 * current one. Queued behind the PR's switch (`actingSwitchKey`'s scope).
 */
export const useForgetRemembered = (
  ref: PrLocated,
): UseMutationResult<PrActingPayload, Error, RememberedPayload, ActingWriteContext> => {
  const { recordIncarnation, lifecycle } = actingWriteLifecycle(ref);
  return useMutation({
    ...lifecycle,
    mutationKey: actingSwitchKey(ref),
    scope: { id: `acting-switch:${prKey(ref)}` },
    mutationFn: async ({ scope, identityKey }: RememberedPayload) => {
      const res = await sendWithIncarnation<PrActingPayload>(
        "DELETE",
        `${prApiPath(ref)}/acting/remembered`,
        {
          scope,
          identityKey,
        } satisfies PrForgetRememberedBody,
      );
      recordIncarnation(res.incarnation);
      return res.data;
    },
    onError: (error) => {
      if (error instanceof ApiError && error.code === "remembered-changed") staleActing(prKey(ref));
    },
  });
};

/** Non-reactive: the PR's revision from its acting answer, or null while there is none. */
export const prRevisionOf = (ref: PrLocated | string): string | null =>
  actingOf(ref)?.revision ?? null;

/** Non-reactive: the PR's current binding incarnation from its acting answer, or null while none. */
const prIncarnationOf = (ref: PrLocated | string): string | null =>
  actingOf(ref)?.incarnation ?? null;

/**
 * The PR's writes still pending (its identity switch aside): the one filter
 * for "this PR has a write in flight", which disables the identity chip and
 * the palette's switch command, since a switch resets the PR's mutations.
 */
export const pendingWritesFilter = (ref: PrLocated | string): MutationFilters => {
  const key = prKey(ref);
  return {
    status: "pending",
    predicate: (mutation) => {
      const mutationKey = mutation.options.mutationKey;
      return mutationKey !== undefined && !isActingKey(mutationKey) && keyPr(mutationKey) === key;
    },
  };
};

/**
 * Runs one of the PR's plain writes (a post with no cache of its own to
 * patch: auto-merge, the merge queue, branch updates, attachments) as a
 * TanStack mutation under the PR's key, so `pendingWritesFilter` sees it as
 * it sees every other PR write: no switch starts while it posts, so its
 * landed answer is never discarded under a new identity. `networkMode:
 * "always"`: the post goes to purr's own server, which owns the offline
 * answer (503 at once), so an offline browser never pauses it. The one
 * exception to a change's network policy (`adoptNetworkPolicy`): a GitHub
 * PR's plain writes do not wait for the browser either.
 */
export const runPrWrite = <T>(ref: PrLocated | string, write: () => Promise<T>): Promise<T> =>
  queryClient
    .getMutationCache()
    .build<T, Error, void, unknown>(queryClient, {
      mutationKey: ["pr", prKey(ref), "write"],
      networkMode: "always",
      mutationFn: write,
    })
    .execute(undefined);

/** Non-reactive: whether the PR has a write still pending (`pendingWritesFilter`). */
export const hasPendingWrites = (ref: PrLocated | string): boolean =>
  queryClient.isMutating(pendingWritesFilter(ref)) > 0;

/** An acting answer naming the tab's identity, with another one to switch to. */
export type ActingWithChoices = PrActingPayload & { identityKey: string; login: string };

/**
 * Whether the tab names its identity and has another to switch to: only
 * then do the chip, the re-route notice and the chip hint appear, so with one
 * identity none of them does.
 */
export const hasIdentityChoices = (
  acting: PrActingPayload | undefined,
): acting is ActingWithChoices =>
  acting !== undefined &&
  acting.identityKey !== null &&
  acting.login !== null &&
  acting.choices.length > 0;

/**
 * Whether the tab's acting answer has offered another identity to switch to
 * (`hasIdentityChoices`) at any point in the calling component's life. The
 * gate of the multi-identity UI (the chip, the re-route notice): with one
 * identity it stays false, so their parts (menus, switch mutations, pending
 * write subscriptions) never mount; once true it stays true, so they stay
 * mounted, as they were before the gate, keeping their state while the
 * choices come and go.
 */
export const useIdentityChoicesSeen = (acting: PrActingPayload | undefined): boolean => {
  const hasChoices = hasIdentityChoices(acting);
  const [seen, setSeen] = useState(false);
  if (hasChoices && !seen) setSeen(true);
  return seen || hasChoices;
};

/** Non-reactive: the other identities the PR's tab may switch to; none until its answer is known. */
export const actingChoicesOf = (ref: PrLocated | string): readonly ActingChoice[] =>
  actingOf(ref)?.choices ?? [];

/** Non-reactive: the candidates the server names as needing SAML authorization for the PR's owner. */
export const actingNeedsAuthorisingOf = (
  ref: PrLocated | string,
): readonly ActingNeedsAuthorisingPayload[] => actingOf(ref)?.needsAuthorising ?? [];

/** Non-reactive: the server's copy naming the keychain refusal of the PR's pinned identity, if any. */
export const actingKeychainRefusedOf = (ref: PrLocated | string): string | undefined =>
  actingOf(ref)?.keychainRefused;

/** Non-reactive: the revision the PR was served under before its current one. */
export const previousPrRevisionOf = (ref: PrLocated | string): string | null =>
  actingOf(ref)?.previousRevision ?? null;

/** The identity id the PR's tab names on its requests; null for an unbound PR (it names none). */
const identityOf = (ref: PrLocated | string): string | null => actingOf(ref)?.identityKey ?? null;

/**
 * The identity a tab acts as, as the client holds it: its cached acting answer's identityKey, else its
 * persisted `tabActing` entry (a restored tab whose answer is not read yet), else null. Reads the
 * cache without observing it; the caller re-renders when an identity change moves the PR's
 * revision (an observed answer) or `tabActing`.
 */
export const tabActingIdentityKey = (
  ref: PrLocated,
  tabActing: Readonly<Record<string, string>>,
): string | null => identityOf(ref) ?? tabActing[prKey(ref)] ?? null;

/**
 * Every ref the UI state holds: the active PR, the open tabs, the last reviewed PR, and the PRs
 * commit views were opened from.
 */
const allStateRefs = (state: UiState): (PrTab | null | undefined)[] => [
  state.pr,
  ...state.tabs,
  state.lastReviewRef,
  scopePr(state.activeCommit?.scope),
  ...state.commitTabs.map((commit) => scopePr(commit.scope)),
];

/** The refs the UI state holds for `locator`'s change (`allStateRefs`). */
const stateRefs = (state: UiState, locator: string): PrTab[] =>
  allStateRefs(state).filter((ref): ref is PrTab => ref?.locator === locator);

/** `needsAccount` for `locator` as the UI state already holds it; undefined while no ref of it says. */
const needsAccountInState = (state: UiState, locator: string): boolean | undefined =>
  stateRefs(state, locator).find((ref) => ref.needsAccount !== undefined)?.needsAccount;

/**
 * The refs the query cache holds for `locator`'s change: a ref a cached activity or identity batch
 * returned, and the ref its locator resolved to (`describeRef`).
 */
const cachedRefs = (locator: string): PrTab[] => {
  const activity = queryClient.getQueriesData<ActivityList>({
    predicate: ({ queryKey }) => keyArea(queryKey) === "activity",
  });
  const titles = queryClient.getQueriesData<IdentityList>({
    predicate: ({ queryKey }) => keyArea(queryKey) === "identity" && queryKey[3] === "prs",
  });
  const isOfChange = (row: { locator: string }): boolean => row.locator === locator;
  const refs: (PrTab | null | undefined)[] = [
    ...activity.map(([, data]) => data?.rows.find(isOfChange)?.activity.ref),
    ...titles.map(([, data]) => data?.rows.find(isOfChange)?.identity.ref),
    queryClient.getQueryData<PrResolveResult>(resolvePrKey("locator", locator))?.ref,
  ];
  return refs.filter((ref): ref is PrTab => ref?.locator === locator);
};

/** Every ref the client holds for `locator`'s change: `stateRefs`, then `cachedRefs`. */
const heldRefs = (locator: string): PrTab[] => [
  ...stateRefs(useUi.getState(), locator),
  ...cachedRefs(locator),
];

/**
 * `needsAccount` for `locator`, or undefined while no ref the client holds says. The UI state is
 * read first: it holds every open tab's ref, so the query cache, whose batches each scan the whole
 * cache, is read only for a change no tab names (an account change asks this of every PR query).
 */
export const needsAccountOf = (locator: string): boolean | undefined =>
  needsAccountInState(useUi.getState(), locator) ??
  cachedRefs(locator).find((ref) => ref.needsAccount !== undefined)?.needsAccount;

/** The server `locator`'s change is on, as a ref the client holds says; undefined while none does. */
const hostOfRef = (locator: string): string | undefined =>
  stateRefs(useUi.getState(), locator).find((ref) => ref.host !== undefined)?.host ??
  cachedRefs(locator).find((ref) => ref.host !== undefined)?.host;

/**
 * The server's description of `ref`'s change as the client holds it: the first ref naming it that
 * carries one (`ref` itself first, then `heldRefs`). A ref the server sends for one change carries
 * all of it; a list row's ref, and a tab saved before refs carried part of it, do not. Undefined
 * while none does: `describeRef` asks.
 */
export const describedRefOf = (ref: PrLocated): PrTab | undefined =>
  (isDescribed(ref) ? ref : undefined) ?? heldRefs(ref.locator).find(isDescribed);

/**
 * Whether `ref` says all of how its change is served (whether it needs an account, what its
 * provider offers, and the provider's name): a ref the server sent for that change.
 */
const isDescribed = (ref: PrLocated): ref is PrTab =>
  directNeedsAccount(ref) !== undefined &&
  "capabilities" in ref &&
  ref.capabilities !== undefined &&
  "providerName" in ref &&
  ref.providerName !== undefined;

/**
 * TanStack's network policy for `ref`'s change, registered once its description says it: a change
 * no account serves (a local change) is read and written through purr's own server only, which
 * owns the offline answer, so the browser's internet status never pauses its queries or mutations
 * (`networkMode: "always"`); a GitHub PR keeps TanStack's default (`"online"`). Every PR query and
 * mutation key starts with `prPrefix`, and TanStack applies the defaults whenever one is built or
 * fetched, so registering them as the client learns the description (a restored or adopted ref
 * in the UI state, a resolve answer) puts them in place before anything of the change is asked;
 * a change whose defaults TanStack already holds is left as it is. TanStack has no way to remove
 * registered defaults; each is one small entry per local change seen.
 *
 * One class of writes is the exception, on GitHub PRs too: a PR's plain writes (`runPrWrite`)
 * always post at once, offline or not, since purr's own server answers them offline itself.
 */
const adoptNetworkPolicy = (ref: PrTab | null | undefined): void => {
  if (ref == null || directNeedsAccount(ref) !== false) return;
  if (queryClient.getQueryDefaults(prPrefix(ref)).networkMode === "always") return;
  queryClient.setQueryDefaults(prPrefix(ref), { networkMode: "always" });
  queryClient.setMutationDefaults(prPrefix(ref), { networkMode: "always" });
};

/**
 * `adoptNetworkPolicy` for each ref the UI state takes on: every ref it holds at launch, then, as
 * its refs change, each one it did not hold before (`previous`), so a change of one tab adopts
 * that tab's ref alone, never again every ref it already held.
 */
const adoptStateNetworkPolicies = (state: UiState, previous?: UiState): void => {
  if (
    previous !== undefined &&
    state.pr === previous.pr &&
    state.tabs === previous.tabs &&
    state.lastReviewRef === previous.lastReviewRef &&
    state.activeCommit === previous.activeCommit &&
    state.commitTabs === previous.commitTabs
  )
    return;
  const held = new Set(previous === undefined ? [] : allStateRefs(previous));
  for (const ref of allStateRefs(state)) if (!held.has(ref)) adoptNetworkPolicy(ref);
};

// The refs restored at launch, then every ref the UI state takes on (an open, an adopted
// description): the store calls its listeners as it changes, before anything renders from it.
adoptStateNetworkPolicies(useUi.getState());
useUi.subscribe(adoptStateNetworkPolicies);

/** Adopts `described`, a change's description: its network policy, and the UI state's refs of it. */
const adoptDescription = (described: PrTab): void => {
  adoptNetworkPolicy(described);
  if (hasDetails(described)) adoptPrDetails(described);
};

/**
 * The ref a locator's resolution names: refused as `change-unavailable` when it names none, which
 * closes the tab as a refused PR does.
 */
const resolvedRef = (resolved: PrResolveResult): PrTab => {
  if (resolved.ref === null) throw new ApiError(resolved.reason, 404, "change-unavailable");
  return resolved.ref;
};

/**
 * `describedRefOf`, asking the server what the locator names when no held ref describes it: the
 * server reads the locator, which takes no account and no GitHub read, and TanStack caches the
 * answer (`resolvePrQuery("locator")`). Either way the description is adopted
 * (`adoptDescription`), so a description held only in a cached batch reaches the tabs too. A read
 * that fails rejects as any request would; a locator the server does not resolve is refused
 * (`resolvedRef`).
 */
export const describeRef = async (ref: PrLocated): Promise<PrTab> => {
  const described = describedRefOf(ref) ?? resolvedRef(await resolvePr(ref.locator));
  adoptDescription(described);
  return described;
};

/**
 * The active tab's observer of its change's description, while nothing the UI state holds says
 * whether the change needs an account (a tab opened by its locator alone): the locator's own
 * resolution (`resolvePrQuery("locator")`, which purr's own server reads without the network, so
 * the browser's internet status never pauses it), selected as the ref it names (`resolvedRef`).
 * A local change opened while the browser is offline learns that it needs no account and its
 * reads run, while a GitHub PR's acting read, asked once the description lands, waits for the
 * browser under TanStack's default. A resolution lost to a transient failure is asked again on an
 * interval, as the acting read is. Not asking: an observer that never fetches.
 */
const descriptionObserver = (locator: string | undefined, asking: boolean) => ({
  ...resolvePrQuery("locator", locator ?? ""),
  enabled: asking,
  subscribed: asking,
  refetchInterval: (
    query: Query<PrResolveResult, Error, PrResolveResult, ReturnType<typeof resolvePrKey>>,
  ) =>
    query.state.status === "error" && isTransientError(query.state.error)
      ? ACTING_RECOVERY_MS
      : false,
  select: resolvedRef,
});

/** `needsAccountOf` for a ref, which may carry the answer itself. */
export const needsAccountOfRef = (ref: PrLocated): boolean | undefined =>
  directNeedsAccount(ref) ?? needsAccountOf(ref.locator);

/**
 * Learns `needsAccount` for a target no ref the client holds names (an inbox target, a detached
 * commit, a tab restored without it) before anything is asked of its account, by `describeRef`.
 */
export const ensureRef = async (ref: PrLocated): Promise<boolean> =>
  needsAccountOfRef(ref) ?? (await describeRef(ref)).needsAccount ?? true;

/**
 * Ensures the PR's acting answer is read and current before a request that
 * depends on it, so the request carries its identity and revision. Never
 * rejects: an answer that could not be read resolves null, and a refused one
 * stays the PR's answer until something re-reads it, so the PR's own routes
 * answer for themselves (a signed-out default answers 401 there, as before).
 * Null too while PR scoping is not installed or when the PR needs no account.
 */
export const ensureActing = async (ref: PrLocated): Promise<ActingAnswer | null> => {
  if (!isPrScoped()) return null;
  // A lookup that fails leaves it unknown, and an unknown target is asked as a GitHub one is.
  const needsAccount = needsAccountOfRef(ref) ?? (await ensureRef(ref).catch(() => true));
  if (!needsAccount) return null;
  // A refused read stands (TanStack marks it invalidated itself, so that says
  // nothing); a re-read is a fetch in flight, which `stale` and the account
  // handler start at once. A read lost to a transient failure is asked again.
  const state = queryClient.getQueryState<ActingAnswer>(actingKey(ref));
  if (state?.status === "error" && state.fetchStatus === "idle" && !isTransientError(state.error))
    return state.data ?? null;
  try {
    return await queryClient.fetchQuery(actingQuery(ref));
  } catch {
    return null;
  }
};

/**
 * Whether the PR's keys would be built before its acting answer is known:
 * PR scoping is installed and nothing is cached yet. An action that must
 * start in the same tick on an open tab awaits `ensureActing` only then.
 */
export const needsActing = (ref: PrLocated): boolean =>
  isPrScoped() && needsAccountOfRef(ref) !== false && actingOf(ref) === undefined;

/** A write gesture's binding: at once, or once the PR's acting answer is read. */
export type GestureStart = WriteBinding | Promise<WriteBinding>;

/**
 * Starts a write gesture on `pr`: the binding every write of it goes under, captured once (after
 * the PR's acting answer, when it has none yet). A gesture's follow-on writes (the resolve after
 * a reply) take this same binding, never the PR's binding of the moment.
 */
export const beginWriteGesture = (pr: PrLocated): GestureStart =>
  // The write's keys and its account check go under the PR's revision. Only a
  // PR with no acting answer yet waits: a write on an open tab starts at once.
  needsActing(pr)
    ? ensureActing(pr).then(() => captureWriteBinding(pr.locator))
    : captureWriteBinding(pr.locator);

/** Whether `ref` already has a cached acting answer (guess or answered). */
export const hasActingAnswer = (ref: PrLocated): boolean => actingOf(ref) !== undefined;

/**
 * Re-reads the PR's acting answer, observed or not; nothing when the PR has
 * none cached. A re-read already in flight is joined, never cancelled:
 * requests are waiting on it, and a cancelled one would send them under the
 * old revision. For an answer purr refused under a revision that has moved:
 * many are refused at once, and one read serves them all. Were it answered
 * before the move, the next refusal would ask again.
 */
export const staleActing = (pr: string): void => {
  void rereadActingWhere((query) => keyPr(query.queryKey) === pr);
};

/**
 * `staleActing` for a change told of (`pr-acting`), or one that may have been missed: nothing says
 * so again. A read in flight may have been answered before the change, so once it has landed the
 * answer is read again. It isn't cancelled: requests are waiting on it.
 */
export const staleActingOnceRead = async (ref: PrLocated): Promise<void> => {
  if (queryClient.getQueryState(actingKey(ref))?.fetchStatus === "fetching") {
    await queryClient.fetchQuery(actingQuery(ref)).catch(() => undefined);
  }
  staleActing(ref.locator);
};

/** Forces a fresh acting read (even when cached with staleTime Infinity). */
export const refreshActing = async (ref: PrLocated): Promise<ActingAnswer | null> => {
  if (!isPrScoped()) return null;
  try {
    return await queryClient.fetchQuery({ ...actingQuery(ref), staleTime: 0 });
  } catch {
    return null;
  }
};

/** Scopes every PR request and key to its PR's acting answer; returns the uninstall. */
export const installPrScope = (): (() => void) =>
  setPrScopeResolver({
    // The only server needs no looking up, which is asked with every request.
    hostOf: (pr) => soleHost()?.entry.host ?? hostOfRef(pr) ?? null,
    needsAccountOf,
    ensureRef,
    revisionOf: prRevisionOf,
    previousRevisionOf: previousPrRevisionOf,
    identityOf,
    incarnationOf: prIncarnationOf,
    isGuess: (pr) => hasUnansweredNotice(actingOf(pr)),
    ensure: async (ref) => {
      await ensureActing(ref);
    },
    refresh: async (ref) => {
      await refreshActing(ref);
    },
    stale: staleActing,
  });

const selectRevision = (answer: ActingAnswer): string => answer.revision;

// oxlint-disable-next-line purr/query-definitions -- the observer of no PR: never fetches
const NO_ACTING_ANSWER = {
  queryKey: actingKey("none"),
  enabled: false,
  // Nothing ever lands under this key, so there is nothing to listen for.
  subscribed: false,
  queryFn: (): Promise<ActingAnswer> => Promise.reject(new Error("no PR")),
};

/**
 * Reactive: whether `ref`'s change needs an account, as `ref` or the UI state's refs of it say;
 * undefined while none does, or for no ref.
 */
const useNeedsAccount = (ref: PrLocated | null): boolean | undefined => {
  const stored = useUi((state) => (ref ? needsAccountInState(state, ref.locator) : undefined));
  return ref === null ? undefined : (directNeedsAccount(ref) ?? stored);
};

/** Reactive: whether `ref` is a change no account serves (a local change), as its ref says. */
export const useNoAccount = (ref: PrLocated | null): boolean => useNeedsAccount(ref) === false;

/**
 * Reactive: the PR's acting answer once known (fetched when absent, like
 * `usePrRevision`); undefined without PR scoping, when the PR needs no account, or for no PR.
 */
export const useActing = (ref: PrLocated | null): ActingAnswer | undefined => {
  const scoped = isPrScoped();
  const noAccount = useNoAccount(ref);
  const options = useMemo(
    () => (scoped && ref && !noAccount ? actingQuery(ref) : NO_ACTING_ANSWER),
    [scoped, ref?.locator, noAccount],
  );
  return useQuery(options).data;
};

// oxlint-disable-next-line purr/query-definitions -- the observer of no PR: never fetches
const NO_ACTING = {
  queryKey: actingKey("none"),
  enabled: false,
  subscribed: false,
  queryFn: (): Promise<ActingAnswer> => Promise.reject(new Error("no PR")),
  select: selectRevision,
};

/**
 * Reactive: the revision PR keys go under without PR scoping, the only server's default account's
 * (`revisionOfPr`). With it installed, a PR's own answer says, and this names none.
 */
const useUnscopedRevision = (): string | null => {
  const read = (): string | null => (isPrScoped() ? null : (soleHost()?.revision ?? null));
  return useSyncExternalStore(subscribeAccountRevision, read, read);
};

/** The observer of the PR's revision (all of the answer that PR hooks read), and whether PR scoping is installed. */
const useRevisionObserver = (
  ref: PrLocated | null,
): { scoped: boolean; noAccount: boolean; result: UseQueryResult<string> } => {
  const scoped = isPrScoped();
  const noAccount = useNoAccount(ref);
  const options = useMemo(
    () =>
      scoped && ref && !noAccount ? { ...actingQuery(ref), select: selectRevision } : NO_ACTING,
    [scoped, ref?.locator, noAccount],
  );
  return { scoped, noAccount, result: useQuery(options) };
};

/**
 * Reactive: the PR's revision once its acting answer is known, undefined
 * until then, so a PR hook gates on `revision !== undefined` and re-keys
 * when it changes. Without PR scoping installed it is the default account's,
 * which a hook reads as known (or null for a PR that needs no account).
 */
export const usePrRevision = (ref: PrLocated | null): string | null | undefined => {
  const global = useUnscopedRevision();
  const { scoped, noAccount, result } = useRevisionObserver(ref);
  if (noAccount) return null;
  return scoped ? result.data : global;
};

/**
 * Why a PR has no acting answer for its views to wait on, else null: purr's own server could
 * not be reached for it (a transient failure past the quick retries), or it refused the PR
 * outright (a malformed locator, or another host's), which no wait will change.
 */
const waitingFailure = (data: unknown, reason: Error | null): Error | null =>
  data === undefined &&
  reason !== null &&
  (isTransientError(reason) ||
    (reason instanceof ApiError &&
      (reason.code === "invalid-locator" ||
        reason.code === "unserved-host" ||
        reason.code === "change-unavailable")))
    ? reason
    : null;

/**
 * Reactive: the PR's revision, as `usePrRevision` reads it, and why the PR
 * has no acting answer (`waitingFailure`), else null. One observer for
 * both: the session waits on that answer without asking for anything else,
 * so the failure is what it shows meanwhile — the failure the PR's own read
 * would have met. Cleared once the answer lands.
 */
export const usePrRevisionState = (
  ref: PrLocated | null,
): { revision: string | null | undefined; unreachable: Error | null } => {
  const global = useUnscopedRevision();
  const { scoped, noAccount, result } = useRevisionObserver(ref);
  const { data, error, failureReason } = result;
  // A recovery read resets `error` while it runs, and its quick retries keep
  // it running for seconds; `failureReason` holds the last failed attempt
  // through them, so the reason stands until an answer lands.
  const reason = error ?? failureReason;
  return {
    revision: noAccount ? null : scoped ? data : global,
    unreachable: waitingFailure(data, reason),
  };
};

/**
 * The active PR's (`state.pr`) revision, as `usePrRevisionState` reads it,
 * observed once for the whole app by `PrRevisionProvider` and handed down.
 * Every PR hook acts on the active PR (or none): a hook per call observing
 * the acting answer itself put well over a hundred observers on a diff page,
 * whose construction and per-render upkeep cost every file crossing frames.
 */
export interface ActivePrRevision {
  /** The PR observed, as the store holds it; null for none. */
  readonly ref: PrLocated | null;
  /** Its `prKey`; null for none. */
  readonly pr: string | null;
  readonly revision: string | null | undefined;
  readonly unreachable: Error | null;
}

/** Provided by `PrRevisionProvider`; null outside it. */
export const ActivePrRevisionContext = createContext<ActivePrRevision | null>(null);

/**
 * Reactive: the PR's current binding incarnation from its acting answer, which alone moves it;
 * null when the answer names none, for a change no account serves (it has no acting answer and
 * no binding) or without PR scoping; undefined until it is known.
 */
export const usePrIncarnation = (ref: PrLocated | null): string | null | undefined => {
  const active = useContext(ActivePrActingContext);
  const noAccount = useNoAccount(ref);
  const matchesActive = ref !== null && active !== null && active.pr === prKey(ref);
  const otherActing = useActing(ref !== null && !matchesActive ? ref : null);
  if (!isPrScoped() || noAccount) return null;
  if (ref === null) return undefined;
  return (matchesActive ? active.acting : otherActing)?.incarnation;
};

/** The user id of the identity the active PR's views act as; null while unknown, or for another PR. */
export const useActingIdentityKey = (ref: PrLocated | null): string | null => {
  const active = useContext(ActivePrActingContext);
  return ref !== null && active?.pr === prKey(ref) ? (active.acting?.identityKey ?? null) : null;
};

/** The active PR's full acting answer, shared by `PrRevisionProvider` so tab identity surfaces avoid duplicate observers. */
export interface ActivePrActing {
  readonly ref: PrLocated | null;
  readonly pr: string | null;
  readonly acting: ActingAnswer | undefined;
}

/** Provided by `PrRevisionProvider`; null outside it. */
export const ActivePrActingContext = createContext<ActivePrActing | null>(null);

/** The single observer of the active PR's acting answer and revision: `PrRevisionProvider`'s values. */
export const useActivePrValues = (
  ref: PrLocated | null,
): { revision: ActivePrRevision; acting: ActivePrActing } => {
  const global = useUnscopedRevision();
  const scoped = isPrScoped();
  const needsAccount = useNeedsAccount(ref);
  const noAccount = needsAccount === false;
  // A change nothing yet describes is described first: by a ref the client already holds
  // (`describedRefOf`), else by its locator's resolution (`descriptionObserver`); either is
  // adopted (`adoptDescription`). Its acting answer is asked only once the description says the
  // change needs an account.
  const describing = scoped && ref !== null && needsAccount === undefined;
  const held = describing ? describedRefOf(ref) : undefined;
  const asking = describing && held === undefined;
  const description = useQuery(
    useMemo(
      () => descriptionObserver(ref?.locator, asking),
      // oxlint-disable-next-line react-hooks/exhaustive-deps -- the ref's identity is its locator
      [asking, ref?.locator],
    ),
  );
  const described = held ?? (asking ? description.data : undefined);
  useEffect(() => {
    if (described !== undefined) adoptDescription(described);
  }, [described]);
  const options = useMemo(
    () => (scoped && ref && needsAccount === true ? actingQuery(ref) : NO_ACTING_ANSWER),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the ref's identity is its locator
    [scoped, ref?.locator, needsAccount],
  );
  const { data, error, failureReason } = useQuery(options);
  const revisionValue = noAccount ? null : scoped ? data?.revision : global;
  // A failed description is the change's own failure, as the acting read's is.
  const reason =
    error ?? failureReason ?? (asking ? (description.error ?? description.failureReason) : null);
  const unreachable = waitingFailure(revisionValue, reason);
  const revision = useMemo(
    () => ({
      ref,
      pr: ref === null ? null : prKey(ref),
      revision: revisionValue,
      unreachable,
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the ref's identity is its locator
    [ref?.locator, revisionValue, unreachable],
  );
  const acting = useMemo(
    () => ({
      ref,
      pr: ref === null ? null : prKey(ref),
      acting: scoped && !noAccount ? data : undefined,
    }),
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the ref's identity is its locator
    [ref?.locator, noAccount, scoped, data],
  );
  return { revision, acting };
};

/** The one observer of the active PR's revision: `PrRevisionProvider`'s value. */
export const useActivePrRevisionValue = (ref: PrLocated | null): ActivePrRevision =>
  useActivePrValues(ref).revision;

const NO_ACTIVE_PR: Pick<ActivePrRevision, "revision" | "unreachable"> = {
  revision: undefined,
  unreachable: null,
};

/** The provided state for `ref`, falling back to cached `actingOf(ref)` if a transition or prod render misses the provider. */
const activeStateOf = (
  active: ActivePrRevision | null,
  ref: PrLocated,
): Pick<ActivePrRevision, "revision" | "unreachable"> => {
  if (active !== null && (active.ref === ref || active.pr === prKey(ref))) return active;
  if (active !== null || !import.meta.env.DEV) {
    if (needsAccountOfRef(ref) === false) return { revision: null, unreachable: null };
    return { revision: actingOf(ref)?.revision, unreachable: null };
  }
  throw new Error(`${prKey(ref)}: a PR hook rendered outside a PrRevisionProvider for its PR`);
};

/**
 * Reactive, observing nothing: `usePrRevisionState` for the active PR, read
 * from `PrRevisionProvider`. `ref` is the active PR or null; any other PR
 * throws, as does a missing provider while PR scoping is installed. Without
 * PR scoping it is the only server's default account's revision, as
 * `usePrRevisionState` reads it.
 */
export const useActivePrRevisionState = (
  ref: PrLocated | null,
): Pick<ActivePrRevision, "revision" | "unreachable"> => {
  const global = useUnscopedRevision();
  const active = useContext(ActivePrRevisionContext);
  if (!isPrScoped()) return { revision: global, unreachable: null };
  return ref === null ? NO_ACTIVE_PR : activeStateOf(active, ref);
};

/**
 * Reactive, observing nothing: `usePrRevision` for the active PR, read from
 * `PrRevisionProvider` (see `useActivePrRevisionState`). PR hooks gate on
 * `revision !== undefined` and re-key when it changes.
 */
export const useActivePrRevision = (ref: PrLocated | null): string | null | undefined => {
  const global = useUnscopedRevision();
  const active = useContext(ActivePrRevisionContext);
  if (!isPrScoped()) return global;
  return ref === null ? undefined : activeStateOf(active, ref).revision;
};

const NO_QUERIES: readonly never[] = [];

/** The open tabs' cached revisions by `prKey`, as `OpenTabRevisionsProvider` observes them. */
export type OpenTabRevisions = Readonly<Record<string, string>>;

/** Provided by `OpenTabRevisionsProvider`; null outside it. */
export const OpenTabRevisionsContext = createContext<OpenTabRevisions | null>(null);

/**
 * The open tabs' cached revisions, through one observer per open tab that
 * fetches nothing: `OpenTabRevisionsProvider`'s value for `usePrRevisions`. The
 * same observers keep every open tab's answer from being garbage-collected
 * (see `actingQuery`). Only answered tabs are named; empty without PR scoping.
 */
export const useOpenTabRevisionsValue = (tabs: readonly PrLocated[]): OpenTabRevisions => {
  const scoped = isPrScoped();
  const queries = useMemo(
    () =>
      scoped
        ? tabs.map((ref) =>
            needsAccountOfRef(ref) !== false
              ? { ...actingQuery(ref), enabled: false }
              : NO_ACTING_ANSWER,
          )
        : NO_QUERIES,
    [scoped, tabs],
  );
  const combine = useCallback(
    (results: readonly { data?: ActingAnswer | undefined }[]): OpenTabRevisions => {
      const revisions: Record<string, string> = {};
      results.forEach((result, index) => {
        const tab = tabs[index];
        if (tab !== undefined && result.data !== undefined) {
          revisions[prKey(tab)] = result.data.revision;
        }
      });
      return revisions;
    },
    [tabs],
  );
  return useQueries({ queries, combine });
};

/**
 * Reactive, observing nothing: the cached revisions of several open tabs,
 * joined into one string, for a hook reading several PRs' cached queries (a
 * memo dependency that changes when any of their revisions does), read from
 * `OpenTabRevisionsProvider`, which observes every open tab's answer once: an
 * observer per tab at each caller put one on every tab for each of a dozen
 * callers, re-set on each of their renders. Each ref is an open tab (a tab
 * with no answer yet reads ""); a missing provider throws while PR scoping is
 * installed. The only server's default account's revision without PR scoping.
 */
export const usePrRevisions = (refs: readonly PrLocated[]): string => {
  const global = useUnscopedRevision();
  const open = useContext(OpenTabRevisionsContext);
  if (!isPrScoped()) return global ?? "";
  if (open === null) throw new Error("usePrRevisions rendered outside an OpenTabRevisionsProvider");
  return refs.map((ref) => open[prKey(ref)] ?? "").join(",");
};
