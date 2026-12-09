import { getAccountRevision, revisionOfPr } from "../api.ts";
// Key accessors and matchers for TanStack Query keys.
// Hierarchical shapes: ["pr", prKey, area, ...], ["repo", owner, repo, area, ...], ["global", area, ...]

import type {
  DependencyChangeItem,
  LineHistoryStart,
  PrInvolvement,
  PrRefPayload,
  RabbitHoleDirection,
  RabbitHoleReturnContext,
  SearchMode,
  Side,
  WhitespaceMode,
} from "@purr/api-types";
import { parsePrRefKey, prRefKey } from "../lib/prRef.ts";
import { formatScope, HEAD_SCOPE, parseScope } from "../lib/scope.ts";
import type { BlobRef } from "../lib/threadPlacement.ts";

export interface LineBeforeAsk {
  owner: string;
  repo: string;
  rev: string;
  path: string;
  line: number;
  history: string;
}

export interface SearchParams {
  q: string;
  mode: SearchMode;
  ctx: number;
  scope: string;
  path: string | null;
  hideWhitespace: boolean;
}

export interface DefinitionParams {
  commit: string;
  scope: string;
  side?: Side;
  path: string;
  line: number;
  column: number;
  /** The repository the token was read in, when the surface names one (blob, commit). */
  owner?: string;
  repo?: string;
  /** The commit whose diff is shown (commit surface): candidates' `prStatus` answers for it. */
  diffOid?: string;
  /** That diff's parent when it is not the first parent. */
  parent?: string;
}

export interface RabbitHoleQueryParams {
  commit: string;
  scope: string;
  path: string;
  line: number;
  column: number;
  side?: Side;
  diffOid?: string;
  parent?: string;
  paramIndex?: number;
  memberName?: string;
  keywordName?: string;
  elementCarrier?: boolean;
  transferLabel?: string;
  returnTo?: RabbitHoleReturnContext;
  returnStack?: RabbitHoleReturnContext[];
  owner?: string;
  repo?: string;
  surface?: "diff" | "blob" | "commit";
  maxCallsiteFiles?: number;
  maxCandidates?: number;
  deepBelow?: boolean;
  direction?: RabbitHoleDirection;
  includeBelow?: boolean;
}

export interface BrowseParams {
  scope: string;
  filter: PrInvolvement;
  state: "open" | "closed";
  sort: "updated-desc" | "created-desc";
  /** Only meaningful with `state: "closed"`. */
  recentlyClosed: boolean;
  /** The opt-in unresolved-thread count — only meaningful for `filter: "author"`. */
  unresolvedThreads: boolean;
  /** Selected author logins (OR). */
  authors?: readonly string[];
  /** Selected identity ids (the multi-identity filter); absent means every identity. */
  identities?: readonly string[];
  /** Typed search text for `first: 25` remote search. */
  q?: string;
}

export type KeyArea =
  | "acting"
  | "session"
  | "review"
  | "notes"
  | "marks"
  | "status"
  | "checks"
  | "commit-checks"
  | "merge"
  | "merge-operations"
  | "annotations"
  | "dependency-changes"
  | "dependency-insight"
  | "dependency-screens"
  | "range"
  | "activity"
  | "identity"
  | "connectivity"
  | "diff"
  | "moves"
  | "move-compare"
  | "moves-since-review"
  | "moves-since-review-compare"
  | "shape"
  | "diff-bulk"
  | "excerpt"
  | "linemap"
  | "lines"
  | "clone"
  | "lineHistory"
  | "fileBlame"
  | "lineBefore"
  | "blob"
  | "nextCommit"
  | "commitDetail"
  | "commitDiff"
  | "history"
  | "search"
  | "definition"
  | "rabbit-hole"
  | "mentionable"
  | "user-profile"
  | "boot"
  | "auth"
  | "recent-prs"
  | "pr-search"
  | "browse"
  | "storage"
  | "usage"
  | "highlight"
  | "symbols"
  | "comment-anchor"
  | "ops"
  | "ops-comment-projection"
  | "raw"
  | "patch";

const TAG_TO_AREA: Record<string, KeyArea> = {
  acting: "acting",
  session: "session",
  review: "review",
  notes: "notes",
  marks: "marks",
  status: "status",
  "pr-status": "status",
  checks: "checks",
  "pr-checks": "checks",
  "commit-checks": "commit-checks",
  merge: "merge",
  "pr-merge": "merge",
  "merge-operations": "merge-operations",
  "pr-merge-operations": "merge-operations",
  annotations: "annotations",
  "check-annotations": "annotations",
  "dependency-changes": "dependency-changes",
  "dependency-insight": "dependency-insight",
  "dependency-screens": "dependency-screens",
  "dependency-screens-batch": "dependency-screens",
  range: "range",
  activity: "activity",
  identity: "identity",
  "pr-identity": "identity",
  connectivity: "connectivity",
  diff: "diff",
  moves: "moves",
  "move-compare": "move-compare",
  "moves-since-review": "moves-since-review",
  "move-since-review-compare": "moves-since-review-compare",
  "moves-since-review-compare": "moves-since-review-compare",
  shape: "shape",
  "diff-bulk": "diff-bulk",
  excerpt: "excerpt",
  linemap: "linemap",
  lines: "lines",
  clone: "clone",
  lineHistory: "lineHistory",
  blame: "fileBlame",
  fileBlame: "fileBlame",
  lineBefore: "lineBefore",
  blob: "blob",
  nextCommit: "nextCommit",
  commit: "commitDetail",
  commitDetail: "commitDetail",
  commitDiff: "commitDiff",
  history: "history",
  search: "search",
  definition: "definition",
  "rabbit-hole": "rabbit-hole",
  mentionable: "mentionable",
  "user-profile": "user-profile",
  boot: "boot",
  auth: "auth",
  "recent-prs": "recent-prs",
  "pr-search": "pr-search",
  browse: "browse",
  "pr-browse": "browse",
  storage: "storage",
  usage: "usage",
  highlight: "highlight",
  symbols: "symbols",
  "comment-anchor": "comment-anchor",
  ops: "ops",
  "ops-comment-projection": "ops-comment-projection",
  raw: "raw",
  patch: "patch",
};

/** Extracts the canonical KeyArea from a query key array. */
export const keyArea = (queryKey: readonly unknown[]): KeyArea | null => {
  if (!queryKey || queryKey.length === 0) return null;
  const first = queryKey[0];
  if (typeof first !== "string") return null;

  if (first === "pr") {
    if (queryKey.length < 3) return null;
    const tag = queryKey[2];
    if (typeof tag !== "string") return null;
    if (tag === "merge") {
      const sub = queryKey[3];
      if (sub === "operations") return "merge-operations";
      if (sub === "box") return "merge";
      return "merge";
    }
    if (tag === "dependencies") {
      const sub = queryKey[3];
      if (sub === "changes") return "dependency-changes";
      if (sub === "screens") return "dependency-screens";
      return null;
    }
    return TAG_TO_AREA[tag] ?? null;
  }

  if (first === "repo") {
    if (queryKey.length < 4) return null;
    const subArea = queryKey[3];
    if (typeof subArea === "string") return TAG_TO_AREA[subArea] ?? null;
    return null;
  }

  if (first === "global") {
    if (queryKey.length < 2) return null;
    const tag = queryKey[1];
    if (typeof tag !== "string") return null;
    if (tag === "dependencies") {
      const sub = queryKey[2];
      if (sub === "insight") return "dependency-insight";
      return null;
    }
    return TAG_TO_AREA[tag] ?? null;
  }

  return null;
};

/** Whether queryKey belongs to the specified KeyArea. */
export const isArea = (queryKey: readonly unknown[], area: KeyArea): boolean =>
  keyArea(queryKey) === area;

/** Extracts the PR key string (e.g. `owner/repo#number`) from a query key, or null. */
export const keyPr = (queryKey: readonly unknown[]): string | null => {
  if (!queryKey || queryKey.length < 2) return null;
  const first = queryKey[0];
  let candidate: unknown;
  if (first === "pr") {
    candidate = queryKey[1];
  } else if (first === "global") {
    if (keyArea(queryKey) === "highlight") {
      candidate = queryKey[2];
    } else {
      return null;
    }
  } else {
    return null;
  }

  if (typeof candidate === "string" && candidate !== "none") {
    if (parsePrRefKey(candidate) !== null) {
      return candidate;
    }
  }
  return null;
};

/** Extracts the review scope string from a query key, or null. */
export const keyScope = (queryKey: readonly unknown[]): string | null => {
  if (!queryKey || queryKey.length < 2) return null;
  if (queryKey[0] !== "pr") return null;
  const area = keyArea(queryKey);
  if (!area) return null;

  if (queryKey[1] === "none") {
    let disabledCandidate: unknown;
    switch (area) {
      case "marks":
      case "annotations":
        disabledCandidate = queryKey[3];
        break;
      case "dependency-changes":
        disabledCandidate = queryKey[4];
        break;
      case "diff":
      case "moves":
      case "symbols":
        disabledCandidate = queryKey.length > 4 ? queryKey[4] : null;
        break;
      default:
        return null;
    }
    return typeof disabledCandidate === "string" && disabledCandidate !== "none"
      ? disabledCandidate
      : null;
  }

  let candidate: unknown;
  switch (area) {
    case "diff":
      candidate = queryKey[4] === "bulk" ? queryKey[5] : queryKey[4];
      break;
    case "range":
    case "marks":
    case "shape":
    case "diff-bulk":
    case "moves":
    case "annotations":
    case "comment-anchor":
    case "ops":
    case "ops-comment-projection":
    case "symbols":
    case "definition":
    case "rabbit-hole":
      candidate = queryKey[4];
      break;
    case "move-compare":
    case "dependency-changes":
      candidate = queryKey[5];
      break;
    case "search":
      candidate = queryKey[7];
      break;
    default:
      return null;
  }
  return typeof candidate === "string" ? candidate : null;
};

/** Extracts the snapshotId from a query key, or null. */
export const keySnapshotId = (queryKey: readonly unknown[]): string | null => {
  if (!queryKey || queryKey.length < 3) return null;
  if (queryKey[0] !== "pr") return null;
  const area = keyArea(queryKey);
  if (!area) return null;

  if (queryKey[1] === "none") {
    if (
      (area === "diff" || area === "moves" || area === "excerpt" || area === "symbols") &&
      queryKey.length > 3
    ) {
      const candidate = queryKey[3];
      return typeof candidate === "string" && candidate !== "none" ? candidate : null;
    }
    return null;
  }

  let candidate: unknown;
  switch (area) {
    case "dependency-changes":
      candidate = queryKey[4];
      break;
    case "range":
    case "marks":
    case "diff":
    case "shape":
    case "diff-bulk":
    case "moves":
    case "move-compare":
    case "moves-since-review":
    case "moves-since-review-compare":
    case "excerpt":
    case "notes":
    case "linemap":
    case "lines":
    case "blob":
    case "lineHistory":
    case "fileBlame":
    case "history":
    case "nextCommit":
    case "commitDetail":
    case "commitDiff":
    case "comment-anchor":
    case "ops":
    case "ops-comment-projection":
    case "commit-checks":
    case "annotations":
    case "search":
    case "symbols":
    case "definition":
    case "rabbit-hole":
      candidate = queryKey[3];
      break;
    default:
      return null;
  }
  return typeof candidate === "string" && candidate !== "none" ? candidate : null;
};

/** Extracts whitespace mode ("shown" | "hidden") from a whitespace-scoped query key, or null. */
export const keyWhitespace = (queryKey: readonly unknown[]): "shown" | "hidden" | null => {
  if (!queryKey || queryKey.length < 5) return null;
  if (queryKey[0] !== "pr" || queryKey[1] === "none") return null;
  const area = keyArea(queryKey);
  if (area === "range" || area === "marks" || area === "moves" || area === "ops") {
    const candidate = queryKey[5];
    return candidate === "hidden" ? "hidden" : candidate === "shown" ? "shown" : null;
  }
  if (area === "symbols") {
    const candidate = queryKey[6];
    return candidate === "hidden" ? "hidden" : candidate === "shown" ? "shown" : null;
  }
  if (area === "move-compare") {
    const candidate = queryKey[8];
    return candidate === "hidden" ? "hidden" : candidate === "shown" ? "shown" : null;
  }
  return null;
};

export interface DecodedKeyIdentity {
  family: KeyArea | null;
  prKey: string | null;
  scope: string | null;
  snapshotId: string | null;
  path?: string;
  context?: number;
  hideWhitespace?: boolean;
  head?: string;
  base?: string;
  id?: string;
}

export const decodeKeyIdentity = (queryKey: readonly unknown[]): DecodedKeyIdentity => {
  const area = keyArea(queryKey);
  const pr = keyPr(queryKey);
  const scope = keyScope(queryKey);
  const snapshotId = keySnapshotId(queryKey);
  const result: DecodedKeyIdentity = {
    family: area,
    prKey: pr,
    scope,
    snapshotId,
  };
  if (queryKey[0] === "pr") {
    if (area === "diff") {
      if (queryKey[4] === "bulk") {
        const c = queryKey[6];
        const ws = queryKey[7];
        result.context = typeof c === "number" ? c : undefined;
        result.hideWhitespace = typeof ws === "boolean" ? ws : undefined;
      } else {
        const p = queryKey[5];
        const c = queryKey[6];
        const ws = queryKey[7];
        result.path = typeof p === "string" ? p : undefined;
        result.context = typeof c === "number" ? c : undefined;
        result.hideWhitespace = typeof ws === "boolean" ? ws : undefined;
      }
    } else if (queryKey[1] !== "none") {
      if (area === "shape") {
        const h = queryKey[5];
        const ws = queryKey[6];
        result.head = typeof h === "string" ? h : undefined;
        result.hideWhitespace = typeof ws === "boolean" ? ws : undefined;
      } else if (area === "diff-bulk") {
        const c = queryKey[5];
        const ws = queryKey[6];
        result.context = typeof c === "number" ? c : undefined;
        result.hideWhitespace = typeof ws === "boolean" ? ws : undefined;
      } else if (area === "moves") {
        const ws = queryKey[5];
        result.hideWhitespace = ws === "hidden" ? true : ws === "shown" ? false : undefined;
      } else if (area === "move-compare") {
        const id = queryKey[4];
        const b = queryKey[6];
        const h = queryKey[7];
        const ws = queryKey[8];
        result.id = typeof id === "string" ? id : undefined;
        result.base = typeof b === "string" ? b : undefined;
        result.head = typeof h === "string" ? h : undefined;
        result.hideWhitespace = ws === "hidden" ? true : ws === "shown" ? false : undefined;
      } else if (area === "comment-anchor") {
        const h = queryKey[5];
        const b = queryKey[6];
        result.head = typeof h === "string" ? h : undefined;
        result.base = typeof b === "string" ? b : undefined;
      }
    }
  }
  return result;
};

/** Canonical PR ref string formatting. */
export const prKey = (ref: PrRefPayload | string): string =>
  typeof ref === "string" ? ref : prRefKey(ref);

export const canonicalScope = (raw: string | null | undefined): string => {
  const parsed = parseScope(raw);
  return parsed ? formatScope(parsed) : raw || HEAD_SCOPE;
};

export type AccountKeySegment = "account" | `account:${string}`;
export const accountSegment = (rev: string | null = getAccountRevision()): AccountKeySegment =>
  rev === null ? "account" : `account:${rev}`;

/** The PR a `["pr", pr, …]` key names; null for a global, repo or no-PR (`"none"`) key. */
export const prOfKey = (key: readonly unknown[]): string | null =>
  key[0] === "pr" && typeof key[1] === "string" && key[1] !== "none" ? key[1] : null;

/**
 * The revision a key's account segment names: the PR's own for a PR-scoped
 * key (its tab may act as another identity than the active one), the global
 * revision otherwise. With one identity the two are the same string.
 */
export const revisionOfKey = (key: readonly unknown[]): string | null => {
  const pr = prOfKey(key);
  return pr === null ? getAccountRevision() : revisionOfPr(pr);
};

/**
 * A key the caller names a PR's revision for, as a PR hook has read it
 * (`useActivePrRevision`): the key is built under it, with no lookup of the
 * PR's acting answer. Undefined (not read, or not known yet) looks it up.
 */
type KnownRevision = string | null | undefined;

/** Keep account identity in every viewer or GitHub query key. */
const accountKey = <T extends readonly unknown[]>(key: T, revision?: KnownRevision) =>
  [...key, accountSegment(revision === undefined ? revisionOfKey(key) : revision)] as const;
export const accountOfKey = (key: readonly unknown[]): string | null | undefined => {
  const marker = key.at(-1);
  if (marker === "account") return null;
  if (typeof marker === "string" && marker.startsWith("account:")) return marker.slice(8);
  return undefined;
};

// Hierarchical key accessors returning Contract 1 shapes:
// PR-scoped: ["pr", prKey, area, ...]
// Repo-scoped: ["repo", owner, repo, area, ...]
// Global: ["global", area, ...]

export const prPrefix = (ref: PrRefPayload | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref)] as const;

export const sessionKey = (ref: PrRefPayload | string, revision?: KnownRevision) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "session"] as const, revision);
export const sessionPrefix = (ref: PrRefPayload | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "session"] as const;

export const reviewKey = (ref: PrRefPayload | string, revision?: KnownRevision) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "review"] as const, revision);
export const reviewPrefix = (ref: PrRefPayload | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "review"] as const;

export const notesKey = (ref: PrRefPayload | string, snapshotId: string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "notes", snapshotId] as const;
export const notesPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "notes", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "notes"] as const);

export const marksKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  ws: WhitespaceMode = "shown",
): readonly ["pr", string, "marks", string, string, WhitespaceMode] =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "marks",
    snapshotId,
    scope || "head",
    ws ?? "shown",
  ] as const;

export const marksPrefix = (ref: PrRefPayload | string, snapshotId?: string, scope?: string) =>
  snapshotId !== undefined
    ? scope !== undefined
      ? ([
          "pr",
          typeof ref === "string" ? ref : prKey(ref),
          "marks",
          snapshotId,
          scope || "head",
        ] as const)
      : (["pr", typeof ref === "string" ? ref : prKey(ref), "marks", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "marks"] as const);

export const statusKey = (ref: PrRefPayload | string) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "status"] as const);
export const statusPrefix = (ref: PrRefPayload | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "status"] as const;

export const checksKey = (ref: PrRefPayload | string) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "checks"] as const);
export const checksPrefix = (ref: PrRefPayload | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "checks"] as const;

export const commitChecksKey = (ref: PrRefPayload | string, snapshotId: string) =>
  accountKey([
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "commit-checks",
    snapshotId,
  ] as const);
export const commitChecksPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "commit-checks", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "commit-checks"] as const);

export const keyActivityPrs = (queryKey: readonly unknown[]): string | null => {
  if (keyArea(queryKey) === "activity") {
    const candidate = queryKey[0] === "global" ? queryKey[2] : queryKey[1];
    if (typeof candidate === "string") return candidate;
  }
  return null;
};

export const mergeBoxKey = (ref: PrRefPayload | string) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "merge", "box"] as const);
export const mergeBoxPrefix = (ref: PrRefPayload | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "merge", "box"] as const;

export const mergeOperationsKey = (pr: PrRefPayload | string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "merge", "operations"] as const;
export const mergeOperationsPrefix = (pr: PrRefPayload | string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "merge", "operations"] as const;

export const checkAnnotationsKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  scope: string = "head",
) =>
  accountKey([
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "annotations",
    snapshotId,
    scope || "head",
  ] as const);
export const checkAnnotationsPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "annotations", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "annotations"] as const);

export const dependencyChangesPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? ([
        "pr",
        typeof ref === "string" ? ref : prKey(ref),
        "dependencies",
        "changes",
        snapshotId,
      ] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "dependencies", "changes"] as const);

export const dependencyChangesKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  scope?: string,
  base?: string,
  head?: string,
) =>
  accountKey([
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "dependencies",
    "changes",
    snapshotId,
    canonicalScope(scope),
    base ?? "",
    head ?? "",
  ] as const);

export const dependencyInsightKey = (
  lookup: NonNullable<DependencyChangeItem["lookup"]>,
  previousLookup?: DependencyChangeItem["previousLookup"],
) =>
  accountKey([
    "global",
    "dependencies",
    "insight",
    lookup.ecosystem,
    lookup.name,
    lookup.version ?? "",
    lookup.range,
    lookup.pin ?? "",
    previousLookup?.version ?? "",
    previousLookup?.range ?? "",
    previousLookup?.pin ?? "",
  ] as const);
export const dependencyInsightPrefix = ["global", "dependencies", "insight"] as const;

export const serializeDependencyScreenLookup = (
  lookup?: DependencyChangeItem["lookup"],
  previousLookup?: DependencyChangeItem["previousLookup"],
): string => {
  if (!lookup) return "";
  return [
    "dependency-screen",
    lookup.ecosystem,
    lookup.name,
    lookup.version ?? "",
    lookup.range,
    lookup.pin ?? "",
    lookup.installScripts === null || lookup.installScripts === undefined
      ? ""
      : String(lookup.installScripts),
    previousLookup?.ecosystem ?? "",
    previousLookup?.name ?? "",
    previousLookup?.version ?? "",
    previousLookup?.range ?? "",
    previousLookup?.pin ?? "",
    previousLookup?.installScripts === null || previousLookup?.installScripts === undefined
      ? ""
      : String(previousLookup.installScripts),
  ].join("|");
};

export const dependencyScreenBatchKey = (
  pr: PrRefPayload | null | undefined,
  items: readonly DependencyChangeItem[],
) =>
  accountKey([
    "pr",
    pr ? prKey(pr) : "none",
    "dependencies",
    "screens",
    items.map((item) => serializeDependencyScreenLookup(item.lookup, item.previousLookup)),
  ] as const);
export const dependencyScreensPrefix = (pr: PrRefPayload | string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "dependencies", "screens"] as const;

export const rangeViewKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  ws: WhitespaceMode = "shown",
  revision?: KnownRevision,
) =>
  accountKey(
    [
      "pr",
      typeof ref === "string" ? ref : prKey(ref),
      "range",
      snapshotId,
      scope,
      ws ?? "shown",
    ] as const,
    revision,
  );

export const rangeViewsKey = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "range", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "range"] as const);
export const rangePrefix = rangeViewsKey;

export const activityKey = (tabs: readonly (PrRefPayload | string)[]) =>
  accountKey([
    "global",
    "activity",
    tabs
      .map((t) => (typeof t === "string" ? t : prKey(t)))
      .toSorted()
      .join(","),
  ] as const);
export const activityPrefix = ["global", "activity"] as const;

export const identityQueryKey = (requested: string) =>
  accountKey(["global", "identity", requested] as const);
export const identityPrefix = ["global", "identity"] as const;

export const connectivityKey = ["global", "connectivity"] as const;
export const connectivityPrefix = ["global", "connectivity"] as const;

export const movesKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  ws: WhitespaceMode = "shown",
): readonly ["pr", string, "moves", string, string, WhitespaceMode] =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "moves",
    snapshotId,
    canonicalScope(scope),
    ws ?? "shown",
  ] as const;

export const repoMovesKey = (
  owner: string,
  repo: string,
  oid: string,
  parent = "first",
  ws: WhitespaceMode = "shown",
) => ["repo", owner, repo, "moves", oid, parent, ws ?? "shown"] as const;
export const repoMovesPrefix = (owner: string, repo: string, oid?: string) =>
  oid !== undefined
    ? (["repo", owner, repo, "moves", oid] as const)
    : (["repo", owner, repo, "moves"] as const);

export const movesPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "moves", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "moves"] as const);

export const moveComparisonKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  id: string,
  scope: string,
  base: string,
  head: string,
  ws: WhitespaceMode = "shown",
): readonly [
  "pr",
  string,
  "move-compare",
  string,
  string,
  string,
  string,
  string,
  WhitespaceMode,
] =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "move-compare",
    snapshotId,
    id,
    scope,
    base,
    head,
    ws ?? "shown",
  ] as const;

export const repoMoveComparisonKey = (
  owner: string,
  repo: string,
  oid: string,
  id: string,
  base: string,
  head: string,
  parent = "first",
  ws: WhitespaceMode = "shown",
) => ["repo", owner, repo, "move-compare", oid, id, base, head, parent, ws ?? "shown"] as const;
export const moveComparisonPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "move-compare", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "move-compare"] as const);

export const movedSinceReviewKey = (ref: PrRefPayload | string, snapshotId: string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "moves-since-review", snapshotId] as const;
export const movedSinceReviewPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? ([
        "pr",
        typeof ref === "string" ? ref : prKey(ref),
        "moves-since-review",
        snapshotId,
      ] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "moves-since-review"] as const);

export const movedSinceReviewComparisonKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  id: string,
) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "moves-since-review-compare",
    snapshotId,
    id,
  ] as const;

export const diffKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
  step: string | null = null,
  hideVerifiedOps = false,
) =>
  step !== null || hideVerifiedOps
    ? ([
        "pr",
        typeof pr === "string" ? pr : prKey(pr),
        "diff",
        snapshotId,
        scope,
        path,
        context,
        hideWhitespace,
        step ?? "",
        hideVerifiedOps,
      ] as const)
    : ([
        "pr",
        typeof pr === "string" ? pr : prKey(pr),
        "diff",
        snapshotId,
        scope,
        path,
        context,
        hideWhitespace,
      ] as const);
export const diffKeyPath = (key: ReturnType<typeof diffKey>): string => key[5];
export const diffPrefix = (pr: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "diff", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "diff"] as const);
export const diffBulkPrefix = (pr: PrRefPayload | string, snapshotId: string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "diff", snapshotId, "bulk"] as const;
export const diffBulkKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  paths: readonly string[],
  context: number,
  hideWhitespace: boolean,
  step: string | null = null,
  hideVerifiedOps = false,
) =>
  accountKey(
    step !== null || hideVerifiedOps
      ? ([
          "pr",
          typeof pr === "string" ? pr : prKey(pr),
          "diff",
          snapshotId,
          "bulk",
          scope,
          context,
          hideWhitespace,
          paths,
          step ?? "",
          hideVerifiedOps,
        ] as const)
      : ([
          "pr",
          typeof pr === "string" ? pr : prKey(pr),
          "diff",
          snapshotId,
          "bulk",
          scope,
          context,
          hideWhitespace,
          paths,
        ] as const),
  );
export const diffBulkKeyPaths = (
  queryKey: readonly unknown[],
  scope: string,
  context: number,
  hideWhitespace: boolean,
  step: string | null = null,
  hideVerifiedOps = false,
): readonly string[] | null => {
  const hasModeTail = step !== null || hideVerifiedOps;
  const expectedStep = step ?? "";
  if (
    queryKey[4] !== "bulk" ||
    queryKey[5] !== scope ||
    queryKey[6] !== context ||
    queryKey[7] !== hideWhitespace ||
    !Array.isArray(queryKey[8]) ||
    accountOfKey(queryKey) !== revisionOfKey(queryKey)
  ) {
    return null;
  }
  if (hasModeTail) {
    if (queryKey[9] !== expectedStep || queryKey[10] !== hideVerifiedOps) return null;
  } else if (queryKey.length > 10) {
    return null;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- diffBulkKey stores readonly string[] at index 8
  return queryKey[8] as readonly string[];
};

export const shapeKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  head: string,
  hideWhitespace: boolean,
) =>
  [
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "shape",
    snapshotId,
    scope,
    head,
    hideWhitespace,
  ] as const;
export const shapePrefix = (pr: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "shape", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "shape"] as const);

export const bulkDiffKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  context: number,
  hideWhitespace: boolean,
) =>
  [
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "diff-bulk",
    snapshotId,
    scope,
    context,
    hideWhitespace,
  ] as const;
export const bulkDiffPrefix = (pr: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "diff-bulk", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "diff-bulk"] as const);

export const excerptKey = (ref: PrRefPayload | string, snapshotId: string, path: string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "excerpt", snapshotId, path] as const;
export const excerptPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "excerpt", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "excerpt"] as const);

export const lineMapKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  from: BlobRef,
  to: BlobRef,
) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "linemap",
    snapshotId,
    from.rev,
    from.path,
    to.rev,
    to.path,
  ] as const;

export const lineMapPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "linemap", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "linemap"] as const);

export const blobLinesKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  rev: string,
  path: string,
  from: number,
  to: number,
) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "lines",
    snapshotId,
    rev,
    path,
    from,
    to,
  ] as const;

export const repoBlobLinesKey = (
  owner: string,
  repo: string,
  rev: string,
  path: string,
  from: number,
  to: number,
) => ["repo", owner, repo, "lines", rev, path, from, to] as const;

export const blobLinesPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "lines", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "lines"] as const);

export const cloneKey = (repo: string) => ["global", "clone", repo] as const;
export const clonePrefix = ["global", "clone"] as const;

export const lineHistoryStepKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  walkId: string,
  deep: boolean,
  index: number,
  oid: string,
) =>
  [
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "lineHistory",
    snapshotId,
    "step",
    walkId,
    deep,
    index,
    oid,
  ] as const;

export const repoLineHistoryStepKey = (
  owner: string,
  repo: string,
  walkId: string,
  deep: boolean,
  index: number,
  oid: string,
) => ["repo", owner, repo, "lineHistory", "step", walkId, deep, index, oid] as const;

export interface LineHistoryKeyOptions {
  deep: boolean;
  ws: boolean | "hide" | "show";
  ignored: boolean | "collapse" | "show";
}

export const lineHistoryBase = (
  ref: PrRefPayload | string,
  snapshotId: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "lineHistory",
    snapshotId,
    start.rev,
    start.path,
    start.line,
    start.side,
    options.deep,
    options.ws,
    options.ignored,
  ] as const;

export const repoLineHistoryBase = (
  owner: string,
  repo: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
) =>
  [
    "repo",
    owner,
    repo,
    "lineHistory",
    start.rev,
    start.path,
    start.line,
    start.side,
    options.deep,
    options.ws,
    options.ignored,
  ] as const;

export const lineHistoryPageKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
  from: number,
  walk: string | null | undefined,
) => [...lineHistoryBase(ref, snapshotId, start, options), from, walk ?? "new"] as const;

export const repoLineHistoryPageKey = (
  owner: string,
  repo: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
  from: number,
  walk: string | null | undefined,
) => [...repoLineHistoryBase(owner, repo, start, options), from, walk ?? "new"] as const;

export const lineHistoryPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "lineHistory", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "lineHistory"] as const);

export const fileBlameKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  path: string,
  rev: string,
  ignoreRevs = true,
) =>
  [
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "blame",
    snapshotId,
    path,
    rev,
    ignoreRevs ? "ignore" : "plain",
  ] as const;

export const repoFileBlameKey = (
  owner: string,
  repo: string,
  path: string,
  rev: string,
  ignoreRevs = true,
) => ["repo", owner, repo, "blame", path, rev, ignoreRevs ? "ignore" : "plain"] as const;

export const repoFileBlamePrefix = (owner: string, repo: string) =>
  ["repo", owner, repo, "blame"] as const;

export const fileBlamePrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "blame", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "blame"] as const);

export const lineBeforeKey = (ask: LineBeforeAsk) =>
  ["repo", ask.owner, ask.repo, "lineBefore", ask.rev, ask.path, ask.line, ask.history] as const;

export const blobKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  path: string,
  rev: string,
) => ["pr", typeof ref === "string" ? ref : prKey(ref), "blob", snapshotId, path, rev] as const;

export const rawKey = (ref: PrRefPayload | string, snapshotId: string, path: string, rev: string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "raw", snapshotId, path, rev] as const;

export const patchKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  path: string,
) => ["pr", typeof ref === "string" ? ref : prKey(ref), "patch", snapshotId, scope, path] as const;

export const symbolsKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  path: string,
  ws: WhitespaceMode = "shown",
): readonly ["pr", string, "symbols", string, string, string, WhitespaceMode] =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "symbols",
    snapshotId,
    scope || "head",
    path,
    ws ?? "shown",
  ] as const;

export const repoSymbolsKey = (
  owner: string,
  repo: string,
  oid: string,
  path: string,
  ws: WhitespaceMode = "shown",
  parent = "first",
) => ["repo", owner, repo, "symbols", oid, path, ws ?? "shown", parent] as const;
export const repoSymbolsPrefix = (owner: string, repo: string, oid?: string, path?: string) =>
  oid !== undefined
    ? path !== undefined
      ? (["repo", owner, repo, "symbols", oid, path] as const)
      : (["repo", owner, repo, "symbols", oid] as const)
    : (["repo", owner, repo, "symbols"] as const);

export const symbolsPrefix = (
  ref: PrRefPayload | string,
  snapshotId?: string,
  scope?: string,
  path?: string,
) =>
  snapshotId !== undefined
    ? scope !== undefined
      ? path !== undefined
        ? ([
            "pr",
            typeof ref === "string" ? ref : prKey(ref),
            "symbols",
            snapshotId,
            scope || "head",
            path,
          ] as const)
        : ([
            "pr",
            typeof ref === "string" ? ref : prKey(ref),
            "symbols",
            snapshotId,
            scope || "head",
          ] as const)
      : (["pr", typeof ref === "string" ? ref : prKey(ref), "symbols", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "symbols"] as const);

export const repoBlobKey = (owner: string, repo: string, path: string, rev: string) =>
  ["repo", owner, repo, "blob", path, rev] as const;

export const blobPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "blob", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "blob"] as const);

export const nextCommitKey = (pr: PrRefPayload | string, snapshotId: string, oid: string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "nextCommit", snapshotId, oid] as const;

export const repoNextCommitKey = (owner: string, repo: string, oid: string) =>
  ["repo", owner, repo, "nextCommit", oid] as const;

export const commitDetailKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  oid: string,
  parent = "first",
) => ["pr", typeof pr === "string" ? pr : prKey(pr), "commit", snapshotId, oid, parent] as const;

export const repoCommitDetailKey = (owner: string, repo: string, oid: string, parent = "first") =>
  ["repo", owner, repo, "commit", oid, parent] as const;

export const commitDiffKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  oid: string,
  path?: string,
  hideWhitespace?: boolean,
  parent = "first",
  context?: number,
) =>
  context !== undefined && context !== 3
    ? ([
        "pr",
        typeof pr === "string" ? pr : prKey(pr),
        "commitDiff",
        snapshotId,
        oid,
        path ?? "",
        hideWhitespace ?? false,
        parent,
        context,
      ] as const)
    : ([
        "pr",
        typeof pr === "string" ? pr : prKey(pr),
        "commitDiff",
        snapshotId,
        oid,
        path ?? "",
        hideWhitespace ?? false,
        parent,
      ] as const);

export const repoCommitDiffKey = (
  owner: string,
  repo: string,
  oid: string,
  path: string | undefined,
  hideWhitespace: boolean | undefined,
  parent = "first",
  context?: number,
) =>
  context !== undefined && context !== 3
    ? ([
        "repo",
        owner,
        repo,
        "commitDiff",
        oid,
        path ?? "",
        hideWhitespace ?? false,
        parent,
        context,
      ] as const)
    : ([
        "repo",
        owner,
        repo,
        "commitDiff",
        oid,
        path ?? "",
        hideWhitespace ?? false,
        parent,
      ] as const);

export const historyKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  path: string,
  rev: string,
) => ["pr", typeof ref === "string" ? ref : prKey(ref), "history", snapshotId, path, rev] as const;

export const repoHistoryKey = (owner: string, repo: string, path: string, rev: string) =>
  ["repo", owner, repo, "history", path, rev] as const;

export const historyPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "history", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "history"] as const);

export const searchKey = (ref: PrRefPayload | string, snapshotId: string, p: SearchParams) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "search",
    snapshotId,
    p.q,
    p.mode,
    p.mode === "context" ? p.ctx : null,
    p.scope,
    p.path,
    p.mode === "repo" ? null : p.hideWhitespace,
  ] as const;

export const searchPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "search", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "search"] as const);

export const definitionKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  p: DefinitionParams,
) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "definition",
    snapshotId,
    canonicalScope(p.scope),
    p.commit,
    p.side ?? "RIGHT",
    p.path,
    p.line,
    p.column,
  ] as const;

/** The parent a repository route is asked with: "" for the first parent. */
export const repoParentParam = (parent: string | undefined): string =>
  parent && parent !== "first" ? parent : "";

export const repoSearchKey = (
  owner: string,
  repo: string,
  rev: string,
  parent: string,
  p: SearchParams,
) =>
  [
    "repo",
    owner,
    repo,
    "search",
    rev,
    repoParentParam(parent),
    p.q,
    p.mode,
    p.mode === "context" ? p.ctx : null,
    p.path,
    p.mode === "repo" ? null : p.hideWhitespace,
  ] as const;

export const repoDefinitionKey = (owner: string, repo: string, p: DefinitionParams) =>
  [
    "repo",
    owner,
    repo,
    "definition",
    p.commit,
    p.side ?? "RIGHT",
    p.path,
    p.line,
    p.column,
    p.diffOid ?? "",
    repoParentParam(p.parent),
  ] as const;

export const definitionPrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "definition", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "definition"] as const);

const serializeReturnStack = (
  stack: readonly RabbitHoleReturnContext[] | undefined,
): string | null =>
  stack && stack.length > 0
    ? stack
        .map((r) => `${r.path}:${r.line}:${r.column}:${r.calleeName}:${r.outerSymbol ?? ""}`)
        .join("|")
    : null;

export const rabbitHoleKey = (
  ref: PrRefPayload | string,
  snapshotId: string,
  p: RabbitHoleQueryParams,
) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "rabbit-hole",
    snapshotId,
    canonicalScope(p.scope),
    p.commit,
    p.side ?? "RIGHT",
    p.path,
    p.line,
    p.column,
    p.paramIndex ?? null,
    p.memberName ?? null,
    p.keywordName ?? null,
    p.elementCarrier ?? false,
    p.transferLabel ?? null,
    p.returnTo
      ? `${p.returnTo.path}:${p.returnTo.line}:${p.returnTo.column}:${p.returnTo.calleeName}:${p.returnTo.outerSymbol ?? ""}`
      : null,
    serializeReturnStack(p.returnStack),
    p.maxCallsiteFiles ?? null,
    p.maxCandidates ?? null,
    p.deepBelow ?? false,
    p.direction ?? "down",
    p.includeBelow ?? true,
  ] as const;

export const repoRabbitHoleKey = (owner: string, repo: string, p: RabbitHoleQueryParams) =>
  [
    "repo",
    owner,
    repo,
    "rabbit-hole",
    p.commit,
    p.side ?? "RIGHT",
    p.path,
    p.line,
    p.column,
    p.paramIndex ?? null,
    p.memberName ?? null,
    p.keywordName ?? null,
    p.elementCarrier ?? false,
    p.transferLabel ?? null,
    p.returnTo
      ? `${p.returnTo.path}:${p.returnTo.line}:${p.returnTo.column}:${p.returnTo.calleeName}:${p.returnTo.outerSymbol ?? ""}`
      : null,
    serializeReturnStack(p.returnStack),
    p.diffOid ?? "",
    repoParentParam(p.parent),
    p.maxCallsiteFiles ?? null,
    p.maxCandidates ?? null,
    p.deepBelow ?? false,
    p.direction ?? "down",
    p.includeBelow ?? true,
  ] as const;

export const rabbitHolePrefix = (ref: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "rabbit-hole", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "rabbit-hole"] as const);

export const mentionableKey = (
  ref: PrRefPayload | string,
  query: string,
  revision?: KnownRevision,
) =>
  accountKey(
    ["pr", typeof ref === "string" ? ref : prKey(ref), "mentionable", query] as const,
    revision,
  );
export const mentionablePrefix = (ref: PrRefPayload | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "mentionable"] as const;

export const userProfileKey = (login: string) =>
  accountKey(["global", "user-profile", login.toLowerCase()] as const);
export const userProfilePrefix = ["global", "user-profile"] as const;

export const bootKey = () => accountKey(["global", "boot"] as const);

export const authKey = () => accountKey(["global", "auth"] as const);

export const ghAccountsKey = () => accountKey(["global", "gh-accounts"] as const);

export const recentPrsKey = () => accountKey(["global", "recent-prs"] as const);

export const prSearchKey = (scope: string, query: string) =>
  accountKey(["global", "pr-search", scope, query] as const);
export const prSearchPrefix = ["global", "pr-search"] as const;

export const browseKey = (params: BrowseParams) =>
  accountKey([
    "global",
    "browse",
    params.scope,
    params.filter,
    params.state,
    params.sort,
    params.recentlyClosed,
    params.unresolvedThreads,
    ...(params.authors?.length ? [params.authors.join(",")] : []),
    ...(params.identities?.length ? [`identities:${params.identities.join(",")}`] : []),
    ...(params.q !== undefined && params.q !== "" ? [`q:${params.q}`] : []),
  ] as const);
export const browsePrefix = ["global", "browse"] as const;

export const storageKey = ["global", "storage"] as const;
/** Per account: the prospective payload carries the signed-in username. */
export const usageKey = () => accountKey(["global", "usage"] as const);
export const storagePrefix = ["global", "storage"] as const;

export const highlightKey = (pr: PrRefPayload | string, blob: string, rev: string, path: string) =>
  ["global", "highlight", typeof pr === "string" ? pr : prKey(pr), blob, rev, path] as const;
export const highlightPrefix = ["global", "highlight"] as const;
export const highlightBulkKey = (
  pr: PrRefPayload | string,
  sides: readonly { rev: string; path: string }[],
) =>
  accountKey([
    "global",
    "highlight",
    typeof pr === "string" ? pr : prKey(pr),
    "bulk",
    sides.map((side) => `${side.rev}:${side.path}`),
  ] as const);
export const repoHighlightKey = (
  owner: string,
  repo: string,
  blob: string,
  rev: string,
  path: string,
) => ["repo", owner, repo, "highlight", blob, rev, path] as const;
export const repoHighlightPrefix = (owner: string, repo: string) =>
  ["repo", owner, repo, "highlight"] as const;
export const repoHighlightBulkKey = (
  owner: string,
  repo: string,
  sides: readonly { rev: string; path: string }[],
) =>
  accountKey([
    "repo",
    owner,
    repo,
    "highlight",
    "bulk",
    sides.map((side) => `${side.rev}:${side.path}`),
  ] as const);

export interface CommentAnchorFile {
  path: string | null;
  oldPath: string | null;
  displayPath?: string | null;
}

export interface CommentAnchorTarget {
  side: Side;
  line: number;
  startLine?: number;
  startSide?: Side;
  rightStartLine?: number;
  revs?: { left: string; right: string; leftCommit: string | null };
}

export const commentAnchorKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  head: string | null,
  base: string | null,
  anchorFile: CommentAnchorFile,
  anchorTarget: CommentAnchorTarget,
  activeStep: string | null = null,
) =>
  activeStep !== null
    ? ([
        "pr",
        typeof pr === "string" ? pr : prKey(pr),
        "comment-anchor",
        snapshotId,
        scope,
        head,
        base,
        anchorFile,
        anchorTarget,
        activeStep,
      ] as const)
    : ([
        "pr",
        typeof pr === "string" ? pr : prKey(pr),
        "comment-anchor",
        snapshotId,
        scope,
        head,
        base,
        anchorFile,
        anchorTarget,
      ] as const);

export const commentAnchorPrefix = (pr: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "comment-anchor", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "comment-anchor"] as const);

export const scopeOpsKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  ws: WhitespaceMode = "shown",
) =>
  [
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "ops",
    snapshotId,
    canonicalScope(scope),
    ws,
  ] as const;

export const scopeOpsPrefix = (pr: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "ops", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "ops"] as const);

export const scopeOpsDisabledKey = (
  snapshotId = "none",
  scope = "head",
  ws: WhitespaceMode = "shown",
) => ["pr", "none", "ops", snapshotId, canonicalScope(scope), ws] as const;

export const opCommentProjectionKey = (
  pr: PrRefPayload | string,
  snapshotId: string,
  scope: string,
  stepId: string,
  path: string,
  side: Side,
  line: number,
) =>
  [
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "ops-comment-projection",
    snapshotId,
    canonicalScope(scope),
    stepId,
    path,
    side,
    line,
  ] as const;

export const opCommentProjectionPrefix = (pr: PrRefPayload | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? ([
        "pr",
        typeof pr === "string" ? pr : prKey(pr),
        "ops-comment-projection",
        snapshotId,
      ] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "ops-comment-projection"] as const);

export const opCommentProjectionDisabledKey = () =>
  ["pr", "none", "ops-comment-projection"] as const;

// Typed per-family disabled accessors preserving exact Contract 1 prefix hierarchy roots.
export const sessionDisabledKey = () => accountKey(["pr", "none", "session"] as const);
export const reviewDisabledKey = () => accountKey(["pr", "none", "review"] as const);
export const notesDisabledKey = () => ["pr", "none", "notes"] as const;
export const marksDisabledKey = (scope: string) => ["pr", "none", "marks", scope] as const;
export const statusDisabledKey = () => accountKey(["pr", "none", "status"] as const);
export const checksDisabledKey = () => accountKey(["pr", "none", "checks"] as const);
export const commitChecksDisabledKey = () => ["pr", "none", "commit-checks"] as const;
export const mergeBoxDisabledKey = () => ["pr", "none", "merge", "box"] as const;
export const mergeOperationsDisabledKey = () => ["pr", "none", "merge", "operations"] as const;
export const checkAnnotationsDisabledKey = (scope: string = "head") =>
  ["pr", "none", "annotations", scope || "head"] as const;
export const dependencyChangesDisabledKey = (scope?: string) =>
  ["pr", "none", "dependencies", "changes", scope || "head", "", ""] as const;
export const dependencyInsightDisabledKey = () =>
  ["global", "dependencies", "insight", "none", "", "", "", "", "", ""] as const;
export const rangeDisabledKey = () => ["pr", "none", "range"] as const;
export const diffDisabledKey = (
  snapshotId?: string,
  scope?: string,
  path?: string | null,
  context?: number,
  hideWhitespace?: boolean,
  step: string | null = null,
  hideVerifiedOps = false,
) =>
  snapshotId !== undefined &&
  scope !== undefined &&
  path !== undefined &&
  context !== undefined &&
  hideWhitespace !== undefined
    ? step !== null || hideVerifiedOps
      ? ([
          "pr",
          "none",
          "diff",
          snapshotId,
          scope,
          path,
          context,
          hideWhitespace,
          step ?? "",
          hideVerifiedOps,
        ] as const)
      : (["pr", "none", "diff", snapshotId, scope, path, context, hideWhitespace] as const)
    : (["pr", "none", "diff"] as const);
export const movesDisabledKey = (
  snapshotId?: string,
  scope?: string,
  ws: WhitespaceMode = "shown",
) =>
  snapshotId !== undefined && scope !== undefined
    ? (["pr", "none", "moves", snapshotId, scope, ws ?? "shown"] as const)
    : (["pr", "none", "moves"] as const);
export const moveComparisonDisabledKey = () => ["pr", "none", "move-compare"] as const;
export const movedSinceReviewDisabledKey = () => ["pr", "none", "moves-since-review"] as const;
export const movedSinceReviewComparisonDisabledKey = () =>
  ["pr", "none", "moves-since-review-compare"] as const;
export const shapeDisabledKey = () => ["pr", "none", "shape"] as const;
export const bulkDiffDisabledKey = () => ["pr", "none", "diff-bulk"] as const;
export const excerptDisabledKey = (snapshotId?: string, path?: string) =>
  snapshotId !== undefined && path !== undefined
    ? (["pr", "none", "excerpt", snapshotId, path] as const)
    : (["pr", "none", "excerpt"] as const);
export const lineMapDisabledKey = (from?: BlobRef, to?: BlobRef) =>
  from !== undefined && to !== undefined
    ? (["pr", "none", "linemap", from.rev, to.rev] as const)
    : (["pr", "none", "linemap"] as const);
export const blobLinesDisabledKey = (rev?: string, path?: string, from?: number, to?: number) =>
  rev !== undefined && path !== undefined && from !== undefined && to !== undefined
    ? (["pr", "none", "lines", rev, path, from, to] as const)
    : (["pr", "none", "lines"] as const);
export const cloneDisabledKey = () => ["global", "clone", "none"] as const;
export const lineHistoryDisabledKey = () => ["pr", "none", "lineHistory"] as const;
export const fileBlameDisabledKey = () => ["pr", "none", "blame"] as const;
export const blobDisabledKey = () => ["pr", "none", "blob"] as const;
export const commitDetailDisabledKey = () => ["pr", "none", "commit"] as const;
export const commitDiffDisabledKey = () => ["pr", "none", "commitDiff"] as const;
export const historyDisabledKey = () => ["pr", "none", "history"] as const;
export const searchDisabledKey = () => ["pr", "none", "search"] as const;
export const definitionDisabledKey = () => ["pr", "none", "definition"] as const;
export const rabbitHoleDisabledKey = () => ["pr", "none", "rabbit-hole"] as const;
export const mentionableDisabledKey = (query?: string) =>
  query !== undefined
    ? (["pr", "none", "mentionable", query] as const)
    : (["pr", "none", "mentionable"] as const);
export const lineBeforeDisabledKey = () => ["repo", "none", "none", "lineBefore"] as const;
export const nextCommitDisabledKey = () => ["pr", "none", "nextCommit"] as const;
export const commentAnchorDisabledKey = () => ["pr", "none", "comment-anchor"] as const;
export const highlightDisabledKey = () => ["global", "highlight", "none"] as const;
export const symbolsDisabledKey = (
  snapshotId = "none",
  scope = "head",
  path: string | null = "",
  ws: WhitespaceMode = "shown",
): readonly ["pr", string, "symbols", string, string, string, WhitespaceMode] =>
  ["pr", "none", "symbols", snapshotId, scope || "head", path ?? "", ws ?? "shown"] as const;
export const activityDisabledKey = () => ["global", "activity", "none"] as const;
export const identityDisabledKey = () => ["global", "identity", "none"] as const;

export const highlightSnippetKey = (route: string, language: string, text: string) =>
  ["global", "highlight", "snippet", route, language, text] as const;
