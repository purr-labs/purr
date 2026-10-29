import type { QueryClient } from "@tanstack/react-query";
import { keyArea, keyPr } from "./queries/keys.ts";
import { getRenders, getRequests, type PerfRequest } from "./perfInstrumentation.ts";

export type { PerfRequest };

export interface PerfEntry {
  hash: string;
  queryKey: readonly unknown[];
  area: string | null;
  pr: string | null;
  observers: number;
  ownershipObservers: number;
  isActive: boolean;
  dataArrived: boolean;
}

export interface PurrPerfProbe {
  entries(): PerfEntry[];
  fetching(): number;
  gcTimes(): number[];
  renders(id?: string): number | Record<string, number>;
  requests(sinceSeq?: number): PerfRequest[];
}

declare global {
  interface Window {
    __purrPerf?: PurrPerfProbe;
  }
}

export const createPerfProbe = (client: QueryClient): PurrPerfProbe => {
  return {
    entries(): PerfEntry[] {
      return client
        .getQueryCache()
        .getAll()
        .map((query) => ({
          hash: query.queryHash,
          queryKey: structuredClone(query.queryKey),
          area: keyArea(query.queryKey),
          pr: keyPr(query.queryKey),
          observers: query.getObserversCount(),
          ownershipObservers: 0,
          isActive: query.isActive(),
          dataArrived: query.state.data !== undefined,
        }));
    },

    fetching(): number {
      return client.isFetching();
    },

    gcTimes(): number[] {
      return client
        .getQueryCache()
        .getAll()
        .map((query) => query.gcTime);
    },

    renders(id?: string): number | Record<string, number> {
      return getRenders(id);
    },

    requests(sinceSeq?: number): PerfRequest[] {
      return getRequests(sinceSeq);
    },
  };
};

export const installPerfProbe = (client: QueryClient): void => {
  if (typeof __PURR_PERF__ !== "undefined" && __PURR_PERF__) {
    if (typeof window !== "undefined") {
      window.__purrPerf = createPerfProbe(client);
    }
  }
};
