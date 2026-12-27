// The packages a change adds and changes, read from its clone, and what is known of each.

import type {
  DependencyChangeItem,
  DependencyChangesPayload,
  DependencyInsightPayload,
  DependencyScreen,
  DependencyScreenPayload,
  DependencyScreenRequestItem,
} from "@purr/api-types";
import { createPartitionedCache, type DisposerScope, type PartitionedCache } from "./cache.ts";
import type { NeutralHandlers } from "./changeRoutes.ts";
import { dependencyChanges } from "./dependencies/changes.ts";
import {
  validateInsightQuery,
  type InsightQuery,
  type InsightService,
} from "./dependencies/insight.ts";
import type { ChangeRef } from "./providers/dispatch.ts";
import * as review from "./review.ts";
import type { Session } from "./review.ts";
import { isRecord, scopeFor, splitOwnerRepo } from "./routeReads.ts";
import { BadRequest } from "./scope.ts";
import { resolutionOf } from "./scopeResolver.ts";

type DependenciesResult = {
  items: DependencyChangeItem[];
  notes: { path: string | null; message: string }[];
};

// oxlint-disable-next-line purr/no-adhoc-state -- index: dependencies caches by scope
const dependenciesCachesByScope = new WeakMap<
  DisposerScope,
  PartitionedCache<Session, string, DependenciesResult>
>();

const dependenciesCacheOf = (
  scope: DisposerScope,
): PartitionedCache<Session, string, DependenciesResult> => {
  let cache = dependenciesCachesByScope.get(scope);
  if (!cache) {
    cache = createPartitionedCache<Session, string, DependenciesResult>(
      {
        name: "dependencies-changes",
        invalidation: {
          on: "never",
          why: "manifest diff between immutable git revisions in session",
        },
        okTtlMs: Infinity,
        failureTtlMs: 0,
        maxEntries: 32,
      },
      { scope },
      (k) => k,
    );
    dependenciesCachesByScope.set(scope, cache);
  }
  return cache;
};

/** The dependency routes; `insightFor` answers where a change's package facts come from. */
export const createDependencyHandlers = (insightFor: (change: ChangeRef) => InsightService) =>
  ({
    /**
     * Package manifest and lockfile changes for a scope.
     */
    "GET dependencies": async (
      { session },
      _url,
      _body,
      scopes,
    ): Promise<DependencyChangesPayload> => {
      const scope = scopes.raw["query.scope"] ?? "head";
      const r = scopeFor(session, scopes, "query.scope");
      const pairKey = `${r.left}..${r.right}`;

      const ownerScope = review.sessionScopeOf(session);
      const cache = dependenciesCacheOf(ownerScope);
      const answer = await cache.get(session, pairKey, async () => {
        const payload = await dependencyChanges({
          dir: session.dir,
          left: r.left,
          right: r.right,
          conflicted: r.conflicted,
          scope,
          view: resolutionOf(r),
          owner: splitOwnerRepo(session.repo).owner,
          ownerScope,
        });
        return { kind: "ok", value: { items: payload.items, notes: payload.notes } };
      });
      const { items, notes } = answer.value;
      return {
        scope,
        view: resolutionOf(r),
        items,
        notes,
      };
    },

    /**
     * Package insight data for an added or changed dependency.
     */
    "GET dependency-insight": async (change, url): Promise<DependencyInsightPayload> => {
      const params = url.searchParams;
      const ecosystem = params.get("ecosystem") ?? "";
      const name = params.get("name") ?? "";
      const versionParam = params.get("version");
      const version = versionParam === "" || versionParam === null ? null : versionParam;
      const range = params.get("range") ?? "";
      const freshParam = params.get("fresh");
      const prevVersionParam = params.get("previousVersion");
      const previousVersion =
        prevVersionParam === "" || prevVersionParam === null ? undefined : prevVersionParam;
      const prevRangeParam = params.get("previousRange");
      const previousRange =
        prevRangeParam === "" || prevRangeParam === null ? undefined : prevRangeParam;
      const pinParam = params.get("pin");
      const pin = pinParam === "" || pinParam === null ? undefined : pinParam;

      const query: InsightQuery = {
        ecosystem,
        name,
        version,
        range,
        ...(freshParam === "1" ? { fresh: true } : {}),
        ...(previousVersion !== undefined ? { previousVersion } : {}),
        ...(previousRange !== undefined ? { previousRange } : {}),
        ...(pin !== undefined ? { pin } : {}),
      };

      validateInsightQuery(query);
      return await insightFor(change.id).insight(query);
    },

    /**
     * Batch screen lockfile findings.
     */
    "POST dependency-screen": async (change, _url, body): Promise<DependencyScreenPayload> => {
      if (!isRecord(body)) {
        throw new BadRequest("expected JSON body");
      }
      const rawList = Array.isArray(body.items)
        ? body.items
        : Array.isArray(body.lookups)
          ? body.lookups
          : null;
      if (!rawList) {
        throw new BadRequest("expected { items: [{ lookup, previousLookup }] }");
      }
      if (rawList.length > 100) {
        throw new BadRequest("at most 100 items per request");
      }

      const screens: DependencyScreen[] = Array.from({ length: rawList.length });
      const validItems: DependencyScreenRequestItem[] = [];
      const validIndices: number[] = [];

      for (let i = 0; i < rawList.length; i++) {
        const rawItem = rawList[i];
        if (!isRecord(rawItem)) {
          screens[i] = { signals: [], unavailable: ["invalid lookup"] };
          continue;
        }
        let lookupObj: unknown;
        let prevLookupObj: unknown;

        if (isRecord(rawItem.lookup)) {
          lookupObj = rawItem.lookup;
          prevLookupObj = rawItem.previousLookup;
        } else if (typeof rawItem.name === "string" && typeof rawItem.ecosystem === "string") {
          lookupObj = rawItem;
          prevLookupObj = undefined;
        } else {
          screens[i] = { signals: [], unavailable: ["invalid lookup"] };
          continue;
        }

        if (!isRecord(lookupObj)) {
          screens[i] = { signals: [], unavailable: ["invalid lookup"] };
          continue;
        }

        const query: InsightQuery = {
          ecosystem: typeof lookupObj.ecosystem === "string" ? lookupObj.ecosystem : "",
          name: typeof lookupObj.name === "string" ? lookupObj.name : "",
          version: typeof lookupObj.version === "string" ? lookupObj.version : null,
          range: typeof lookupObj.range === "string" ? lookupObj.range : "",
          ...(typeof lookupObj.pin === "string" ? { pin: lookupObj.pin } : {}),
        };

        let isValid = true;
        try {
          validateInsightQuery(query);
        } catch {
          isValid = false;
        }

        let previousLookup: DependencyChangeItem["previousLookup"] = null;
        if (isValid && prevLookupObj !== undefined && prevLookupObj !== null) {
          if (!isRecord(prevLookupObj)) {
            isValid = false;
          } else {
            const prevQuery: InsightQuery = {
              ecosystem: typeof prevLookupObj.ecosystem === "string" ? prevLookupObj.ecosystem : "",
              name: typeof prevLookupObj.name === "string" ? prevLookupObj.name : "",
              version: typeof prevLookupObj.version === "string" ? prevLookupObj.version : null,
              range: typeof prevLookupObj.range === "string" ? prevLookupObj.range : "",
              ...(typeof prevLookupObj.pin === "string" ? { pin: prevLookupObj.pin } : {}),
            };
            try {
              validateInsightQuery(prevQuery);
              // oxlint-disable-next-line no-unsafe-type-assertion
              previousLookup = prevLookupObj as DependencyChangeItem["previousLookup"];
            } catch {
              isValid = false;
            }
          }
        }

        if (!isValid) {
          screens[i] = { signals: [], unavailable: ["invalid lookup"] };
          continue;
        }

        validItems.push({
          // oxlint-disable-next-line no-unsafe-type-assertion
          lookup: lookupObj as NonNullable<DependencyChangeItem["lookup"]>,
          previousLookup,
        });
        validIndices.push(i);
      }

      if (validItems.length > 0) {
        const validScreens = await insightFor(change.id).screen(validItems);
        for (let j = 0; j < validIndices.length; j++) {
          screens[validIndices[j]!] = validScreens[j] ?? { signals: [], unavailable: [] };
        }
      }

      return { screens };
    },
  }) satisfies NeutralHandlers;
