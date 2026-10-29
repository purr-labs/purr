import { previousGithubData, useAccountRevision } from "./account.ts";
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import {
  useQuery,
  useQueryClient,
  type DefaultError,
  type UseQueryOptions,
  type UseQueryResult,
} from "@tanstack/react-query";
import type { PrActivityPayload, PrRefPayload } from "@purr/api-types";
import { api } from "../api.ts";
import { useUi } from "../store.ts";
import { defineQuery, type QueryDef } from "./define.ts";
import { activityDisabledKey, activityKey, keyActivityPrs, prKey } from "./keys.ts";
import { STATUS_POLL_INTERVAL_MS } from "./status.ts";

export const activityQuery = (
  tabs: readonly (PrRefPayload | string)[],
): QueryDef<Record<string, PrActivityPayload>, DefaultError, ReturnType<typeof activityKey>> =>
  defineQuery({
    class: "live",
    account: "github",
    recoverOnReconnect: true,
    queryKey: activityKey(tabs),
    refetchInterval: STATUS_POLL_INTERVAL_MS,
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: ({ queryKey, signal }) => {
      const requestedPrs = keyActivityPrs(queryKey) ?? "";
      // A visible window always names its active PR (empty when none); a hidden
      // one omits the parameter, so the server can tell the two apart.
      const isVisible =
        typeof document !== "undefined" ? document.visibilityState === "visible" : true;
      const activeRef = useUi.getState().pr;
      const activeParam = isVisible
        ? `&active=${activeRef ? encodeURIComponent(prKey(activeRef)) : ""}`
        : "";
      return api<Record<string, PrActivityPayload>>(
        `/api/activity?prs=${encodeURIComponent(requestedPrs)}${activeParam}`,
        { signal },
      );
    },
  });

const activityDisabledQueryOptions = {
  queryKey: activityDisabledKey(),
  enabled: false,
  staleTime: 0,
  queryFn: (): Promise<Record<string, PrActivityPayload>> =>
    Promise.reject(new Error("no tabs open")),
};

const subscribeVisibility = (onStoreChange: () => void): (() => void) => {
  if (typeof document === "undefined") return () => {};
  document.addEventListener("visibilitychange", onStoreChange);
  return () => document.removeEventListener("visibilitychange", onStoreChange);
};

const getVisibility = (): boolean =>
  typeof document === "undefined" || document.visibilityState === "visible";

export const useActivity = (
  tabs: readonly PrRefPayload[],
): UseQueryResult<Record<string, PrActivityPayload>> => {
  const hasTabs = tabs.length > 0;
  const client = useQueryClient();
  const account = useAccountRevision();
  const options = useMemo(() => {
    if (!hasTabs) return activityDisabledQueryOptions;
    const query = activityQuery(tabs);
    return {
      ...query,
      enabled: hasTabs,
      placeholderData: () =>
        previousGithubData<Record<string, PrActivityPayload>>(client, query.queryKey),
    };
  }, [hasTabs, tabs, client, account]);

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const query = useQuery(options as UseQueryOptions<Record<string, PrActivityPayload>>);

  // The request names the active PR and whether the window is visible, which
  // the server uses to pick what to poll hot. A change to either asks again at
  // once rather than waiting for the next interval.
  const active = useUi((state) => state.pr);
  const activeKey = active ? prKey(active) : null;
  const visible = useSyncExternalStore(subscribeVisibility, getVisibility, () => true);
  const { refetch } = query;
  const asked = useRef({ activeKey, visible });
  useEffect(() => {
    const before = asked.current;
    if (before.activeKey === activeKey && before.visible === visible) return;
    asked.current = { activeKey, visible };
    if (!hasTabs) return;
    // A request already in flight carries the old parameters: drop it, then ask.
    void client
      .cancelQueries({ queryKey: activityQuery(tabs).queryKey, exact: true })
      .then(() => refetch());
  }, [activeKey, visible, hasTabs, refetch, client, tabs]);

  return query;
};
