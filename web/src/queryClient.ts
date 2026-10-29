import { QueryClient, type QueryClientConfig } from "@tanstack/react-query";
import { isTransientError } from "./api.ts";
import { QUICK_RETRY_COUNT } from "./queries/defineTypes.ts";

const getPerfGcMs = (): number | undefined => {
  if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
    if (typeof window !== "undefined" && window.location?.search) {
      const val = new URLSearchParams(window.location.search).get("perfGcMs");
      if (val !== null) {
        const ms = Number(val);
        if (!Number.isNaN(ms) && ms >= 0) return ms;
      }
    }
  }
  return undefined;
};

// Live QueryClient with production defaults (Task 5).
export const createProductionQueryClient = (config?: QueryClientConfig): QueryClient => {
  const defaultGcTime = getPerfGcMs() ?? 5 * 60_000;
  return new QueryClient({
    ...config,
    defaultOptions: {
      ...config?.defaultOptions,
      // oxlint-disable-next-line purr/query-definitions -- QueryClient default options factory
      queries: {
        staleTime: 0,
        gcTime: defaultGcTime,
        refetchOnMount: true,
        refetchOnWindowFocus: true,
        refetchOnReconnect: true,
        retry: (n, error) => isTransientError(error) && n < QUICK_RETRY_COUNT,
        ...config?.defaultOptions?.queries,
      },
    },
  });
};

export const queryClient = createProductionQueryClient();
