import type { DependencyInsightPayload } from "@purr/api-types";
import { BadRequest } from "../scope.ts";
import type { Outbound } from "./fetch.ts";
import type { TtlCache } from "./cache.ts";
import { ECOSYSTEMS } from "./ecosystems.ts";

export interface InsightQuery {
  ecosystem: string;
  name: string;
  version: string | null;
  range: string;
  previousVersion?: string | null;
  previousRange?: string | null;
  pin?: string | null;
  fresh?: boolean;
}

export interface InsightService {
  insight(query: InsightQuery): Promise<DependencyInsightPayload>;
}

export const validateInsightQuery = (query: InsightQuery): void => {
  const eco = ECOSYSTEMS.find((e) => e.id === query.ecosystem);
  if (!eco) {
    throw new BadRequest("ecosystem must be npm or docker");
  }
  eco.validateQuery(query);
};

export const createInsightService = (deps: {
  outbound: Outbound;
  cache: TtlCache;
  now: () => number;
}): InsightService => {
  return {
    async insight(query: InsightQuery): Promise<DependencyInsightPayload> {
      validateInsightQuery(query);
      const eco = ECOSYSTEMS.find((e) => e.id === query.ecosystem);
      if (!eco) {
        throw new BadRequest("ecosystem must be npm or docker");
      }
      return eco.insight(query, deps);
    },
  };
};

export { mergeAdvisories, type OsvRecord, type OsvSeverity } from "./advisories.ts";
