import { prApiPath } from "@purr/api-types";
import { previousGithubData } from "./account.ts";
import { useActivePrRevision } from "./acting.ts";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
} from "@tanstack/react-query";
import type {
  PrRefPayload,
  RangeViewPayload,
  SessionPayload,
  WhitespaceMode,
} from "@purr/api-types";
import { DiscardedResponseError, isOwnerChanged } from "../api.ts";
import { fetchedScopeQuery } from "../lib/scope.ts";
import { SupersededAnswer, adopts } from "../lib/adoption.ts";
import { adoptMode, modeGen } from "../lib/whitespaceMode.ts";
import { queryClient } from "../queryClient.ts";
import { pinned as getPinned, snapshotApi } from "./snapshot.ts";
import { useUi } from "../store.ts";
import {
  reviewGeneration,
  reviewReadInterval,
  tagReviewAnswer,
  shareReviewAnswer,
} from "../lib/reviewDemand.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import { rangeDisabledKey, rangeViewKey, prKey } from "./keys.ts";
import { sessionQuery } from "./session.ts";

// oxlint-disable-next-line purr/no-adhoc-state -- controller: tracking requested scopes per PR
const requestedScopes = new Map<string, Set<string>>();

export const getRequestedRangeScopes = (ref: PrRefPayload | null): readonly string[] => {
  if (!ref) return [];
  const set = requestedScopes.get(prKey(ref));
  return set ? Array.from(set) : [];
};

export const registerRequestedRangeScope = (ref: PrRefPayload, scope: string): void => {
  const pKey = prKey(ref);
  let set = requestedScopes.get(pKey);
  if (!set) {
    set = new Set();
    requestedScopes.set(pKey, set);
  }
  set.add(scope);
};

export const closeTabRequestedRangeScopes = (pr: string): void => {
  requestedScopes.delete(pr);
};

export const resetRequestedRangeScopesForTests = (): void => {
  requestedScopes.clear();
};

export const fetchRangeView = async (
  ref: PrRefPayload,
  scope: string,
  snapshotId?: string,
  _ws?: WhitespaceMode,
): Promise<RangeViewPayload | null> => {
  const query = fetchedScopeQuery(scope);
  if (query === null) return null;
  const gen = modeGen();
  const sid = snapshotId ?? getPinned(ref) ?? "unbound";
  const view = await snapshotApi<RangeViewPayload>(ref, `${prApiPath(ref)}/range?${query}`, sid);
  adoptMode(view.mode, gen);
  return view;
};

export const rangeViewQuery = (
  ref: PrRefPayload,
  snapshotId: string,
  scope: string,
  ws: WhitespaceMode = "shown",
  revision?: string | null,
): QueryDef<RangeViewPayload, DefaultError, ReturnType<typeof rangeViewKey>> => {
  registerRequestedRangeScope(ref, scope);
  return defineQuery({
    class: "resolution",
    account: "github",
    route: "GET range",
    snapshotId,
    queryKey: rangeViewKey(ref, snapshotId, scope, ws, revision),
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
    retryOnMount: false,
    queryFn: async (): Promise<RangeViewPayload> => {
      const generation = reviewGeneration(ref);
      const fresh = await fetchRangeView(ref, scope, snapshotId, ws);
      if (fresh === null) throw new Error(`not a fetched scope: ${scope}`);
      const cached = queryClient.getQueryData(rangeViewQuery(ref, snapshotId, scope, ws).queryKey);
      if (adopts(ref, cached, fresh)) return tagReviewAnswer(fresh, generation);
      if (cached !== undefined) return cached;
      throw new SupersededAnswer();
    },
  });
};

export const rangeViewFailed = (ref: PrRefPayload, scope: string): boolean => {
  const sessionKeyForRef = sessionQuery(ref).queryKey;
  const session =
    queryClient.getQueryData<SessionPayload>(sessionKeyForRef) ??
    previousGithubData<SessionPayload>(queryClient, sessionKeyForRef);
  const snapshotId = session?.snapshotId ?? "unbound";
  const ws = session?.mode ?? (useUi.getState().hideWhitespace ? "hidden" : "shown");
  const def = rangeViewQuery(ref, snapshotId, scope, ws);
  const state = queryClient.getQueryState(def.queryKey);
  return state?.status === "error" && queryClient.getQueryData(def.queryKey) === undefined;
};

export const useRangeViewFailed = (ref: PrRefPayload | null, scope: string | null): boolean => {
  const client = useQueryClient();
  const account = useActivePrRevision(ref);
  const session = useQuery(
    {
      ...sessionQuery(ref ?? { owner: "", repo: "", number: 0 }),
      enabled: false,
      placeholderData: () =>
        ref ? previousGithubData<SessionPayload>(client, sessionQuery(ref).queryKey) : undefined,
    },
    client,
  ).data;
  const snapshotId = session ? (session.snapshotId ?? "unbound") : undefined;
  const hideWhitespace = useUi((s) => s.hideWhitespace);
  const mode: WhitespaceMode = session?.mode ?? (hideWhitespace ? "hidden" : "shown");
  const query = useMemo(
    () =>
      ref !== null && scope !== null && snapshotId !== undefined
        ? rangeViewQuery(ref, snapshotId, scope, mode)
        : {
            queryKey: rangeDisabledKey(),
            queryFn: (): Promise<RangeViewPayload> => Promise.reject(new Error("disabled")),
          },
    [ref?.owner, ref?.repo, ref?.number, snapshotId, scope, mode, account],
  );
  const { isError, data } = useQuery(
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    { ...query, enabled: false } as UseQueryOptions<RangeViewPayload>,
    client,
  );
  return isError && data === undefined;
};
