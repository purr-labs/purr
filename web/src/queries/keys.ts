import { hostOfPr, revisionOfPr } from "../api.ts";
import {
  accountsFingerprint,
  defaultRevisionOf,
  hostsFingerprint,
  soleHost,
} from "../lib/hostRevisions.ts";
// Key accessors and matchers for TanStack Query keys.
// Hierarchical shapes: ["pr", prKey, area, ...], ["repo", host, repoKeyOf(repoPath), area, ...], ["global", area, ...],
// ["host", host, its default account's revision, area, ...] and ["hosts", fingerprint, area, ...]

import type {
  ArtifactSearchBody,
  AiPlacesBody,
  AiProviderId,
  DependencyChangeItem,
  LineHistoryStart,
  PrInvolvement,
  PrLocated,
  ContentSource,
  RabbitHoleDirection,
  RabbitHoleReturnContext,
  SearchMode,
  Side,
  TypedUnder,
  WhitespaceMode,
} from "@purr/api-types";

import { querySpecKey, type SearchQuerySpec } from "@purr/search-query";
import { formatScope, HEAD_SCOPE, parseScope } from "../lib/scope.ts";
import type { DraftRevs } from "../lib/drafts.ts";
import { globalReadHost, type GlobalReadScope, type ReadScope } from "../lib/prRef.ts";
import type { BlobRef } from "../lib/threadPlacement.ts";

export interface LineBeforeAsk {
  /** Read scope the line-before lookup runs under (PR or global). */
  scope: ReadScope;
  /** The repo as `owner/name` (`PrRefPayload.repoPath` for a PR's). */
  repoPath: string;
  rev: string;
  path: string;
  line: number;
  history: string;
}

export interface SearchParams {
  query: SearchQuerySpec;
  mode: SearchMode;
  ctx: number;
  scope: string;
  /** Files to include and exclude, as typed; "" for every file and none. */
  include: string;
  exclude: string;
  hideWhitespace: boolean;
}

export interface DefinitionParams {
  commit: string;
  scope: string;
  side?: Side;
  path: string;
  line: number;
  column: number;
  /** The repository the token was read in (`owner/name`), when the surface names one (blob, commit). */
  repoPath?: string;
  /** The commit whose diff is shown (commit surface): candidates' `prStatus` answers for it. */
  diffOid?: string;
  /** That diff's parent when it is not the first parent. */
  parent?: string;
}

/** A block of `DEFINITIONS_BLOCK_LINES` lines from line `from`, read as `DefinitionParams` are. */
export interface DefinitionsParams extends Omit<DefinitionParams, "line" | "column"> {
  from: number;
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
  elementCarrier?: boolean;
  transferLabel?: string;
  returnTo?: RabbitHoleReturnContext;
  returnStack?: RabbitHoleReturnContext[];
  /** The repository the token was read in (`owner/name`), when the surface names one. */
  repoPath?: string;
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
  | "artifacts"
  | "artifact-content"
  | "artifact-search"
  | "merge"
  | "merge-operations"
  | "annotations"
  | "dependency-changes"
  | "dependency-insight"
  | "dependency-screens"
  | "range"
  | "activity"
  | "identity"
  | "hosts"
  | "diff"
  | "moves"
  | "move-compare"
  | "moves-since-review"
  | "moves-since-review-compare"
  | "shape"
  | "same-edits"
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
  | "launch"
  | "recent-prs"
  | "pr-search"
  | "browse"
  | "storage"
  | "usage"
  | "highlight"
  | "symbols"
  | "comment-anchor"
  | "raw"
  | "patch"
  | "asset-urls"
  | "ai";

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
  hosts: "hosts",
  diff: "diff",
  moves: "moves",
  "move-compare": "move-compare",
  "moves-since-review": "moves-since-review",
  "move-since-review-compare": "moves-since-review-compare",
  "moves-since-review-compare": "moves-since-review-compare",
  shape: "shape",
  "same-edits": "same-edits",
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
  launch: "launch",
  "recent-prs": "recent-prs",
  "pr-search": "pr-search",
  browse: "browse",
  "pr-browse": "browse",
  storage: "storage",
  usage: "usage",
  highlight: "highlight",
  symbols: "symbols",
  "comment-anchor": "comment-anchor",
  raw: "raw",
  patch: "patch",
  "asset-urls": "asset-urls",
  ai: "ai",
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
      if (sub === "insight") return "dependency-insight";
      return null;
    }
    if (tag === "artifacts") {
      const sub = queryKey[3];
      if (sub === "content") return "artifact-content";
      return sub === "search" ? "artifact-search" : "artifacts";
    }
    if (tag === "repo") {
      const sub = queryKey[4];
      return typeof sub === "string" ? (TAG_TO_AREA[sub] ?? null) : null;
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
    return TAG_TO_AREA[tag] ?? null;
  }

  if (first === "host" || first === "hosts") {
    const tag = queryKey[first === "host" ? 3 : 2];
    return typeof tag === "string" ? (TAG_TO_AREA[tag] ?? null) : null;
  }

  return null;
};

/** Whether queryKey belongs to the specified KeyArea. */
export const isArea = (queryKey: readonly unknown[], area: KeyArea): boolean =>
  keyArea(queryKey) === area;

/** The PR locator a query key names, or null. */
export const keyPr = (queryKey: readonly unknown[]): string | null => {
  if (!queryKey || queryKey.length < 2) return null;
  const first = queryKey[0];
  let candidate: unknown;
  if (first === "pr") {
    candidate = queryKey[1];
  } else if (first === "global") {
    // `["global", "highlight", <locator>, …]`; `"snippet"` and `"none"` are the two fixed
    // segments that stand where a locator would.
    if (keyArea(queryKey) === "highlight" && queryKey[2] !== "snippet") {
      candidate = queryKey[2];
    } else {
      return null;
    }
  } else {
    return null;
  }

  return typeof candidate === "string" && candidate !== "" && candidate !== "none"
    ? candidate
    : null;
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
    case "same-edits":
    case "diff-bulk":
    case "moves":
    case "annotations":
    case "comment-anchor":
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
    case "same-edits":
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
  if (area === "range" || area === "marks" || area === "moves") {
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

/** The PR segment of a query key: the ref's locator (or a locator given as is). */
export const prKey = (ref: PrLocated | string): string =>
  typeof ref === "string" ? ref : ref.locator;

/** The server a `["host", host, …]` or `["repo", host, …]` key names, or null. */
export const hostOfKey = (queryKey: readonly unknown[]): string | null =>
  (queryKey[0] === "host" || queryKey[0] === "repo") && typeof queryKey[1] === "string"
    ? queryKey[1]
    : null;

export const canonicalScope = (raw: string | null | undefined): string => {
  const parsed = parseScope(raw);
  return parsed ? formatScope(parsed) : raw || HEAD_SCOPE;
};

export type AccountKeySegment = "account" | `account:${string}`;
export const accountSegment = (rev: string | null): AccountKeySegment =>
  rev === null ? "account" : `account:${rev}`;

/** The PR a `["pr", pr, …]` key names; null for a global, repo or no-PR (`"none"`) key. */
export const prOfKey = (key: readonly unknown[]): string | null =>
  key[0] === "pr" && typeof key[1] === "string" && key[1] !== "none" ? key[1] : null;

/**
 * The revision a key's account segment names: the PR's own for a PR-scoped key (its tab may act as
 * another identity than its server's default), the server's default account's for one server's key.
 * Null for any other: it names no account, or several (`hostsKey`).
 */
export const revisionOfKey = (key: readonly unknown[]): string | null => {
  const pr = prOfKey(key);
  if (pr !== null) return revisionOfPr(pr);
  // Nothing is read under the key of no PR, which is built with several servers too.
  if (key[0] === "pr") return soleHost()?.revision ?? null;
  const host = hostOfKey(key);
  return host === null ? null : defaultRevisionOf(host);
};

/**
 * A key the caller names a PR's revision for, as a PR hook has read it
 * (`useActivePrRevision`): the key is built under it, with no lookup of the
 * PR's acting answer. Undefined (not read, or not known yet) looks it up.
 */
type KnownRevision = string | null | undefined;

/** Keep account identity in every viewer or GitHub query key of a PR or of one server's repo. */
const accountKey = <T extends readonly ["pr" | "repo", string, ...unknown[]]>(
  key: T,
  revision?: KnownRevision,
) => [...key, accountSegment(revision === undefined ? revisionOfKey(key) : revision)] as const;
export const accountOfKey = (key: readonly unknown[]): string | null | undefined => {
  if (key[0] === "host") return typeof key[2] === "string" ? key[2] : null;
  // Of several accounts, and what follows is what was asked.
  if (key[0] === "hosts") return undefined;
  const marker = key.at(-1);
  if (marker === "account") return null;
  if (typeof marker === "string" && marker.startsWith("account:")) return marker.slice(8);
  return undefined;
};

/** One server's answers, as its default account reads them. */
export const hostKey = <T extends readonly unknown[]>(host: string, ...area: T) =>
  ["host", host, defaultRevisionOf(host), ...area] as const;

/**
 * Answers over every server. The fingerprint only finds them: their rows are checked by the
 * accounts they were read as (`currentParts`).
 */
export const hostsKey = <T extends readonly unknown[]>(...area: T) =>
  ["hosts", hostsFingerprint(), ...area] as const;

/** `hostsKey` for a list read as every account, and not each part as its server's own choice. */
const accountsKey = <T extends readonly unknown[]>(...area: T) =>
  ["hosts", accountsFingerprint(), ...area] as const;

// Hierarchical key accessors returning Contract 1 shapes:
// PR-scoped: ["pr", prKey, area, ...]
// Repo-scoped: ["repo", host, repoKeyOf(repoPath), area, ...]

/**
 * A repo path as repo-scoped keys hold it: case-folded, because hosts compare repo names without
 * case and one repo's entries must not split by how a ref happened to spell it. Matching only;
 * what is shown is the server's `repoPath`.
 */
export const repoKeyOf = (repoPath: string): string => repoPath.toLowerCase();

/** What every global read of `host`'s `repoPath` is keyed under. */
export const repoKeyPrefix = (host: string, repoPath: string) =>
  ["repo", host, repoKeyOf(repoPath)] as const;

/**
 * Prefix for a repo-read query key: PR-scoped reads sit under `["pr", locator, "repo", repoKey]`,
 * so replies cached under one change are never served for another; explicit global reads sit under
 * `["repo", host, repoKey]`, since two servers may each have a repo of that name.
 */
const scopedRepoPrefix = (scope: ReadScope, repoPath: string) =>
  scope.kind === "pr"
    ? (["pr", prKey(scope.pr), "repo", repoKeyOf(repoPath)] as const)
    : repoKeyPrefix(globalReadHost(scope), repoPath);
// Global: ["global", area, ...]

export const prPrefix = (ref: PrLocated | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref)] as const;

export const sessionKey = (ref: PrLocated | string, revision?: KnownRevision) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "session"] as const, revision);
export const sessionPrefix = (ref: PrLocated | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "session"] as const;

export const reviewKey = (ref: PrLocated | string, revision?: KnownRevision) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "review"] as const, revision);
export const reviewPrefix = (ref: PrLocated | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "review"] as const;

export const notesKey = (ref: PrLocated | string, snapshotId: string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "notes", snapshotId] as const;
export const notesPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "notes", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "notes"] as const);

export const marksKey = (
  ref: PrLocated | string,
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

export const marksPrefix = (ref: PrLocated | string, snapshotId?: string, scope?: string) =>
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

export const statusKey = (ref: PrLocated | string) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "status"] as const);
export const statusPrefix = (ref: PrLocated | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "status"] as const;

export const checksKey = (ref: PrLocated | string) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "checks"] as const);
export const checksPrefix = (ref: PrLocated | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "checks"] as const;

/** Every artifacts answer of a PR, whichever account read it (an invalidation's filter). */
export const artifactsPrefix = (ref: PrLocated | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "artifacts"] as const;
export const artifactsNewestKey = (ref: PrLocated | string) =>
  accountKey([...artifactsPrefix(ref), "newest"] as const);
export const artifactsKey = (ref: PrLocated | string, scope: string) =>
  accountKey([...artifactsPrefix(ref), "scope", scope || "head"] as const);
/**
 * One version's content, as read under the binding incarnation `incarnation` (null: none). The
 * answer's `previewToken` is bound to that incarnation, so a PR whose binding moves reads its
 * content again under a key of its own, whatever its revision.
 */
export const artifactContentKey = (
  ref: PrLocated | string,
  key: string,
  fingerprint: string,
  incarnation: string | null,
) =>
  accountKey([
    ...artifactsPrefix(ref),
    "content",
    key,
    fingerprint,
    incarnation ?? "none",
  ] as const);
/** A search of `versions` for `spec`, under the binding incarnation `incarnation` (null: none). */
export const artifactSearchKey = (
  ref: PrLocated | string,
  incarnation: string | null,
  versions: ArtifactSearchBody["versions"],
  spec: SearchQuerySpec,
) =>
  accountKey([
    ...artifactsPrefix(ref),
    "search",
    incarnation ?? "none",
    versions.map(({ key, fingerprint }) => [key, fingerprint] as const),
    querySpecKey(spec),
  ] as const);
export const artifactsDisabledKey = () => ["pr", "none", "artifacts"] as const;

export const commitChecksKey = (ref: PrLocated | string, snapshotId: string) =>
  accountKey([
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "commit-checks",
    snapshotId,
  ] as const);
export const commitChecksPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "commit-checks", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "commit-checks"] as const);

/** The tabs an `activityKey` names, as one parameter; null for any other key. */
export const keyActivityPrs = (queryKey: readonly unknown[]): string | null => {
  const candidate = keyArea(queryKey) === "activity" ? queryKey[3] : undefined;
  return typeof candidate === "string" ? candidate : null;
};

export const mergeBoxKey = (ref: PrLocated | string) =>
  accountKey(["pr", typeof ref === "string" ? ref : prKey(ref), "merge", "box"] as const);
export const mergeBoxPrefix = (ref: PrLocated | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "merge", "box"] as const;

export const mergeOperationsKey = (pr: PrLocated | string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "merge", "operations"] as const;
export const mergeOperationsPrefix = (pr: PrLocated | string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "merge", "operations"] as const;

export const checkAnnotationsKey = (
  ref: PrLocated | string,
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
export const checkAnnotationsPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "annotations", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "annotations"] as const);

export const dependencyChangesPrefix = (ref: PrLocated | string, snapshotId?: string) =>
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
  ref: PrLocated | string,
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

/**
 * One dependency's package facts as `pr` is answered them: per change, since a change's provider
 * may answer them from its own source (the demo's recorded sample), never shared with another's.
 */
export const dependencyInsightKey = (
  pr: PrLocated | string,
  lookup: NonNullable<DependencyChangeItem["lookup"]>,
  previousLookup?: DependencyChangeItem["previousLookup"],
) =>
  accountKey([
    "pr",
    prKey(pr),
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
export const dependencyInsightPrefix = (pr: PrLocated | string) =>
  ["pr", prKey(pr), "dependencies", "insight"] as const;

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
  pr: PrLocated | null | undefined,
  items: readonly DependencyChangeItem[],
) =>
  accountKey([
    "pr",
    pr ? prKey(pr) : "none",
    "dependencies",
    "screens",
    items.map((item) => serializeDependencyScreenLookup(item.lookup, item.previousLookup)),
  ] as const);
export const dependencyScreensPrefix = (pr: PrLocated | string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "dependencies", "screens"] as const;

export const rangeViewKey = (
  ref: PrLocated | string,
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

export const rangeViewsKey = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "range", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "range"] as const);
export const rangePrefix = rangeViewsKey;

export const activityKey = (tabs: readonly (PrLocated | string)[]) =>
  hostsKey(
    "activity",
    tabs
      .map((t) => (typeof t === "string" ? t : prKey(t)))
      .toSorted()
      .join(","),
  );

/** The titles of the PRs `requested` names (`identityRequestParam`). */
export const identityQueryKey = (requested: string) => hostsKey("identity", "prs", requested);
/** Which of the references `requested` names are PRs of `host`, whose text they are from. */
export const referencesKey = (host: string, requested: string) =>
  hostsKey("identity", "refs", host, requested);
/** Every title and reference, as the accounts are now. */
export const identityPrefix = () => hostsKey("identity");

/** Every server and its accounts, as `lib/hostRevisions.ts` holds them. */
export const heldHostsKey = ["global", "hosts"] as const;

export const movesKey = (
  ref: PrLocated | string,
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
  scope: ReadScope,
  repoPath: string,
  oid: string,
  parent = "first",
  ws: WhitespaceMode = "shown",
) => [...scopedRepoPrefix(scope, repoPath), "moves", oid, parent, ws ?? "shown"] as const;
export const repoMovesPrefix = (scope: ReadScope, repoPath: string, oid?: string) =>
  oid !== undefined
    ? ([...scopedRepoPrefix(scope, repoPath), "moves", oid] as const)
    : ([...scopedRepoPrefix(scope, repoPath), "moves"] as const);

export const movesPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "moves", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "moves"] as const);

export const moveComparisonKey = (
  ref: PrLocated | string,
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
  scope: ReadScope,
  repoPath: string,
  oid: string,
  id: string,
  base: string,
  head: string,
  parent = "first",
  ws: WhitespaceMode = "shown",
) =>
  [
    ...scopedRepoPrefix(scope, repoPath),
    "move-compare",
    oid,
    id,
    base,
    head,
    parent,
    ws ?? "shown",
  ] as const;
export const moveComparisonPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "move-compare", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "move-compare"] as const);

export const movedSinceReviewKey = (
  ref: PrLocated | string,
  snapshotId: string,
  ws: WhitespaceMode = "shown",
) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "moves-since-review", snapshotId, ws] as const;
export const movedSinceReviewPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? ([
        "pr",
        typeof ref === "string" ? ref : prKey(ref),
        "moves-since-review",
        snapshotId,
      ] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "moves-since-review"] as const);

export const movedSinceReviewComparisonKey = (
  ref: PrLocated | string,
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
  pr: PrLocated | string,
  snapshotId: string,
  scope: string,
  path: string,
  context: number,
  hideWhitespace: boolean,
) =>
  [
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "diff",
    snapshotId,
    scope,
    path,
    context,
    hideWhitespace,
  ] as const;
export const diffKeyPath = (key: ReturnType<typeof diffKey>): string => key[5];
/** What the reader set that a diff was asked with. */
export interface DiffSettings {
  readonly context: number;
  readonly hideWhitespace: boolean;
}
export const diffSettingsOf = (key: ReturnType<typeof diffKey>): DiffSettings => ({
  context: key[6],
  hideWhitespace: key[7],
});
/**
 * `diffKeyPath` for a key read back from the cache (typed `QueryKey`): the path of a `diffKey`,
 * or null for any other key under `diffPrefix` (a `diffBulkKey` is one longer).
 */
export const diffPathOfKey = (key: readonly unknown[]): string | null => {
  const path = key[5];
  return key.length === 8 && key[2] === "diff" && typeof path === "string" ? path : null;
};
/** A `diffKey`'s scope, read back from the cache; null for any other key under `diffPrefix`. */
export const diffScopeOfKey = (key: readonly unknown[]): string | null => {
  const scope = key[4];
  return key.length === 8 && key[2] === "diff" && typeof scope === "string" ? scope : null;
};
export const diffPrefix = (pr: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "diff", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "diff"] as const);
export const diffBulkPrefix = (pr: PrLocated | string, snapshotId: string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "diff", snapshotId, "bulk"] as const;
export const diffBulkKey = (
  pr: PrLocated | string,
  snapshotId: string,
  scope: string,
  paths: readonly string[],
  context: number,
  hideWhitespace: boolean,
) =>
  accountKey([
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "diff",
    snapshotId,
    "bulk",
    scope,
    context,
    hideWhitespace,
    paths,
  ] as const);
export const diffBulkKeyPaths = (
  queryKey: readonly unknown[],
  scope: string,
  context: number,
  hideWhitespace: boolean,
): readonly string[] | null => {
  if (
    queryKey[4] !== "bulk" ||
    queryKey[5] !== scope ||
    queryKey[6] !== context ||
    queryKey[7] !== hideWhitespace ||
    !Array.isArray(queryKey[8]) ||
    accountOfKey(queryKey) !== revisionOfKey(queryKey)
  )
    return null;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- diffBulkKey stores readonly string[] at index 8
  return queryKey[8] as readonly string[];
};

export const shapeKey = (
  pr: PrLocated | string,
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
export const shapePrefix = (pr: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "shape", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "shape"] as const);

/** `lines` is what the request names, null for the whole file; `revision` is the review's. */
export const sameEditsKey = (
  pr: PrLocated | string,
  snapshotId: string,
  scope: string,
  path: string,
  lines: string | null,
  mode: WhitespaceMode,
  resolution: string,
  revision: number,
) =>
  [
    "pr",
    prKey(pr),
    "same-edits",
    snapshotId,
    scope,
    path,
    lines,
    mode,
    resolution,
    revision,
  ] as const;

export const bulkDiffKey = (
  pr: PrLocated | string,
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
export const bulkDiffPrefix = (pr: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "diff-bulk", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "diff-bulk"] as const);

export const excerptKey = (ref: PrLocated | string, snapshotId: string, path: string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "excerpt", snapshotId, path] as const;
export const excerptPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "excerpt", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "excerpt"] as const);

export const lineMapKey = (
  ref: PrLocated | string,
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

export const lineMapPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "linemap", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "linemap"] as const);

export const blobLinesKey = (
  ref: PrLocated | string,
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
  scope: ReadScope,
  repoPath: string,
  rev: string,
  path: string,
  from: number,
  to: number,
) => [...scopedRepoPrefix(scope, repoPath), "lines", rev, path, from, to] as const;

export const blobLinesPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "lines", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "lines"] as const);

/** The clone of `repoPath` on the server `scope` reads: two may each have a repo of that name. */
export const cloneKey = (scope: GlobalReadScope, repoPath: string) =>
  [...repoKeyPrefix(globalReadHost(scope), repoPath), "clone"] as const;

export const lineHistoryStepKey = (
  pr: PrLocated | string,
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
  scope: ReadScope,
  repoPath: string,
  walkId: string,
  deep: boolean,
  index: number,
  oid: string,
) =>
  [...scopedRepoPrefix(scope, repoPath), "lineHistory", "step", walkId, deep, index, oid] as const;

export interface LineHistoryKeyOptions {
  deep: boolean;
  ws: boolean | "hide" | "show";
  ignored: boolean | "collapse" | "show";
}

export const lineHistoryBase = (
  ref: PrLocated | string,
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
  scope: ReadScope,
  repoPath: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
) =>
  [
    ...scopedRepoPrefix(scope, repoPath),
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
  ref: PrLocated | string,
  snapshotId: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
  from: number,
  walk: string | null | undefined,
) => [...lineHistoryBase(ref, snapshotId, start, options), from, walk ?? "new"] as const;

export const repoLineHistoryPageKey = (
  scope: ReadScope,
  repoPath: string,
  start: LineHistoryStart,
  options: LineHistoryKeyOptions,
  from: number,
  walk: string | null | undefined,
) => [...repoLineHistoryBase(scope, repoPath, start, options), from, walk ?? "new"] as const;

export const lineHistoryPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "lineHistory", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "lineHistory"] as const);

export const fileBlameKey = (
  pr: PrLocated | string,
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
  scope: ReadScope,
  repoPath: string,
  path: string,
  rev: string,
  ignoreRevs = true,
) =>
  [
    ...scopedRepoPrefix(scope, repoPath),
    "blame",
    path,
    rev,
    ignoreRevs ? "ignore" : "plain",
  ] as const;

export const repoFileBlamePrefix = (scope: ReadScope, repoPath: string) =>
  [...scopedRepoPrefix(scope, repoPath), "blame"] as const;

export const fileBlamePrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "blame", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "blame"] as const);

export const lineBeforeKey = (ask: LineBeforeAsk) =>
  [
    ...scopedRepoPrefix(ask.scope, ask.repoPath),
    "lineBefore",
    ask.rev,
    ask.path,
    ask.line,
    ask.history,
  ] as const;

export const blobKey = (ref: PrLocated | string, snapshotId: string, path: string, rev: string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "blob", snapshotId, path, rev] as const;

export const rawKey = (ref: PrLocated | string, snapshotId: string, path: string, rev: string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "raw", snapshotId, path, rev] as const;

export const patchKey = (
  ref: PrLocated | string,
  snapshotId: string,
  scope: string,
  path: string,
) => ["pr", typeof ref === "string" ? ref : prKey(ref), "patch", snapshotId, scope, path] as const;

export const symbolsKey = (
  ref: PrLocated | string,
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
  scope: ReadScope,
  repoPath: string,
  oid: string,
  path: string,
  ws: WhitespaceMode = "shown",
  parent = "first",
) => [...scopedRepoPrefix(scope, repoPath), "symbols", oid, path, ws ?? "shown", parent] as const;
export const repoSymbolsPrefix = (
  scope: ReadScope,
  repoPath: string,
  oid?: string,
  path?: string,
) =>
  oid !== undefined
    ? path !== undefined
      ? ([...scopedRepoPrefix(scope, repoPath), "symbols", oid, path] as const)
      : ([...scopedRepoPrefix(scope, repoPath), "symbols", oid] as const)
    : ([...scopedRepoPrefix(scope, repoPath), "symbols"] as const);

export const symbolsPrefix = (
  ref: PrLocated | string,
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

export const repoBlobKey = (scope: ReadScope, repoPath: string, path: string, rev: string) =>
  [...scopedRepoPrefix(scope, repoPath), "blob", path, rev] as const;

export const blobPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "blob", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "blob"] as const);

export const nextCommitKey = (pr: PrLocated | string, snapshotId: string, oid: string) =>
  ["pr", typeof pr === "string" ? pr : prKey(pr), "nextCommit", snapshotId, oid] as const;

export const repoNextCommitKey = (scope: ReadScope, repoPath: string, oid: string) =>
  [...scopedRepoPrefix(scope, repoPath), "nextCommit", oid] as const;

export const commitDetailKey = (
  pr: PrLocated | string,
  snapshotId: string,
  oid: string,
  parent = "first",
) => ["pr", typeof pr === "string" ? pr : prKey(pr), "commit", snapshotId, oid, parent] as const;

export const repoCommitDetailKey = (
  scope: ReadScope,
  repoPath: string,
  oid: string,
  parent = "first",
) => [...scopedRepoPrefix(scope, repoPath), "commit", oid, parent] as const;

export const commitDiffKey = (
  pr: PrLocated | string,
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
  scope: ReadScope,
  repoPath: string,
  oid: string,
  path: string | undefined,
  hideWhitespace: boolean | undefined,
  parent = "first",
  context?: number,
) =>
  context !== undefined && context !== 3
    ? ([
        ...scopedRepoPrefix(scope, repoPath),
        "commitDiff",
        oid,
        path ?? "",
        hideWhitespace ?? false,
        parent,
        context,
      ] as const)
    : ([
        ...scopedRepoPrefix(scope, repoPath),
        "commitDiff",
        oid,
        path ?? "",
        hideWhitespace ?? false,
        parent,
      ] as const);

export const historyKey = (
  ref: PrLocated | string,
  snapshotId: string,
  path: string,
  rev: string,
) => ["pr", typeof ref === "string" ? ref : prKey(ref), "history", snapshotId, path, rev] as const;

export const repoHistoryKey = (scope: ReadScope, repoPath: string, path: string, rev: string) =>
  [...scopedRepoPrefix(scope, repoPath), "history", path, rev] as const;

export const historyPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "history", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "history"] as const);

export const searchKey = (ref: PrLocated | string, snapshotId: string, p: SearchParams) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "search",
    snapshotId,
    querySpecKey(p.query),
    p.mode,
    p.mode === "context" ? p.ctx : null,
    p.scope,
    p.include,
    p.exclude,
    p.mode === "repo" ? null : p.hideWhitespace,
  ] as const;

export const searchPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "search", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "search"] as const);

export const definitionKey = (ref: PrLocated | string, snapshotId: string, p: DefinitionParams) =>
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

/** The key of a block of lines' definitions: `definitionKey` with "block" and its first line. */
export const definitionsKey = (ref: PrLocated | string, snapshotId: string, p: DefinitionsParams) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "definition",
    snapshotId,
    canonicalScope(p.scope),
    "block",
    p.commit,
    p.side ?? "RIGHT",
    p.path,
    p.from,
  ] as const;

/** The parent a repository route is asked with: "" for the first parent. */
export const repoParentParam = (parent: string | undefined): string =>
  parent && parent !== "first" ? parent : "";

export const repoSearchKey = (
  scope: ReadScope,
  repoPath: string,
  rev: string,
  parent: string,
  p: SearchParams,
) =>
  [
    ...scopedRepoPrefix(scope, repoPath),
    "search",
    rev,
    repoParentParam(parent),
    querySpecKey(p.query),
    p.mode,
    p.mode === "context" ? p.ctx : null,
    p.include,
    p.exclude,
    p.mode === "repo" ? null : p.hideWhitespace,
  ] as const;

export const repoDefinitionKey = (scope: ReadScope, repoPath: string, p: DefinitionParams) =>
  [
    ...scopedRepoPrefix(scope, repoPath),
    "definition",
    p.commit,
    p.side ?? "RIGHT",
    p.path,
    p.line,
    p.column,
    p.diffOid ?? "",
    repoParentParam(p.parent),
  ] as const;

export const repoDefinitionsKey = (scope: ReadScope, repoPath: string, p: DefinitionsParams) =>
  [
    ...scopedRepoPrefix(scope, repoPath),
    "definition",
    "block",
    p.commit,
    p.side ?? "RIGHT",
    p.path,
    p.from,
    p.diffOid ?? "",
    repoParentParam(p.parent),
  ] as const;

export const definitionPrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "definition", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "definition"] as const);

const serializeReturnContext = (r: RabbitHoleReturnContext): string =>
  [
    r.path,
    r.line,
    r.column,
    r.calleeName,
    r.callLine ?? "",
    r.callColumn ?? "",
    r.outerSymbol ?? "",
  ].join(":");

const serializeReturnStack = (
  stack: readonly RabbitHoleReturnContext[] | undefined,
): string | null =>
  stack && stack.length > 0 ? stack.map(serializeReturnContext).join("|") : null;

export const rabbitHoleKey = (
  ref: PrLocated | string,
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
    p.elementCarrier ?? false,
    p.transferLabel ?? null,
    p.returnTo ? serializeReturnContext(p.returnTo) : null,
    serializeReturnStack(p.returnStack),
    p.maxCallsiteFiles ?? null,
    p.maxCandidates ?? null,
    p.deepBelow ?? false,
    p.direction ?? "down",
    p.includeBelow ?? true,
  ] as const;

export const repoRabbitHoleKey = (scope: ReadScope, repoPath: string, p: RabbitHoleQueryParams) =>
  [
    ...scopedRepoPrefix(scope, repoPath),
    "rabbit-hole",
    p.commit,
    p.side ?? "RIGHT",
    p.path,
    p.line,
    p.column,
    p.paramIndex ?? null,
    p.memberName ?? null,
    p.elementCarrier ?? false,
    p.transferLabel ?? null,
    p.returnTo ? serializeReturnContext(p.returnTo) : null,
    serializeReturnStack(p.returnStack),
    p.diffOid ?? "",
    repoParentParam(p.parent),
    p.maxCallsiteFiles ?? null,
    p.maxCandidates ?? null,
    p.deepBelow ?? false,
    p.direction ?? "down",
    p.includeBelow ?? true,
  ] as const;

export const rabbitHolePrefix = (ref: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof ref === "string" ? ref : prKey(ref), "rabbit-hole", snapshotId] as const)
    : (["pr", typeof ref === "string" ? ref : prKey(ref), "rabbit-hole"] as const);

export const mentionableKey = (ref: PrLocated | string, query: string, revision?: KnownRevision) =>
  accountKey(
    ["pr", typeof ref === "string" ? ref : prKey(ref), "mentionable", query] as const,
    revision,
  );
export const mentionablePrefix = (ref: PrLocated | string) =>
  ["pr", typeof ref === "string" ? ref : prKey(ref), "mentionable"] as const;

export const userProfileKey = (scope: ReadScope, login: string, revision?: KnownRevision) =>
  scope.kind === "pr"
    ? accountKey(["pr", prKey(scope.pr), "user-profile", login.toLowerCase()] as const, revision)
    : hostKey(globalReadHost(scope), "user-profile", login.toLowerCase());

/** The dispositions of images on a surface that reads for no change (`globalAssetUrlsQuery`). */
export const globalAssetUrlsKey = (urls: readonly string[]) =>
  ["global", "asset-urls", urls] as const;

export const assetUrlsKey = (
  ref: PrLocated | string,
  incarnation: string,
  source: ContentSource,
  urls: readonly string[],
) =>
  [
    "pr",
    typeof ref === "string" ? ref : prKey(ref),
    "asset-urls",
    incarnation,
    source,
    urls,
  ] as const;

/** How text naming a PR is resolved: as a locator, or as text pasted into the finder. */
export type Resolution = "locator" | "pasted";
/**
 * The PR text names (`POST /api/prs/resolve`), keyed by how it is resolved (`Resolution`) and the
 * text as given: the same text resolved both ways is two reads, each under its own network policy.
 * Text that depends on the finder's chip is another read under each.
 */
export const resolvePrKey = (as: Resolution, text: string, { scope }: TypedUnder = {}) =>
  ["global", "resolve-pr", as, text, ...(scope === undefined ? [] : [scope])] as const;
/** The scope a remembered chip stands for (`POST /api/scopes/resolve`), by what was stored. */
export const savedScopeKey = (saved: string) => ["global", "saved-scope", saved] as const;
export const launchKey = ["global", "launch"] as const;

export const ghAccountsKey = (host: string) => hostKey(host, "gh-accounts");

export const recentPrsKey = () => hostsKey("recent-prs");

export const prSearchKey = (scope: string, query: string) => hostsKey("pr-search", scope, query);
/** Every search of the finder, as the accounts are now. */
export const prSearchPrefix = () => hostsKey("pr-search");

export const browseKey = (params: BrowseParams) =>
  accountsKey(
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
  );
/** Every list of pull requests, as the accounts are now. */
export const browsePrefix = () => accountsKey("browse");

/** Who answers AI questions, and the settings that say so: this machine's, whatever the account. */
export const aiProviderKey = () => ["global", "ai", "provider"] as const;
export const aiSettingsKey = () => ["global", "ai", "settings"] as const;
/** What there is to choose for a provider, as the command that starts it now tells. */
export const aiOptionsOfKey = (provider: AiProviderId, command: string | null) =>
  ["global", "ai", "options", provider, command] as const;
/** The same, with the efforts of `model`. */
export const aiOptionsKey = (
  provider: AiProviderId,
  command: string | null,
  model: string | null,
) => [...aiOptionsOfKey(provider, command), model] as const;
/** The mutations that change those settings, which no account's reset ends. */
export const aiSettingsWriteKey = () => [...aiSettingsKey(), "write"] as const;
export const isAiSettingsWriteKey = (key: readonly unknown[] | undefined): boolean =>
  key !== undefined && isArea(key, "ai") && key[2] === "settings";

/** Everything of a PR's AI conversations in one binding of it, which they never outlive. */
const aiPrefix = (ref: PrLocated | string, incarnation: string | null) =>
  ["pr", prKey(ref), "ai", incarnation ?? "none"] as const;
/** The prefix of the turns followed in the conversation `key` is about; null for any other key. */
export const aiTurnsOfKey = (key: readonly unknown[]): readonly unknown[] | null =>
  key[2] === "ai" && key[4] === "conversation" ? [...key.slice(0, 6), "turn"] : null;
/**
 * Those that read a change's conversations: which there are, one of them, a turn of it, or the
 * walkthrough made in one.
 */
export const isAiReadKey = (key: readonly unknown[]): boolean =>
  isArea(key, "ai") &&
  keyPr(key) !== null &&
  (key[4] === "list" || key[4] === "walkthrough" || aiTurnsOfKey(key) !== null);
export const aiConversationsKey = (ref: PrLocated | string, incarnation: string | null) =>
  accountKey([...aiPrefix(ref, incarnation), "list"] as const);
export const aiConversationKey = (ref: PrLocated, incarnation: string | null, id: string) =>
  accountKey([...aiPrefix(ref, incarnation), "conversation", id] as const);
export const aiTurnKey = (ref: PrLocated, incarnation: string | null, id: string, turn: string) =>
  accountKey([...aiPrefix(ref, incarnation), "conversation", id, "turn", turn] as const);
/**
 * Where lines of other versions are in the view `resolution` of snapshot `snapshotId`: `asked` is
 * the whole request. One snapshot can come to show another version of the same scope.
 */
export const aiPlacesKey = (
  ref: PrLocated,
  incarnation: string | null,
  snapshotId: string,
  resolution: string,
  asked: AiPlacesBody,
) => accountKey([...aiPrefix(ref, incarnation), "places", snapshotId, resolution, asked] as const);
/**
 * Whether `key` is of what is found in the views of the change `ref`, whoever reads it: places, or
 * a walkthrough.
 */
export const isAiViewKeyOf = (ref: PrLocated, key: readonly unknown[]): boolean =>
  isArea(key, "ai") &&
  keyPr(key) === prKey(ref) &&
  (key[4] === "places" || key[4] === "walkthrough");
export const isAiWalkthroughKeyOf = (ref: PrLocated, key: readonly unknown[]): boolean =>
  isAiViewKeyOf(ref, key) && key[4] === "walkthrough";
/**
 * The walkthrough of what `scope` shows; which lines it shows depends on `ws`. The one of the
 * conversation `of`, or without it the one the server picks.
 */
export const aiWalkthroughKey = (
  ref: PrLocated,
  incarnation: string | null,
  snapshotId: string,
  scope: string,
  ws: "shown" | "hidden",
  of: string | null = null,
) => accountKey([...aiPrefix(ref, incarnation), "walkthrough", snapshotId, scope, ws, of] as const);
/** Whether two walkthroughs are what one reader has of one scope, at any snapshot, `ws` and `of`. */
export const isSameAiWalkthrough = (
  a: readonly unknown[],
  b: ReturnType<typeof aiWalkthroughKey>,
): a is ReturnType<typeof aiWalkthroughKey> =>
  a.length === b.length &&
  b.every((part, at) => at === 5 || at === 7 || at === 8 || a[at] === part);
/** The whitespace setting a walkthrough was asked for with. */
export const modeOfAiWalkthrough = (key: ReturnType<typeof aiWalkthroughKey>) => key[7];
export const aiStartKey = (ref: PrLocated, incarnation: string | null) =>
  accountKey([...aiPrefix(ref, incarnation), "start"] as const);
export const aiReplyKey = (ref: PrLocated, incarnation: string | null, id: string) =>
  accountKey([...aiPrefix(ref, incarnation), "conversation", id, "reply"] as const);

export const storageKey = ["global", "storage"] as const;
/**
 * One report for purr, which carries the signed-in usernames of every server. It goes by the default
 * accounts; a write of any account reads it again (`useAuthMutation`).
 */
export const usageKey = () => hostsKey("usage");
export const storagePrefix = ["global", "storage"] as const;

export const highlightKey = (pr: PrLocated | string, blob: string, rev: string, path: string) =>
  ["global", "highlight", typeof pr === "string" ? pr : prKey(pr), blob, rev, path] as const;
export const highlightPrefix = ["global", "highlight"] as const;
/** One request over many sides, which is under the default account of the change's own server. */
export const highlightBulkKey = (
  pr: PrLocated | string,
  sides: readonly { rev: string; path: string }[],
) => {
  const host = hostOfPr(prKey(pr));
  return [
    "global",
    "highlight",
    prKey(pr),
    "bulk",
    sides.map((side) => `${side.rev}:${side.path}`),
    accountSegment(host === null ? null : defaultRevisionOf(host)),
  ] as const;
};
export const repoHighlightKey = (
  scope: ReadScope,
  repoPath: string,
  blob: string,
  rev: string,
  path: string,
) => [...scopedRepoPrefix(scope, repoPath), "highlight", blob, rev, path] as const;
export const repoHighlightPrefix = (scope: ReadScope, repoPath: string) =>
  [...scopedRepoPrefix(scope, repoPath), "highlight"] as const;
export const repoHighlightBulkKey = (
  scope: ReadScope,
  repoPath: string,
  sides: readonly { rev: string; path: string }[],
) =>
  accountKey([
    ...scopedRepoPrefix(scope, repoPath),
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
  revs?: DraftRevs;
}

export const commentAnchorKey = (
  pr: PrLocated | string,
  snapshotId: string,
  scope: string,
  head: string | null,
  base: string | null,
  anchorFile: CommentAnchorFile,
  anchorTarget: CommentAnchorTarget,
) =>
  [
    "pr",
    typeof pr === "string" ? pr : prKey(pr),
    "comment-anchor",
    snapshotId,
    scope,
    head,
    base,
    anchorFile,
    anchorTarget,
  ] as const;

export const commentAnchorPrefix = (pr: PrLocated | string, snapshotId?: string) =>
  snapshotId !== undefined
    ? (["pr", typeof pr === "string" ? pr : prKey(pr), "comment-anchor", snapshotId] as const)
    : (["pr", typeof pr === "string" ? pr : prKey(pr), "comment-anchor"] as const);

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
  ["pr", "none", "dependencies", "insight", "none", "", "", "", "", "", ""] as const;
export const rangeDisabledKey = () => ["pr", "none", "range"] as const;
export const diffDisabledKey = (
  snapshotId?: string,
  scope?: string,
  path?: string | null,
  context?: number,
  hideWhitespace?: boolean,
) =>
  snapshotId !== undefined &&
  scope !== undefined &&
  path !== undefined &&
  context !== undefined &&
  hideWhitespace !== undefined
    ? (["pr", "none", "diff", snapshotId, scope, path, context, hideWhitespace] as const)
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
export const lineBeforeDisabledKey = () => ["pr", "none", "lineBefore"] as const;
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
