import { prApiPath } from "@purr/api-types";
import { describeRef, describedRefOf, useActivePrRevision } from "./acting.ts";
import { useEffect, useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { MergeOperationsPayload, MergeReadPayload, PrLocated } from "@purr/api-types";
import { api, isPrScoped } from "../api.ts";
import { settleMergeOperation } from "../lib/mergeOperations.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  mergeBoxDisabledKey,
  mergeBoxKey,
  mergeOperationsDisabledKey,
  mergeOperationsKey,
} from "./keys.ts";
import { useRefCapability, useRoutedPr } from "./session.ts";

export const mergeBoxQuery = (
  ref: PrLocated,
): QueryDef<MergeReadPayload, DefaultError, ReturnType<typeof mergeBoxKey>> =>
  defineQuery({
    class: "on-demand",
    account: "viewer",
    queryKey: mergeBoxKey(ref),
    staleTime: 0,
    retry: false,
    queryFn: () => api<MergeReadPayload>(`${prApiPath(ref)}/merge`),
  });

const mergeBoxDisabledQueryOptions = {
  queryKey: mergeBoxDisabledKey(),
  enabled: false,
  staleTime: 0,
  queryFn: (): Promise<MergeReadPayload> => Promise.reject(new Error("no PR open")),
};

export const useMergeBox = ({ open }: { open: boolean }): UseQueryResult<MergeReadPayload> => {
  const pr = useRoutedPr();
  const account = useActivePrRevision(pr);
  const options = useMemo(() => {
    if (!pr) return mergeBoxDisabledQueryOptions;
    const def = mergeBoxQuery(pr);
    return {
      ...def,
      enabled: open && account !== undefined,
    };
  }, [pr, open, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<MergeReadPayload>);

  useEffect(() => {
    for (const operation of query.data?.operations ?? []) {
      settleMergeOperation(operation);
    }
  }, [query.data]);

  return query;
};

export const mergeOperationsQuery = (
  ref: PrLocated,
): QueryDef<MergeOperationsPayload, DefaultError, ReturnType<typeof mergeOperationsKey>> =>
  defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: mergeOperationsKey(ref),
    staleTime: 0,
    retry: false,
    queryFn: async () => {
      // A ref that does not say what its provider offers (a link opened by its locator alone, a
      // tab saved before refs said it) is described first: the server's description says it.
      const described = isPrScoped()
        ? await describeRef(ref).catch(() => undefined)
        : describedRefOf(ref);
      // A change whose provider does not merge keeps no merge operations: nothing is asked.
      if (described?.capabilities?.merge === false) return { operations: [] };
      return api<MergeOperationsPayload>(`${prApiPath(ref)}/merge/operations`);
    },
  });

const mergeOperationsDisabledQueryOptions = {
  queryKey: mergeOperationsDisabledKey(),
  enabled: false,
  staleTime: 0,
  queryFn: (): Promise<MergeOperationsPayload> => Promise.reject(new Error("no PR open")),
};

export const useMergeOperations = ({
  open = true,
}: { open?: boolean } = {}): UseQueryResult<MergeOperationsPayload> => {
  const pr = useRoutedPr();
  // A ref saying its provider does not merge asks nothing; one that says nothing of it (a list
  // row's, or one not described yet) is asked, and the query reads its description first.
  const merges = useRefCapability("merge") !== false;
  const options = useMemo(() => {
    if (!pr) return mergeOperationsDisabledQueryOptions;
    const def = mergeOperationsQuery(pr);
    return {
      ...def,
      enabled: pr !== null && open && merges,
    };
  }, [pr, open, merges]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<MergeOperationsPayload>);

  useEffect(() => {
    for (const operation of query.data?.operations ?? []) {
      settleMergeOperation(operation);
    }
  }, [query.data]);

  return query;
};
