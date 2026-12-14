import { prApiPath } from "@purr/api-types";
import { useMemo } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrChecksPayload, PrLocated } from "@purr/api-types";
import { apiContent, incarnationOf, type ContentIncarnation } from "../api.ts";
import { defineQuery, isTerminalError, type QueryDef } from "./define.ts";
import { checksDisabledKey, checksKey } from "./keys.ts";
import { useRoutedPr } from "./session.ts";
import { STATUS_POLL_INTERVAL_MS } from "./status.ts";
import { previousGithubData } from "./account.ts";
import { useActivePrRevision } from "./acting.ts";
import { useChecksProjection } from "./checksMutations.ts";

import type { PrTab } from "../lib/prRef.ts";
const emptyRef: PrTab = {
  locator: "none",
  repoPath: "",
  repoName: "",
  repoOwner: "",
  number: 0,
};

// This answer uses opaque process stamps for mutation retirement.
export const checksQuery = (
  ref: PrLocated,
): QueryDef<PrChecksPayload & ContentIncarnation, DefaultError, ReturnType<typeof checksKey>> =>
  defineQuery({
    class: "live",
    account: "github",
    recoverOnReconnect: true,
    queryKey: checksKey(ref),
    refetchInterval: (q) => {
      const meta = q.options?.meta;
      const terminalFn =
        typeof meta === "object" &&
        meta !== null &&
        "terminal" in meta &&
        typeof meta.terminal === "function"
          ? meta.terminal
          : isTerminalError;
      if (q.state.error !== null && terminalFn(q.state.error)) {
        return false;
      }
      return STATUS_POLL_INTERVAL_MS;
    },
    queryFn: ({ signal }) => apiContent<PrChecksPayload>(`${prApiPath(ref)}/checks`, { signal }),
  });

const selectIncarnation = (checks: PrChecksPayload): string | null | undefined =>
  incarnationOf(checks);

/** The binding incarnation the routed PR's checks were read under; undefined until known. */
export const useChecksIncarnation = (): string | null | undefined => {
  const pr = useRoutedPr();
  const account = useActivePrRevision(pr);
  const options = useMemo(
    () =>
      pr && account !== undefined
        ? { ...checksQuery(pr), enabled: false, select: selectIncarnation }
        : checksDisabledQueryOptions,
    [pr, account],
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return useQuery(options as UseQueryOptions<PrChecksPayload, Error, string | null | undefined>)
    .data;
};

const checksDisabledQueryOptions = {
  queryKey: checksDisabledKey(),
  enabled: false,
  staleTime: 0,
  queryFn: (): Promise<PrChecksPayload> => Promise.reject(new Error("no PR open")),
};

export const useChecks = (): UseQueryResult<PrChecksPayload> => {
  const pr = useRoutedPr();
  const client = useQueryClient();
  const account = useActivePrRevision(pr);
  const options = useMemo(() => {
    if (!pr) return checksDisabledQueryOptions;
    const query = checksQuery(pr);
    return {
      ...query,
      enabled: account !== undefined,
      placeholderData: () => previousGithubData<PrChecksPayload>(client, query.queryKey),
    };
  }, [pr, client, account]);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<PrChecksPayload>);
  const displayed = useChecksProjection(pr ?? emptyRef, query.data);
  if (query.data !== undefined && displayed !== undefined) return { ...query, data: displayed };
  if (displayed !== undefined)
    return {
      ...query,
      data: displayed,
      status: "success",
      error: null,
      isSuccess: true,
      isPending: false,
      isError: false,
      isLoading: false,
      isLoadingError: false,
      isRefetchError: false,
    };
  return query;
};
