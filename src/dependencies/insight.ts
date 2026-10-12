import type {
  DependencyInsightPayload,
  DependencyScreen,
  DependencyScreenRequestItem,
} from "@purr/api-types";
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
  screen(items: readonly DependencyScreenRequestItem[]): Promise<DependencyScreen[]>;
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
    async screen(items: readonly DependencyScreenRequestItem[]): Promise<DependencyScreen[]> {
      const results: DependencyScreen[] = Array.from({ length: items.length });
      const validIndicesByEco = new Map<string, number[]>();

      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        if (!item || !item.lookup) {
          results[i] = { signals: [], unavailable: ["invalid lookup"] };
          continue;
        }
        try {
          validateInsightQuery(item.lookup);
          if (item.previousLookup) {
            validateInsightQuery(item.previousLookup);
          }
          const ecoId = item.lookup.ecosystem;
          const list = validIndicesByEco.get(ecoId);
          if (list) list.push(i);
          else validIndicesByEco.set(ecoId, [i]);
        } catch {
          results[i] = { signals: [], unavailable: ["invalid lookup"] };
        }
      }

      await Promise.all(
        Array.from(validIndicesByEco.entries()).map(async ([ecoId, indices]) => {
          const eco = ECOSYSTEMS.find((e) => e.id === ecoId);
          if (!eco || !eco.screen) {
            for (const idx of indices) {
              results[idx] = { signals: [], unavailable: [] };
            }
            return;
          }
          const ecoItems = indices.map((idx) => items[idx]!);
          const screens = await eco.screen(ecoItems, deps);
          for (let j = 0; j < indices.length; j++) {
            results[indices[j]!] = screens[j] ?? { signals: [], unavailable: [] };
          }
        }),
      );

      return results;
    },
  };
};

export { mergeAdvisories, type OsvRecord, type OsvSeverity } from "./advisories.ts";
