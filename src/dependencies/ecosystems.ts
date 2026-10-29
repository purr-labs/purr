import type {
  DependencyChangeItem,
  DependencyInsightPayload,
  DependencyScreen,
  DependencyScreenRequestItem,
  DependencySignal,
} from "@purr/api-types";
import type { Outbound } from "./fetch.ts";
import type { TtlCache } from "./cache.ts";
import type { DisposerScope } from "../cache.ts";
import type { DeclaredDependency, EcosystemId, LockEntry, ManifestReader } from "./types.ts";
import type { InsightQuery } from "./insight.ts";
import type { ChangeCaps } from "./changes.ts";
import { npmEcosystem } from "./npm/index.ts";
import { dockerEcosystem } from "./docker/index.ts";

export interface LockfileSource {
  names: readonly string[];
  entries(text: string): LockEntry[] | null;
}

export interface InsightDeps {
  outbound: Outbound;
  cache: TtlCache;
  now: () => number;
}

export interface EcosystemInsight {
  id: EcosystemId;
  /** Throws BadRequest unless the query is one this ecosystem may look up. */
  validateQuery(query: InsightQuery): void;
  insight(query: InsightQuery, deps: InsightDeps): Promise<DependencyInsightPayload>;
  screen?(
    lookups: readonly DependencyScreenRequestItem[],
    deps: InsightDeps,
  ): Promise<DependencyScreen[]>;
}

export interface ManifestContext {
  dir: string;
  side: "left" | "right";
  rev: string;
  path: string;
  owner: string;
  caps: ChangeCaps;
  ownerScope?: DisposerScope;
}

/** Whatever one ecosystem prepared for one manifest at one side (opaque to changes.ts), plus notes to surface. */
export interface ManifestScope {
  notes: { path: string | null; message: string }[];
}

export interface PreviousSide {
  dep: DeclaredDependency;
  scope: ManifestScope;
}

export interface Resolution {
  displayName: string;
  lookup: DependencyChangeItem["lookup"];
  previousLookup: DependencyChangeItem["previousLookup"];
  version: string | null;
  previousVersion: string | null;
  versionSource: DependencyChangeItem["versionSource"];
  lockfile: string | null;
  signals: DependencySignal[];
}

export interface Ecosystem extends EcosystemInsight {
  manifestReaders: readonly ManifestReader[];
  lockfileReaders?: readonly LockfileSource[];
  prepare(ctx: ManifestContext): Promise<ManifestScope>;
  /** null drops the dependency (local, private, own namespace). */
  resolve(
    scope: ManifestScope,
    dep: DeclaredDependency,
    previous: PreviousSide | null,
  ): Resolution | null;
  resolveLockEntry?(
    scope: ManifestScope,
    entry: LockEntry,
    previous: LockEntry | null,
  ): Resolution | null;
}

export const ECOSYSTEMS: readonly Ecosystem[] = Object.freeze([npmEcosystem, dockerEcosystem]);
