import { prApiPath } from "@purr/api-types";
import { createContext, useCallback, useContext, useMemo, useRef } from "react";
import {
  useQueries,
  useQuery,
  useQueryClient,
  type DefaultError,
  type NotifyOnChangeProps,
  type UseQueryResult,
} from "@tanstack/react-query";
import type {
  PrLocated,
  ProviderCapability,
  RangeViewPayload,
  SessionPayload,
  WhitespaceMode,
} from "@purr/api-types";
import type { PendingReview } from "../lib/pendingReview.ts";
import { DiffSurfaceContext } from "../lib/diffSurface.ts";
import { isFetchedScope, type SessionWithRanges } from "../lib/scope.ts";
import {
  DiscardedResponseError,
  incarnationOf,
  isOwnerChanged,
  isSnapshotChangedError,
  type ContentIncarnation,
} from "../api.ts";
import { queryClient } from "../queryClient.ts";
import { getClientEpoch } from "./clientEpoch.ts";
import { SupersededAnswer, adopts } from "../lib/adoption.ts";
import { adoptMode, modeGen } from "../lib/whitespaceMode.ts";
import { outdatesArtifactLists, outdatesReviewViews } from "../lib/sessionChange.ts";
import { handleNewCarryOver, sameCarryOver, toastNewCarryOver } from "../lib/carryOver.ts";
import { applyPendingReview, usePendingReview } from "../lib/pendingReview.ts";
import { getUndoIntentToken } from "../lib/undoToken.ts";
import {
  getPrefetchedRangeScope,
  invalidateReviewViews,
  needViews,
  reviewGeneration,
  reviewReadInterval,
  tagReviewAnswer,
  shareReviewAnswer,
  usePrefetchedRangeScope,
} from "../lib/reviewDemand.ts";
import { adoptPrDetails, useUi } from "../store.ts";
import { defineQuery, isTerminalError, type QueryDef, type QueryMeta } from "./define.ts";
import { prKey, rangePrefix, sessionDisabledKey, sessionKey } from "./keys.ts";
import { rangeViewQuery, getRequestedRangeScopes } from "./range.ts";
import { snapshotApiContent } from "./snapshot.ts";
import { previousGithubData } from "./account.ts";
import { invalidateArtifactLists } from "./artifactLists.ts";
import { useActivePrRevision, useActivePrRevisionState } from "./acting.ts";
import { useSessionProjection } from "./sessionMutations.ts";

import type { PrTab, ReadScope } from "../lib/prRef.ts";
const emptyProjectionRef: PrTab = {
  locator: "none",
  repoPath: "",
  repoName: "",
  repoOwner: "",
  number: 0,
};

export interface SessionAttempt {
  undoIntentToken: number;
  modeGen: number;
}

export const sessionQuery = (
  ref: PrLocated,
  revision?: string | null,
): QueryDef<
  SessionPayload & ContentIncarnation,
  DefaultError,
  ReturnType<typeof sessionKey>,
  SessionAttempt
> =>
  defineQuery({
    class: "snapshot",
    account: "github",
    route: "GET session",
    queryKey: sessionKey(ref, revision),
    // This answer carries an ordered owner-ledger stamp.
    refetchInterval: (query) => reviewReadInterval(ref, query),
    structuralSharing: shareReviewAnswer,
    refetchOnMount: (query) => query.state.isInvalidated,
    retry: (failures: number, error: unknown) =>
      (isOwnerChanged(error) ||
        error instanceof SupersededAnswer ||
        error instanceof DiscardedResponseError) &&
      failures < 5,
    retryDelay: (failures: number) => 250 * 2 ** failures,
    terminal: (error: unknown) => !isOwnerChanged(error) && isTerminalError(error),
    captureAttempt: (): SessionAttempt => ({
      undoIntentToken: getUndoIntentToken(),
      modeGen: modeGen(),
    }),
    onAdopt: ({ prev, next, attempt }) => {
      // Any answer names its PR: a tab a link opened by its locator alone, active or not,
      // takes its details from the first one.
      adoptPrDetails(next.ref);
      adoptMode(next.mode, attempt?.modeGen);
      if (prev !== undefined && prev.summary) {
        const beforeCarry = prev.summary.carryOver;
        if (
          next.summary.carryOver !== null &&
          !sameCarryOver(beforeCarry, next.summary.carryOver)
        ) {
          handleNewCarryOver(ref, beforeCarry, next.summary.carryOver, attempt?.undoIntentToken);
          needViews(ref, "fresh");
        }
        if (getUndoIntentToken() === attempt?.undoIntentToken) {
          toastNewCarryOver(ref, beforeCarry, next.summary.carryOver);
        }
      }
      // The first answer replaces nothing, but a range read begun before it is dropped too.
      if (prev === undefined || outdatesReviewViews(prev, next)) {
        void queryClient.cancelQueries({ queryKey: rangePrefix(ref) });
        if (prev !== undefined) invalidateReviewViews(ref);
      }
      // The lists' last answers stand in while they are read again (no placeholder, so the
      // artifact reader stays mounted with its scroll).
      if (prev !== undefined && outdatesArtifactLists(prev, next))
        void invalidateArtifactLists(ref);
    },
    queryFn: async (ctx?: unknown): Promise<SessionPayload & ContentIncarnation> => {
      const signal =
        ctx && typeof ctx === "object" && "signal" in ctx && ctx.signal instanceof AbortSignal
          ? ctx.signal
          : undefined;
      const generation = reviewGeneration(ref);
      const definition = sessionQuery(ref);
      const meta =
        ctx && typeof ctx === "object" && "meta" in ctx && ctx.meta && typeof ctx.meta === "object"
          ? // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- defineQuery attaches QueryMeta
            (ctx.meta as QueryMeta<SessionPayload, SessionAttempt>)
          : definition.meta;
      const current = queryClient.getQueryData(definition.queryKey);
      const cached =
        current ?? previousGithubData<SessionPayload>(queryClient, definition.queryKey);
      const attempt = meta.captureAttempt?.();
      const epoch = getClientEpoch(prKey(ref));
      const query = queryClient
        .getQueryCache()
        .find({ queryKey: definition.queryKey, exact: true });
      let answer: SessionPayload & ContentIncarnation;
      try {
        const fresh = await snapshotApiContent<SessionPayload>(
          ref,
          `${prApiPath(ref)}/session`,
          cached?.snapshotId,
          { signal },
        );
        if (adopts(ref, cached, fresh)) answer = tagReviewAnswer(fresh, generation);
        else if (cached !== undefined) answer = cached;
        else throw new SupersededAnswer();
      } catch (error) {
        if (isSnapshotChangedError(error) && current !== undefined) answer = current;
        else throw error;
      }
      signal?.throwIfAborted();
      if (
        epoch !== getClientEpoch(prKey(ref)) ||
        query !== queryClient.getQueryCache().find({ queryKey: definition.queryKey, exact: true })
      )
        throw new DiscardedResponseError("Session read is no longer current");
      meta.onAdopt?.({ prev: cached, next: answer, attempt: attempt! });
      return answer;
    },
  });

export type SessionContextValue =
  | { prKey: string; session: SessionWithRanges | undefined }
  | undefined;

const EMPTY_SESSION_CONTEXT: { prKey: string | null; session: undefined } = {
  prKey: null,
  session: undefined,
};

export const extractSessionContext = (
  value: SessionContextValue,
): { prKey: string | null; session: SessionWithRanges | undefined } => {
  return value ?? EMPTY_SESSION_CONTEXT;
};

export const SessionContext = createContext<SessionContextValue>(undefined);

const selectSnapshotId = (s: SessionPayload): string => s.snapshotId ?? "unbound";

const selectRepo = (s: SessionPayload): string => s.repo;

/** The repository and head commit a PR's relative images are read at, joined by a NUL. */
const selectImageBase = (s: SessionPayload): string => `${s.repo}\u0000${s.head}`;

const selectIncarnation = (s: SessionPayload): string | null | undefined => incarnationOf(s);

const NO_NOTIFY_PROPS: NotifyOnChangeProps = [];

export const DISABLED_SESSION_QUERY_OPTIONS = {
  queryKey: sessionDisabledKey(),
  queryFn: (): Promise<SessionPayload> => Promise.reject(new Error("no PR open")),
  enabled: false,
  subscribed: false,
  notifyOnChangeProps: NO_NOTIFY_PROPS,
};

/**
 * `select` of `pr`'s session, kept in no cache of its own: the session context's answer when it
 * holds `pr`, otherwise the session query read through `select` (so a reader re-renders only when
 * its answer changes), fetched only when `enabled` and the PR's account is known. Undefined while
 * neither has it.
 */
const useSessionSelect = <T>(
  pr: PrLocated | null,
  select: (session: SessionPayload) => T,
  enabled: boolean,
): T | undefined => {
  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === prKey(pr) && ctxSession);
  const isEnabled = enabled && account !== undefined;
  const query = useMemo(
    () => (pr && !isMatch ? sessionQuery(pr, account) : undefined),
    [pr?.locator, isMatch, account],
  );
  const queryOptions = useMemo(
    () =>
      query
        ? {
            ...query,
            enabled: isEnabled,
            select,
            placeholderData: () => previousGithubData<SessionPayload>(client, query.queryKey),
          }
        : DISABLED_SESSION_QUERY_OPTIONS,
    [query, isEnabled, select, client],
  );
  const { data } = useQuery(queryOptions);
  return isMatch && ctxSession ? select(ctxSession) : data;
};

export const useSnapshotId = (
  pr: PrLocated | null,
  options?: { enabled?: boolean },
): string | undefined => useSessionSelect(pr, selectSnapshotId, options?.enabled ?? true);

const selectCommitsLoading = ({ commitsLoading }: SessionPayload): boolean => commitsLoading;

/** Whether commits of `pr` are still being read. Observes the session without fetching it. */
export const useCommitsLoading = (pr: PrLocated | null): boolean =>
  useSessionSelect(pr, selectCommitsLoading, false) ?? false;

/**
 * The repository `pr`'s session opened at, the only one its scoped repository routes answer for.
 * After a rename or transfer that is not `pr.repoPath`, which keeps the name in the locator. Until
 * the session is known, `pr.repoPath`. Observes the session without fetching it.
 */
export const useSessionRepo = (pr: PrTab | null): string | undefined =>
  useSessionSelect(pr, selectRepo, false) ?? pr?.repoPath;

/**
 * The binding incarnation `pr`'s session (its PR body, say) was read under; undefined until
 * it is known. Observes the session without fetching it.
 */
export const useSessionIncarnation = (pr: PrLocated | null): string | null | undefined => {
  const account = useActivePrRevision(pr);
  const queryOptions = useMemo(
    () =>
      pr && account !== undefined
        ? { ...sessionQuery(pr, account), enabled: false, select: selectIncarnation }
        : DISABLED_SESSION_QUERY_OPTIONS,
    [pr?.locator, account],
  );
  return useQuery(queryOptions).data;
};

/**
 * The repository and head commit of `pr`'s session, which its relative images are read at;
 * undefined until the session is known. Observes the session without fetching it.
 */
export const useSessionImageBase = (
  pr: PrLocated | null,
): { repo: string; head: string } | undefined => {
  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(
    useContext(SessionContext),
  );
  const isMatch = Boolean(pr && ctxPrKey === prKey(pr) && ctxSession);
  const queryOptions = useMemo(() => {
    if (!pr || isMatch || account === undefined) return DISABLED_SESSION_QUERY_OPTIONS;
    const query = sessionQuery(pr, account);
    return {
      ...query,
      enabled: false,
      select: selectImageBase,
      placeholderData: () => previousGithubData<SessionPayload>(client, query.queryKey),
    };
  }, [pr?.locator, isMatch, account, client]);
  const { data } = useQuery(queryOptions);
  const joined = isMatch && ctxSession ? selectImageBase(ctxSession) : data;
  return useMemo(() => {
    if (typeof joined !== "string") return undefined;
    const [repo = "", head = ""] = joined.split("\u0000");
    return repo && head ? { repo, head } : undefined;
  }, [joined]);
};

export const composeSession = (
  session: SessionPayload | undefined,
  views: Record<string, RangeViewPayload>,
  pending: readonly PendingReview[] = [],
  pr: PrLocated | null = null,
): SessionWithRanges | undefined => {
  if (!session) return undefined;
  const sinceRevs = new Set(session.sinceRevs);
  for (const view of Object.values(views))
    for (const rev of view.sinceRevs ?? []) sinceRevs.add(rev);
  const mergedRanges = { ...(session as SessionWithRanges).ranges, ...views };
  const composed = { ...session, ranges: mergedRanges, sinceRevs: [...sinceRevs] };
  return pending.length === 0 ? composed : applyPendingReview(composed, pending, pr);
};

export const openRangeScopes = (pr: PrLocated | null): readonly string[] => {
  if (!pr) return [];
  const state = useUi.getState();
  const activePr = state.pr;
  const isPrActive = activePr && prKey(activePr) === prKey(pr);
  const currentScope = isPrActive ? state.scope : state.stash[pr.locator]?.scope;
  const prefetched = getPrefetchedRangeScope(pr);
  const scopes = new Set<string>();
  if (currentScope && isFetchedScope(currentScope)) scopes.add(currentScope);
  if (prefetched) scopes.add(prefetched);
  for (const s of getRequestedRangeScopes(pr)) scopes.add(s);
  return Array.from(scopes);
};

const NO_VIEWS: Record<string, RangeViewPayload> = {};
const EMPTY_SCOPES: readonly string[] = [];
const EMPTY_QUERIES: readonly never[] = [];
const EMPTY_QUERIES_OPTIONS = {
  queries: EMPTY_QUERIES,
  combine: () => NO_VIEWS,
  subscribed: false,
};
const DISABLED_RANGE_VIEWS_OPTIONS = { enabled: false } as const;

interface RangeViewsOptions {
  enabled?: boolean;
  session?: SessionPayload;
}

export const useRangeViews = (
  ref: PrLocated | null,
  options?: RangeViewsOptions,
): Record<string, RangeViewPayload> => useRangeViewsAt(ref, useActivePrRevision(ref), options);

/**
 * `useRangeViews` for a caller that already reads the PR's revision
 * (`account`, from `useActivePrRevision(ref)`): the session hooks.
 */
const useRangeViewsAt = (
  ref: PrLocated | null,
  account: string | null | undefined,
  options?: RangeViewsOptions,
): Record<string, RangeViewPayload> => {
  const client = useQueryClient();
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const isMatch = Boolean(ref && ctxPrKey && ctxPrKey === prKey(ref) && ctxSession);
  const sessionFromContext = isMatch ? ctxSession : undefined;
  const currentScope = useUi((state) => {
    if (!ref) return undefined;
    const activePr = state.pr;
    const isPrActive = activePr && prKey(activePr) === prKey(ref);
    return isPrActive ? state.scope : state.stash[ref.locator]?.scope;
  });
  const prefetched = usePrefetchedRangeScope(ref);
  // A reader observes: without a supplied or matching-context session, a
  // cache-only observer keeps this hook re-rendering when the session lands.
  const needsOwnObserver =
    ref !== null && sessionFromContext === undefined && options?.session === undefined;
  const sessionQueryOptions = useMemo(
    () => {
      if (!needsOwnObserver || !ref) return DISABLED_SESSION_QUERY_OPTIONS;
      const definition = sessionQuery(ref, account);
      return {
        ...definition,
        enabled: false,
        placeholderData: () => previousGithubData<SessionPayload>(client, definition.queryKey),
      };
    },
    // oxlint-disable-next-line react-hooks/exhaustive-deps -- the ref's identity is its locator
    [needsOwnObserver, ref?.locator, client, account],
  );
  const sessionQueryResult = useQuery(sessionQueryOptions);
  const session = options?.session ?? sessionFromContext ?? sessionQueryResult.data;
  const snapshotId = session ? (session.snapshotId ?? "unbound") : undefined;
  const hideWhitespace = useUi((s) => s.hideWhitespace);
  const mode: WhitespaceMode = session?.mode ?? (hideWhitespace ? "hidden" : "shown");

  const scopes = useMemo(() => {
    if (!ref) return EMPTY_SCOPES;
    const set = new Set<string>();
    if (currentScope && isFetchedScope(currentScope)) set.add(currentScope);
    if (prefetched) set.add(prefetched);
    return set.size === 0 ? EMPTY_SCOPES : Array.from(set);
  }, [ref, currentScope, prefetched]);

  const last = useRef<Record<string, RangeViewPayload>>(NO_VIEWS);

  const combine = useCallback(
    (results: readonly UseQueryResult<RangeViewPayload>[]) => {
      if (ref === null) return NO_VIEWS;
      const views: Record<string, RangeViewPayload> = {};
      for (let i = 0; i < scopes.length; i++) {
        const data = results[i]?.data;
        const scope = scopes[i];
        if (data !== undefined && scope !== undefined) views[scope] = data;
      }
      const previous = last.current;
      const prevKeys = Object.keys(previous);
      const newKeys = Object.keys(views);
      const same =
        newKeys.length === prevKeys.length &&
        newKeys.every((scope) => views[scope] === previous[scope]);
      if (!same) {
        last.current = views;
      }
      return last.current;
    },
    [ref, scopes],
  );

  const isEnabled =
    options?.enabled !== false && ref !== null && session !== undefined && account !== undefined;

  const queries = useMemo(
    () =>
      scopes.length === 0
        ? EMPTY_QUERIES
        : scopes.map((scope) => {
            const def = rangeViewQuery(ref!, snapshotId ?? "unbound", scope, mode, account);
            return {
              ...def,
              enabled: isEnabled && isFetchedScope(scope),
              placeholderData: () => previousGithubData<RangeViewPayload>(client, def.queryKey),
            };
          }),
    [ref?.locator, snapshotId, scopes, mode, isEnabled, client, account],
  );

  const queriesOptions = useMemo(
    () => (scopes.length === 0 ? EMPTY_QUERIES_OPTIONS : { queries, combine }),
    [queries, combine, scopes.length],
  );

  const result = useQueries(queriesOptions);
  return result;
};

/* oxlint-disable @tanstack/query/no-unstable-deps */
export const useConsumerSession = (ref?: PrTab | null): SessionWithRanges | undefined => {
  const client = useQueryClient();
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const uiPr = useRoutedPr();
  const pr = ref !== undefined ? ref : uiPr;
  const account = useActivePrRevision(pr);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);

  const isEnabled = pr !== null && !isMatch;
  const query = useMemo(
    () => (isEnabled && pr ? sessionQuery(pr, account) : undefined),
    [isEnabled, pr?.locator, account],
  );
  const sessionQueryOptions = useMemo(
    () =>
      isEnabled && query
        ? {
            ...query,
            enabled: account !== undefined,
            placeholderData: () => previousGithubData<SessionPayload>(client, query.queryKey),
          }
        : DISABLED_SESSION_QUERY_OPTIONS,
    [query, isEnabled, account],
  );
  const { data: observerData } = useQuery(sessionQueryOptions);
  const session = isMatch ? ctxSession : observerData;
  const rangeViewsOptions = useMemo(
    () => (isEnabled ? { session, enabled: isEnabled } : DISABLED_RANGE_VIEWS_OPTIONS),
    [session, isEnabled],
  );
  const views = useRangeViewsAt(isEnabled ? pr : null, account, rangeViewsOptions);
  const pending = usePendingReview(isEnabled ? pr : null);
  const composed = useMemo(
    () => (isMatch ? ctxSession : composeSession(session, views, pending, pr)),
    [isMatch, ctxSession, session, views, pending, pr],
  );
  return useSessionProjection(pr ?? emptyProjectionRef, composed, !isMatch);
};
/* oxlint-enable @tanstack/query/no-unstable-deps */

export const useCachedSession = (ref: PrLocated | null): SessionWithRanges | undefined => {
  const client = useQueryClient();
  const account = useActivePrRevision(ref);
  const query = useMemo(
    () => (ref ? sessionQuery(ref, account) : { queryKey: sessionDisabledKey() }),
    [ref?.locator, client, account],
  );
  const queryOptions = useMemo(
    () => ({
      ...query,
      enabled: false,
      placeholderData: () =>
        ref ? previousGithubData<SessionPayload>(client, query.queryKey) : undefined,
    }),
    [query],
  );
  const { data: session } = useQuery(queryOptions);
  const views = useRangeViewsAt(ref, account, { enabled: false, session });
  const pending = usePendingReview(ref);
  const composed = useMemo(
    () => composeSession(session, views, pending),
    // oxlint-disable-next-line @tanstack/query/no-unstable-deps -- range views are stabilized by useRangeViews
    [session, views, pending],
  );
  return useSessionProjection(ref ?? emptyProjectionRef, composed);
};

/**
 * One yes-or-no answer of the routed PR's session, `flag` read from it; undefined until the
 * session has loaded. Reads the session query through `select` (as `useSnapshotId` does), never
 * fetching it itself, so a surface asking re-renders only when this one answer changes. `flag`
 * must be stable.
 */
const useSessionAnswer = (flag: (session: SessionPayload) => boolean): boolean | undefined => {
  const answer = useSessionSelect(useRoutedPr(), flag, false);
  return typeof answer === "boolean" ? answer : undefined;
};

/**
 * `useSessionAnswer`, false until the session has loaded: a surface the answer gates never
 * shows, not even briefly.
 */
export const useSessionFlag = (flag: (session: SessionPayload) => boolean): boolean =>
  useSessionAnswer(flag) === true;

/** Whether the routed PR's provider offers `capability`: its session's answer. */
export const useCapability = (capability: ProviderCapability): boolean =>
  useSessionFlag(
    useCallback(
      (session: SessionPayload): boolean => session.capabilities[capability],
      [capability],
    ),
  );

/**
 * Whether the routed PR's session says its provider does not offer `capability`. False while
 * the session is unknown: a read the capability gates is skipped only once the provider is known
 * not to serve it, and is otherwise asked (and answered `unsupported` where it is not served).
 */
export const useCapabilityRefused = (capability: ProviderCapability): boolean =>
  useSessionAnswer(
    useCallback(
      (session: SessionPayload): boolean => session.capabilities[capability],
      [capability],
    ),
  ) === false;

/**
 * Whether the routed change is served `capability` with no session to ask (a tab whose session is
 * still loading, or failed): its ref's answer, which is its session's own. The server builds both
 * from one source, sends it on every ref it builds for one change, and a loaded session's ref is
 * adopted into the tab. Undefined while the tab's ref says nothing of it: a tab whose ref the
 * server has not described yet (a link opened by its locator alone), or one taken from a list
 * row, which carries no capabilities.
 */
export const useRefCapability = (capability: ProviderCapability): boolean | undefined =>
  useRoutedPr()?.capabilities?.[capability];

/**
 * The routed change's provider as the user reads it ("GitHub", "Demo"), as its ref says (the
 * server names it on every ref it sends for one change); null while its ref does not say.
 */
export const useProviderName = (): string | null => useRoutedPr()?.providerName ?? null;

const readNoConnection = (session: SessionPayload): boolean => session.connection === null;

/**
 * Whether the routed PR is reached through no connection of its own (a change a local provider
 * serves): GitHub being unreachable does not take it offline. False until its session loads.
 */
export const useServedWithoutConnection = (): boolean => useSessionFlag(readNoConnection);

const readStatusPolled = (session: SessionPayload): boolean => session.statusPolled;

/** Whether the server polls the routed PR for what moved outside purr: its session's answer. */
export const useStatusPolled = (): boolean => useSessionFlag(readStatusPolled);

export const useRoutedPr = (): PrTab | null => {
  const surface = useContext(DiffSurfaceContext);
  const pr = useUi((state) => (state.routeSettled ? state.pr : null));
  return surface.kind === "commit" ? null : pr;
};

/**
 * The routed change whose session says its provider has no people: its locator, or null when the
 * routed change has people or its session is unknown. The one decision behind every people read
 * (`peopleRefusedIn`).
 */
export const usePeopleRefusedLocator = (): string | null => {
  const routedPr = useRoutedPr();
  const refused = useCapabilityRefused("people");
  return refused && routedPr !== null ? routedPr.locator : null;
};

/**
 * `usePeopleRefusedLocator`, observed once at the app's root by `PrRevisionProvider` for rows
 * that repeat (an avatar adds no observer); `undefined` outside the provider.
 */
export const PeopleRefusedContext = createContext<string | null | undefined>(undefined);

/**
 * Whether a people read (a profile, a picture) under `scope` is known to have no answer: its
 * change is the routed one, whose session says its provider has no people (`refusedLocator`, as
 * `usePeopleRefusedLocator` answers). Any other change's read is asked, and answered
 * `unsupported` where its provider has none.
 */
export const peopleRefusedIn = (scope: ReadScope, refusedLocator: string | null): boolean =>
  scope.kind === "pr" && scope.pr.locator === refusedLocator;

/** `peopleRefusedIn` for one read, observing the routed session itself. */
export const usePeopleRefusedIn = (scope: ReadScope): boolean =>
  peopleRefusedIn(scope, usePeopleRefusedLocator());

/* oxlint-disable typescript/no-unsafe-type-assertion */
const contextSuccessQuery = (session: SessionWithRanges): UseQueryResult<SessionWithRanges> =>
  ({
    data: session,
    status: "success",
    fetchStatus: "idle",
    isSuccess: true,
    isPending: false,
    isLoading: false,
    isError: false,
    error: null,
    refetch: () =>
      Promise.resolve({ data: session } as unknown as UseQueryResult<SessionWithRanges>),
  }) as unknown as UseQueryResult<SessionWithRanges>;
/* oxlint-enable typescript/no-unsafe-type-assertion */

/* oxlint-disable @tanstack/query/no-rest-destructuring, @tanstack/query/no-unstable-deps, typescript/no-unsafe-type-assertion */
export const useSession = (): UseQueryResult<SessionWithRanges> => {
  const client = useQueryClient();
  const contextValue = useContext(SessionContext);
  const { prKey: ctxPrKey, session: ctxSession } = extractSessionContext(contextValue);
  const pr = useRoutedPr();
  const { revision: account, unreachable: actingUnreachable } = useActivePrRevisionState(pr);
  const targetPrKey = pr ? prKey(pr) : null;
  const isMatch = Boolean(pr && ctxPrKey && ctxPrKey === targetPrKey && ctxSession);
  const sessionFromContext = isMatch ? ctxSession : undefined;

  const query = useMemo(
    () =>
      pr
        ? sessionQuery(pr, account)
        : {
            queryKey: sessionDisabledKey(),
            queryFn: (): Promise<SessionPayload> => Promise.reject(new Error("no PR open")),
          },
    [pr?.locator, client, account],
  );
  const isEnabled = pr !== null && sessionFromContext === undefined;
  const sessionQueryOptions = useMemo(
    () => ({
      ...query,
      enabled: isEnabled && account !== undefined,
      placeholderData: () =>
        pr ? previousGithubData<SessionPayload>(client, query.queryKey) : undefined,
    }),
    [query, isEnabled],
  );
  const sessionQueryResult = useQuery(sessionQueryOptions);
  const session = sessionFromContext ?? sessionQueryResult.data;
  const rangeViewsOptions = useMemo(() => ({ session, enabled: isEnabled }), [session, isEnabled]);
  const views = useRangeViewsAt(isEnabled ? pr : null, account, rangeViewsOptions);
  const pending = usePendingReview(isEnabled ? pr : null);
  const baseComposed = useMemo(
    () => sessionFromContext ?? composeSession(session, views, pending, pr),
    [sessionFromContext, session, views, pending, pr],
  );
  const composed = useSessionProjection(
    pr ?? emptyProjectionRef,
    baseComposed,
    sessionFromContext === undefined,
  );
  const contextResult = useMemo(
    () => (ctxSession && composed ? contextSuccessQuery(composed) : undefined),
    [ctxSession, composed],
  );
  // The session waits on the PR's acting answer without asking; when purr
  // could not be reached for that answer, the session reads as that failure,
  // as its own request would have (the pane names it, the tab stays open).
  const waitingFailure = composed === undefined && account === undefined ? actingUnreachable : null;
  const queryResult = useMemo(
    () =>
      (waitingFailure !== null
        ? {
            ...sessionQueryResult,
            data: undefined,
            status: "error",
            isError: true,
            isLoading: false,
            isPending: false,
            isSuccess: false,
            error: waitingFailure,
          }
        : {
            ...sessionQueryResult,
            data: composed,
            isError: sessionQueryResult.isError,
            isLoading: sessionQueryResult.isLoading,
            isPending: sessionQueryResult.isPending,
            isSuccess: sessionQueryResult.isSuccess,
            error: sessionQueryResult.error,
          }) as UseQueryResult<SessionWithRanges>,
    [
      waitingFailure,
      sessionQueryResult.status,
      sessionQueryResult.fetchStatus,
      sessionQueryResult.dataUpdatedAt,
      sessionQueryResult.isError,
      sessionQueryResult.isLoading,
      sessionQueryResult.isPending,
      sessionQueryResult.isSuccess,
      sessionQueryResult.error,
      composed,
    ],
  );
  return isMatch && contextResult ? contextResult : queryResult;
};
