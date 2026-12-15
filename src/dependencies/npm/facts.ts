import type { Fetched } from "../fetch.ts";
import type { OsvRecord } from "../advisories.ts";
import type { InsightDeps } from "../ecosystems.ts";
import {
  depsDevVersionBatchUrl,
  npmRegistryVersionUrl,
  osvQueryBatchUrl,
  osvVulnUrl,
  parseInstallScripts,
} from "./registry.ts";

const DAY = 24 * 60 * 60 * 1000;
const SIX_HOURS = 6 * 60 * 60 * 1000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `fresh` skips the outbound negative cache: an explicit retry reaches a recovered source. */
export interface FactOptions {
  fresh?: boolean;
}

export interface AdvisoriesFact {
  records: OsvRecord[];
  complete: boolean;
}

export type VersionFact =
  | { deprecated: string | null; publishedAt: string | null }
  | "missing"
  | "unavailable";

interface OsvBatchResult {
  vulns?: { id: string }[];
  next_page_token?: string;
}

interface OsvBatchResponse {
  results?: OsvBatchResult[];
}

interface DepsDevBatchResponse {
  responses?: {
    version?: {
      isDeprecated?: boolean;
      deprecatedReason?: string;
      publishedAt?: string;
    };
  }[];
  nextPageToken?: string;
}

interface VersionFactPayload {
  deprecated: string | null;
  publishedAt: string | null;
}

/**
 * Fetches OSV advisories for npm package versions.
 * Batch queries up to 1,000 versions per querybatch, following next_page_token up to 5 pages.
 * Version advisory IDs are cached ("osv:ids:npm:<name>@<v>", 6h).
 * Vuln details are cached by id ("osv:vuln:<id>", 6h).
 * complete is false if the batch or any detail failed, or more pages remained at the cap.
 */
export const advisoriesFor = async (
  lookups: readonly { name: string; version: string }[],
  deps: InsightDeps,
  options: FactOptions = {},
): Promise<Map<string, AdvisoriesFact>> => {
  const result = new Map<string, AdvisoriesFact>();
  if (lookups.length === 0) return result;

  const { outbound, cache } = deps;
  const { fresh } = options;

  interface State {
    name: string;
    version: string;
    vulnIds: Set<string>;
    nextPageToken: string | undefined;
    pages: number;
    failed: boolean;
  }

  const distinct = new Map<string, { name: string; version: string }>();
  for (const l of lookups) {
    if (!l.name || !l.version) continue;
    distinct.set(`${l.name}@${l.version}`, l);
  }

  const states = new Map<string, State>();
  const uncachedStates: State[] = [];

  await Promise.all(
    Array.from(distinct.values()).map(async ({ name, version }) => {
      const key = `${name}@${version}`;
      const idsKey = `osv:ids:npm:${name}@${version}`;
      const state: State = {
        name,
        version,
        vulnIds: new Set(),
        nextPageToken: undefined,
        pages: 0,
        failed: false,
      };
      states.set(key, state);

      const cached = await cache.get<string[]>(idsKey, SIX_HOURS, async () => {
        // Will be loaded via batch below if not in cache
        return { kind: "unavailable" };
      });

      if (cached.kind === "ok") {
        for (const id of cached.value) {
          state.vulnIds.add(id);
        }
      } else {
        uncachedStates.push(state);
      }
    }),
  );

  // OSV querybatch pagination loop (up to 5 pages per lookup) for uncached states
  while (uncachedStates.length > 0) {
    const pending = uncachedStates.filter(
      (s) => !s.failed && (s.pages === 0 || (s.nextPageToken !== undefined && s.pages < 5)),
    );
    if (pending.length === 0) break;

    // Process in chunks of <= 1000
    for (let i = 0; i < pending.length; i += 1000) {
      const chunk = pending.slice(i, i + 1000);
      const queries = chunk.map((s) => {
        const q: Record<string, unknown> = {
          package: { name: s.name, ecosystem: "npm" },
          version: s.version,
        };
        if (s.nextPageToken) {
          q.page_token = s.nextPageToken;
        }
        return q;
      });

      const res = await outbound.json<OsvBatchResponse>(osvQueryBatchUrl(), {
        body: { queries },
        fresh,
      });

      if (res.kind !== "ok" || !isRecord(res.value)) {
        for (const s of chunk) {
          s.failed = true;
          s.nextPageToken = undefined;
        }
        continue;
      }

      const results = Array.isArray(res.value.results) ? res.value.results : [];
      for (let j = 0; j < chunk.length; j++) {
        const s = chunk[j]!;
        const r = results[j];
        s.pages++;
        if (r && Array.isArray(r.vulns)) {
          for (const v of r.vulns) {
            if (v && typeof v.id === "string") {
              s.vulnIds.add(v.id);
            }
          }
        }
        if (r && typeof r.next_page_token === "string" && r.next_page_token) {
          if (s.pages < 5) {
            s.nextPageToken = r.next_page_token;
          } else {
            // Advisories past the cap are unknown, not absent.
            s.failed = true;
            s.nextPageToken = undefined;
          }
        } else {
          s.nextPageToken = undefined;
        }
      }
    }
  }

  // Cache IDs for lookups that succeeded
  for (const s of uncachedStates) {
    if (!s.failed) {
      const idsKey = `osv:ids:npm:${s.name}@${s.version}`;
      const idsArray = Array.from(s.vulnIds);
      void cache.get<string[]>(idsKey, SIX_HOURS, async () => ({
        kind: "ok",
        value: idsArray,
      }));
    }
  }

  // Fetch details by ID
  const distinctIds = new Set<string>();
  for (const s of states.values()) {
    for (const id of s.vulnIds) {
      distinctIds.add(id);
    }
  }

  const vulnRecordsById = new Map<string, OsvRecord>();
  const failedVulnIds = new Set<string>();

  await Promise.all(
    Array.from(distinctIds).map(async (id) => {
      const res = await cache.get<OsvRecord>(`osv:vuln:${id}`, SIX_HOURS, async () => {
        const url = osvVulnUrl(id);
        const r = await outbound.json<unknown>(url, { fresh });
        if (r.kind !== "ok" || !isRecord(r.value)) return { kind: "unavailable" };
        // oxlint-disable-next-line no-unsafe-type-assertion -- OSV vuln record
        return { kind: "ok", value: r.value as unknown as OsvRecord };
      });
      if (res.kind === "ok") {
        vulnRecordsById.set(id, res.value);
      } else {
        failedVulnIds.add(id);
      }
    }),
  );

  for (const [key, s] of states.entries()) {
    let complete = !s.failed;
    const records: OsvRecord[] = [];
    for (const id of s.vulnIds) {
      if (failedVulnIds.has(id)) {
        complete = false;
      }
      const rec = vulnRecordsById.get(id);
      if (rec) {
        records.push(rec);
      } else if (id.startsWith("MAL-")) {
        // A MAL- id alone still counts malicious even if its details failed to load
        records.push({
          id,
          summary: "Malicious package",
          database_specific: { severity: "CRITICAL" },
        });
      }
    }
    result.set(key, { records, complete });
  }

  return result;
};

interface PendingVersionBatch {
  lookups: {
    name: string;
    version: string;
    resolve: (res: Fetched<VersionFactPayload>) => void;
  }[];
  fresh: boolean;
  scheduled: boolean;
}

/**
 * The batch each outbound is filling this tick: lookups share a request only through the outbound
 * they were asked through, so one service's lookups never ride another's (the demo's recorded
 * sample never reaches deps.dev, and a live lookup is never answered from it).
 */
// oxlint-disable-next-line purr/no-adhoc-state -- index: one tick's pending batch per outbound
const pendingVersionBatches = new WeakMap<InsightDeps["outbound"], PendingVersionBatch>();

const scheduleVersionBatch = (
  name: string,
  version: string,
  deps: InsightDeps,
  fresh: boolean,
): Promise<Fetched<VersionFactPayload>> => {
  const batch = pendingVersionBatches.get(deps.outbound) ?? {
    lookups: [],
    fresh: false,
    scheduled: false,
  };
  pendingVersionBatches.set(deps.outbound, batch);
  batch.fresh ||= fresh;
  const promise = new Promise<Fetched<VersionFactPayload>>((resolve) => {
    batch.lookups.push({ name, version, resolve });
  });

  if (!batch.scheduled) {
    batch.scheduled = true;
    queueMicrotask(() => {
      void (async () => {
        pendingVersionBatches.delete(deps.outbound);
        const items = batch.lookups;

        for (let i = 0; i < items.length; i += 5000) {
          const chunk = items.slice(i, i + 5000);
          const requests = chunk.map((item) => ({
            versionKey: { system: "NPM" as const, name: item.name, version: item.version },
          }));

          const allResponses: NonNullable<DepsDevBatchResponse["responses"]> = [];
          let pageToken: string | undefined;
          let failed = false;

          while (allResponses.length < chunk.length) {
            const body: Record<string, unknown> = { requests };
            if (pageToken) body.pageToken = pageToken;
            const res = await deps.outbound.json<DepsDevBatchResponse>(depsDevVersionBatchUrl(), {
              body,
              fresh: batch.fresh,
            });

            if (res.kind !== "ok" || !isRecord(res.value)) {
              failed = true;
              break;
            }

            const pageResponses = Array.isArray(res.value.responses) ? res.value.responses : [];
            allResponses.push(...pageResponses);
            if (
              typeof res.value.nextPageToken === "string" &&
              res.value.nextPageToken &&
              pageResponses.length > 0
            ) {
              pageToken = res.value.nextPageToken;
            } else {
              break;
            }
          }

          if (failed) {
            for (const item of chunk) {
              item.resolve({ kind: "unavailable" });
            }
            continue;
          }

          for (let j = 0; j < chunk.length; j++) {
            const item = chunk[j]!;
            const resp = allResponses[j]?.version;
            if (!resp) {
              item.resolve({ kind: "not-found" });
            } else {
              const deprecated = resp.isDeprecated ? resp.deprecatedReason || "" : null;
              const publishedAt = typeof resp.publishedAt === "string" ? resp.publishedAt : null;
              item.resolve({ kind: "ok", value: { deprecated, publishedAt } });
            }
          }
        }
      })();
    });
  }

  return promise;
};

/**
 * Fetches deprecation and publication facts for npm versions from deps.dev.
 * Batches up to 5,000 versions per versionbatch call.
 * Results cached per version ("dd:vf:<name>@<v>", 24h).
 */
export const versionFactsFor = async (
  lookups: readonly { name: string; version: string }[],
  deps: InsightDeps,
  options: FactOptions = {},
): Promise<Map<string, VersionFact>> => {
  const result = new Map<string, VersionFact>();
  if (lookups.length === 0) return result;

  const distinct = new Map<string, { name: string; version: string }>();
  for (const l of lookups) {
    if (!l.name || !l.version) continue;
    distinct.set(`${l.name}@${l.version}`, l);
  }

  await Promise.all(
    Array.from(distinct.values()).map(async ({ name, version }) => {
      const key = `${name}@${version}`;
      const cacheKey = `dd:vf:${name}@${version}`;
      const fetched = await deps.cache.get<VersionFactPayload>(cacheKey, DAY, () =>
        scheduleVersionBatch(name, version, deps, options.fresh ?? false),
      );
      if (fetched.kind === "ok") {
        result.set(key, fetched.value);
      } else if (fetched.kind === "not-found") {
        result.set(key, "missing");
      } else {
        result.set(key, "unavailable");
      }
    }),
  );

  return result;
};

/**
 * Fetches install scripts for a specific package version from npm registry.
 * Cached ("scripts:npm:<name>@<v>", 24h; 404 -> not-found).
 */
export const installScriptsFor = async (
  name: string,
  version: string,
  deps: InsightDeps,
  options: FactOptions = {},
): Promise<Fetched<string[]>> => {
  const { outbound, cache } = deps;
  const key = `scripts:npm:${name}@${version}`;
  return cache.get<string[]>(key, DAY, async () => {
    const url = npmRegistryVersionUrl(name, version);
    const res = await outbound.json<unknown>(url, { fresh: options.fresh });
    if (res.kind === "not-found") return { kind: "not-found" };
    if (res.kind !== "ok") return { kind: "unavailable" };
    return { kind: "ok", value: parseInstallScripts(res.value) };
  });
};
