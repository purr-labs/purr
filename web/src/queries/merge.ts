import { prApiPath } from "@purr/api-types";
import { useActivePrRevision } from "./acting.ts";
import { useEffect, useMemo } from "react";
import {
  useQuery,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { MergeOperationsPayload, MergeReadPayload, PrRefPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { settleMergeOperation } from "../lib/mergeOperations.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import {
  mergeBoxDisabledKey,
  mergeBoxKey,
  mergeOperationsDisabledKey,
  mergeOperationsKey,
} from "./keys.ts";
import { useRoutedPr } from "./session.ts";

export const mergeBoxQuery = (
  ref: PrRefPayload,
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
  ref: PrRefPayload,
): QueryDef<MergeOperationsPayload, DefaultError, ReturnType<typeof mergeOperationsKey>> =>
  defineQuery({
    class: "on-demand",
    account: "local",
    queryKey: mergeOperationsKey(ref),
    staleTime: 0,
    retry: false,
    queryFn: () => api<MergeOperationsPayload>(`${prApiPath(ref)}/merge/operations`),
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
  const options = useMemo(() => {
    if (!pr) return mergeOperationsDisabledQueryOptions;
    const def = mergeOperationsQuery(pr);
    return {
      ...def,
      enabled: pr !== null && open,
    };
  }, [pr, open]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<MergeOperationsPayload>);

  useEffect(() => {
    for (const operation of query.data?.operations ?? []) {
      settleMergeOperation(operation);
    }
  }, [query.data]);

  return query;
};
