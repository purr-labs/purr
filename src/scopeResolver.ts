// One resolver for every scope (design 2026-09-28 §2): the only code that
// turns a scope into its two sides. Endpoints come from the parent map, left
// sides from the one (X, Y) pair cache in prRelative.ts; a since scope is a
// thin record on top (R's availability, status, the pruned-R recovery). The
// head scope and a one-parent commit resolve synchronously and are never
// cached. The server is the only owner (AGENTS.md §5).

import type { ScopeBaseline, ScopeBaselineReason, SinceStatus } from "@purr/api-types";
import { formatScope, parseScope, type Scope } from "@purr/scope";

import * as connectivity from "./connectivity.ts";
import { advanceHistoryGeneration } from "./historyGeneration.ts";
import { createHash } from "node:crypto";
import { publishOn, type Ledger } from "./ledger.ts";
import type { Account, Lease } from "./account/account.ts";
import type { LocalSource } from "./providers/operations.ts";
import { captureCurrency, maybeOwnerOf, type CacheOwner, type DisposerScope } from "./cache.ts";

import * as git from "./git.ts";
import {
  knownParentEntry,
  parentEntryOf,
  parentMapIsCurrent,
  type ParentEntry,
} from "./parentMap.ts";
import {
  defaultPrRelativeDeps,
  dropPrRelative,
  ensurePrRelative,
  putPrRelative,
  computePrRelativeResolution,
  type PrRelativeResolution,
  type PrRelativeSession,
} from "./prRelative.ts";
import { parseSinceScope, resolveSince } from "./range.ts";
import { BadRequest, requireCommit, requireRange } from "./scope.ts";

export interface ScopeSession extends PrRelativeSession {
  head: string;
  pr: { commits: readonly { oid: string }[] };
  reviewCommits?: readonly string[];
  ledger?: Ledger;
  owner: CacheOwner;
  /** The account a GitHub change is served as; none for a change a local provider serves. */
  account?: Account;
  /** The provider serving the change. One that serves it with no identity fetches on its own. */
  source?: { readonly provider: "github" } | Pick<LocalSource, "provider" | "fetchCommit">;
}

/**
 * How a commit missing from the session's clone is fetched, and whether it can be now: a change
 * its own provider serves fetches from that provider, holding no identity and needing no
 * network; any other through `deps`, as the serving account, while online. `fetch` is
 * undefined when nothing fetches.
 */
const commitFetchOf = (
  session: ScopeSession,
  deps: ScopeDeps | undefined,
): { online: boolean; fetch: ((oid: string) => Promise<boolean>) | undefined } => {
  const source = session.source;
  if (source?.provider === "local") {
    return { online: true, fetch: (oid) => source.fetchCommit(session.dir, oid) };
  }
  const fetchOid = deps?.fetchOid;
  return {
    online: deps ? deps.isOnline() : connectivity.isOnline(),
    fetch: fetchOid && ((oid) => fetchOid(oid, session.dir)),
  };
};

export interface ResolvedScope {
  scope: Scope;
  left: string;
  right: string;
  baseline: ScopeBaseline;
  reason?: ScopeBaselineReason;
  status?: SinceStatus;
  reviewed?: string;
  basePoint: string | null;
  /**
   * The commit holding every left-side file's blob, when one commit does: an
   * exact resolution whose left is a commit. Null otherwise (a root commit's
   * empty tree, a replayed tree), where `leftCommits` names each file's.
   */
  leftCommit: string | null;
  /** Left path (`oldPath`) → the commit holding exactly that file's left-side blob. */
  leftCommits: ReadonlyMap<string, string>;
  paths: ReadonlySet<string>;
  /** Paths whose replay conflicted and resolved to the left side (design 2026-10-01). */
  conflicted: ReadonlySet<string>;
}

/**
 * The commit holding `file`'s left-side blob in `r`, for blame and
 * commit-anchored comments to resolve against; undefined when none does (an
 * added file, a root commit's empty tree, a replayed tree's blob). The one
 * answer to it: views send it per file, and clients never infer it.
 */
export const leftCommitOf = (
  r: ResolvedScope,
  file: { status: string; path: string; oldPath: string | null },
): string | undefined => {
  if (file.status === "added") return undefined;
  return r.leftCommits.get(file.oldPath ?? file.path) ?? r.leftCommit ?? undefined;
};

/** Whether `path` is a conflicted path of `r`, or lies under one (a directory's side of a collision). */
export const underConflict = (r: { conflicted: ReadonlySet<string> }, path: string): boolean => {
  if (r.conflicted.has(path)) return true;
  for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) {
    if (r.conflicted.has(path.slice(0, at))) return true;
  }
  return false;
};

/** Whether `file`'s replay in `r` conflicted (either of its paths): its view and diff label it. */
export const replayConflictOf = (
  r: ResolvedScope,
  file: { path: string; oldPath: string | null },
): boolean =>
  r.conflicted.size > 0 &&
  (underConflict(r, file.path) || (file.oldPath !== null && underConflict(r, file.oldPath)));

/**
 * A resolved scope's identity (design 2026-09-29 §0): an opaque token of its
 * two sides, baseline and reason. Clients compare tokens with `===` to learn
 * whether a view moved; what counts as a move is decided here only.
 */
export const resolutionOf = (r: ResolvedScope): string =>
  createHash("sha1")
    .update(`${r.left}\u0000${r.right}\u0000${r.baseline}\u0000${r.reason ?? ""}`)
    .digest("hex")
    .slice(0, 16);

export interface ScopeDeps {
  mergeTree: typeof git.mergeTreeWriteTree;
  fetchOid: (oid: string, dir: string) => Promise<boolean>;
  isOnline: () => boolean;
  /** The clock for `FETCH_RETRY_MS`; `Date.now` when absent. */
  now?: () => number;
  reviewCommits?: readonly string[];
  /** The account a GitHub change is resolved as; none for a change a local provider serves. */
  account?: Account;
  scope: DisposerScope;
  resolver?: ScopeResolver;
}

export const createScopeDeps = (options: {
  connectivity?: connectivity.Connectivity;
  /** None for a change a local provider serves: it fetches through its provider, never here. */
  account?: Account;
  scope: DisposerScope;
  resolver?: ScopeResolver;
}): ScopeDeps => {
  const resolver =
    options.resolver ??
    createScopeResolver({
      account: options.account,
      scope: options.scope,
    });
  return {
    mergeTree: defaultPrRelativeDeps.mergeTree,
    fetchOid: async (oid: string, dir: string) => {
      const account = options.account;
      if (!account) return false;
      let lease: Lease | null = null;
      try {
        lease = await account.lease();
      } catch {
        lease = null;
      }
      return git.fetchOid(oid, dir, {
        account,
        lease,
        scope: options.scope,
      });
    },
    isOnline: options.connectivity ? options.connectivity.isOnline : connectivity.isOnline,
    account: options.account,
    scope: options.scope,
    resolver,
  };
};

const createUncachedScopeResolver = (): ScopeResolver => ({
  get resetEpoch() {
    return 0;
  },
  get epoch() {
    return 0;
  },
  get entries() {
    return new WeakMap<ScopeSession, Map<string, Entry>>();
  },
  entriesOf(_session: ScopeSession): Map<string, Entry> {
    return new Map();
  },
  reset(): void {},
  dispose(): void {},
  isDisposed(): boolean {
    return false;
  },
});

/**
 * A since R that couldn't be loaded: the scope falls back to the whole PR,
 * so every left side is the base's own blob.
 */
export const unavailableSince = async (
  session: ScopeSession,
  reviewed: string,
  reason: ScopeBaselineReason,
) => {
  const changed = await git.filesInRange(session.base, session.head, session.dir);
  const status: SinceStatus = reviewed === session.head ? "at-head" : "changes";
  return {
    reviewed,
    from: session.base,
    baseline: "unavailable" as const,
    reason,
    status,
    leftCommits: new Map(
      changed
        .filter((file) => file.status !== "added")
        .map((file) => [file.oldPath, session.base] as const),
    ),
    paths: new Set(changed.flatMap((file) => [file.path, file.oldPath])),
  };
};

/**
 * One re-fetch of a since R that went missing under a readable left. Offline
 * or on a depth-limited clone it isn't tried; `offline` says which, so a
 * degraded result knows whether it may come due again.
 */
export const recoverReviewed = async (
  session: ScopeSession,
  reviewed: string,
  deps?: ScopeDeps,
): Promise<{ fetched: boolean; offline: boolean }> => {
  const resolver = resolverOf(session, deps);
  const currency = captureCurrency(resolver);
  const stillCurrent = (): boolean => currency.check();

  if (await git.depthLimited(session.dir)) return { fetched: false, offline: false };
  if (!stillCurrent()) return { fetched: false, offline: false };
  const fetcher = commitFetchOf(session, deps);
  if (!fetcher.online) return { fetched: false, offline: true };

  const fetched = fetcher.fetch ? await fetcher.fetch(reviewed) : false;
  if (!stillCurrent()) return { fetched: false, offline: false };

  if (fetched) {
    await publishOn(
      session,
      () => {
        if (!stillCurrent()) return;
        advanceHistoryGeneration(session);
      },
      { stillCurrent },
    );
  }
  return { fetched, offline: false };
};

/** A cached scope was read before it was ensured — a server bug, never user input. */
export class ScopeNotResolvedError extends Error {
  constructor(scope: Scope) {
    super(`scope ${formatScope(scope)} was not resolved before use`);
  }
}

/**
 * A cached result's state (design 2026-09-29 §2). Exactly one holds at a
 * time, and only the transition functions below assign it.
 * - `pending`: a computation with nothing servable (awaited by readers).
 * - `settled`: final for the session (an `unavailable` one may come due).
 * - `provisional`: reason `shallow`, re-resolved when history completes.
 * - `retrying`: a retry or R recovery is running; `previous` is served.
 * - `degraded`: R is gone after a re-fetch attempt; the baseline stands.
 */
export type EntryState =
  | { kind: "pending"; promise: Promise<ResolvedScope> }
  | ({ kind: "settled"; value: ResolvedScope } & Stamp)
  | ({ kind: "provisional"; value: ResolvedScope } & Stamp)
  | { kind: "retrying"; previous: ResolvedScope; promise: Promise<ResolvedScope> }
  | ({ kind: "degraded"; value: ResolvedScope; offline: boolean } & Stamp);

/**
 * When a result landed, and under which account generation. Entries survive
 * account changes; only a failure to fetch from GitHub depends on the
 * account, so `isDue` retries those once the account has changed.
 */
interface Stamp {
  at: number;
  gen?: number;
}

interface Entry {
  scope: Scope;
  x: string;
  y: string;
  state: EntryState;
}

/** How long a since R that GitHub wouldn't serve stays failed before one more fetch. */
export const FETCH_RETRY_MS = 5 * 60 * 1000;

const nowOf = (deps?: ScopeDeps): number => (deps?.now ?? Date.now)();

const stampOf = (deps?: ScopeDeps): Stamp => ({
  at: nowOf(deps),
  gen: deps?.account?.generation(),
});

/** Whether the account changed since a result landed. */
const accountChangedSince = (state: Stamp, deps?: ScopeDeps): boolean =>
  state.gen !== undefined && deps?.account !== undefined && deps.account.generation() !== state.gen;

/** What readers get from an entry: nothing while `pending`. */
const valueOf = (entry: Entry): ResolvedScope | undefined => {
  switch (entry.state.kind) {
    case "pending":
      return undefined;
    case "retrying":
      return entry.state.previous;
    default:
      return entry.state.value;
  }
};

const promiseOf = (entry: Entry): Promise<ResolvedScope> =>
  entry.state.kind === "pending" || entry.state.kind === "retrying"
    ? entry.state.promise
    : Promise.resolve(entry.state.value);

/** The state a computed value lands in. */
const landed = (value: ResolvedScope, stamp: Stamp): EntryState =>
  value.reason === "shallow"
    ? { kind: "provisional", value, ...stamp }
    : { kind: "settled", value, ...stamp };

/**
 * Whether an entry is due to be resolved again: an `unavailable` result once
 * purr is back online after `offline`, or `FETCH_RETRY_MS` after a failed
 * fetch or once the account has changed (another account may reach it); a
 * `degraded` one lost while offline, once back online, or after an account
 * change. A running retry is never due.
 */
const isDue = (session: ScopeSession, entry: Entry, deps?: ScopeDeps): boolean => {
  const state = entry.state;
  // Reachable as the fetch would reach it: a change its own provider serves needs no network.
  if (!commitFetchOf(session, deps).online) return false;
  if (state.kind === "degraded") return state.offline || accountChangedSince(state, deps);
  if (state.kind !== "settled" || state.value.baseline !== "unavailable") return false;
  if (state.value.reason === "offline") return true;
  return (
    state.value.reason === "fetch" &&
    (nowOf(deps) - state.at >= FETCH_RETRY_MS || accountChangedSince(state, deps))
  );
};

export interface ScopeResolver {
  readonly resetEpoch: number;
  readonly epoch: number;
  readonly entries: WeakMap<ScopeSession, Map<string, Entry>>;
  entriesOf(session: ScopeSession): Map<string, Entry>;
  reset(newEpoch?: number): void;
  dispose(): void;
  isDisposed(): boolean;
}

// oxlint-disable-next-line purr/no-adhoc-state -- index: scope resolvers by scope
const resolversByScope = new WeakMap<DisposerScope, Map<Account | undefined, ScopeResolver>>();

export const createScopeResolver = (options: {
  /** The account it resolves for; none for a change a local provider serves. */
  account?: Account;
  scope: DisposerScope;
}): ScopeResolver => {
  let byAccount = resolversByScope.get(options.scope);
  if (!byAccount) {
    byAccount = new Map();
    resolversByScope.set(options.scope, byAccount);
  }
  const existing = byAccount.get(options.account);
  if (existing && !existing.isDisposed()) return existing;

  let resetEpoch = 0;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: scope resolver entries
  let entries = new WeakMap<ScopeSession, Map<string, Entry>>();
  let disposed = false;

  const resolver: ScopeResolver = {
    get resetEpoch() {
      return resetEpoch;
    },
    get epoch() {
      return resetEpoch;
    },
    get entries() {
      return entries;
    },
    entriesOf(session: ScopeSession): Map<string, Entry> {
      if (disposed) return new Map();
      let map = entries.get(session);
      if (!map) {
        map = new Map();
        entries.set(session, map);
      }
      return map;
    },
    reset(): void {
      resetEpoch += 1;
      entries = new WeakMap<ScopeSession, Map<string, Entry>>();
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      resetEpoch += 1;
      entries = new WeakMap<ScopeSession, Map<string, Entry>>();
      const map = resolversByScope.get(options.scope);
      if (map && map.get(options.account) === resolver) {
        map.delete(options.account);
        if (map.size === 0) {
          resolversByScope.delete(options.scope);
        }
      }
    },
    isDisposed(): boolean {
      return disposed;
    },
  };

  // Not reset on account change: every entry is a fact about git objects,
  // keyed by its canonical commits, and is the same for any account. What a
  // viewer may ask for (membership, review commits) is checked per request
  // by `validateScope`. Clearing entries here once left reads of scopes
  // resolved at session build failing after a sign-out and sign-in.
  options.scope.add(() => {
    resolver.dispose();
  });

  byAccount.set(options.account, resolver);
  return resolver;
};

// oxlint-disable-next-line purr/no-adhoc-state -- index: scope resolvers by session
const resolversBySession = new WeakMap<ScopeSession, ScopeResolver>();

export const resolverOf = (session: ScopeSession, deps?: ScopeDeps): ScopeResolver => {
  if (deps?.resolver && !deps.resolver.isDisposed()) {
    resolversBySession.set(session, deps.resolver);
    return deps.resolver;
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- lookup optional scopeDeps on session holder
  const sessionHolder = session as unknown as {
    scopeDeps?: ScopeDeps;
    deps?: { scopeDeps?: ScopeDeps };
  };
  const explicitResolver =
    sessionHolder.scopeDeps?.resolver ?? sessionHolder.deps?.scopeDeps?.resolver;
  if (explicitResolver && !explicitResolver.isDisposed()) {
    resolversBySession.set(session, explicitResolver);
    return explicitResolver;
  }
  const owner = maybeOwnerOf(session);
  if (owner) {
    const resolver = createScopeResolver(owner);
    resolversBySession.set(session, resolver);
    return resolver;
  }
  const existing = resolversBySession.get(session);
  if (existing && !existing.isDisposed()) return existing;

  return createUncachedScopeResolver();
};

/** The scopes whose results are due to be resolved again (`isDue`). */
export const dueScopes = (session: ScopeSession, deps?: ScopeDeps): Scope[] => {
  const resolver = resolverOf(session, deps);
  if (resolver.isDisposed()) return [];
  return [...(resolver.entries.get(session)?.values() ?? [])]
    .filter((entry) => isDue(session, entry, deps))
    .map((entry) => entry.scope);
};

/** Whether `scope` has a servable result that is not due to be resolved again. */
export const isSettledScope = (session: ScopeSession, scope: Scope, deps?: ScopeDeps): boolean => {
  const resolver = resolverOf(session, deps);
  if (resolver.isDisposed()) return false;
  const entry = resolver.entries.get(session)?.get(formatScope(scope));
  return entry !== undefined && valueOf(entry) !== undefined && !isDue(session, entry, deps);
};

/** A scope's state, for tests and diagnostics; undefined when nothing is cached. */
export const entryStateOf = (
  session: ScopeSession,
  scope: Scope,
  deps?: ScopeDeps,
): EntryState["kind"] | undefined => {
  const resolver = resolverOf(session, deps);
  if (resolver.isDisposed()) return undefined;
  return resolver.entries.get(session)?.get(formatScope(validateScope(session, scope, deps)))?.state
    .kind;
};

const entriesOf = (session: ScopeSession, deps?: ScopeDeps): Map<string, Entry> =>
  resolverOf(session, deps).entriesOf(session);

// oxlint-disable-next-line purr/no-adhoc-state -- constant: immutable empty map
const EMPTY_MAP: ReadonlyMap<string, string> = new Map();
// oxlint-disable-next-line purr/no-adhoc-state -- constant: immutable empty set
const EMPTY_SET: ReadonlySet<string> = new Set();

/** The scope a page wrote; a `BadRequest` for what is none. */
export const toScope = (raw: Scope | string | null | undefined): Scope => {
  if (raw === null || raw === undefined || raw === "") return { kind: "head" };
  if (typeof raw !== "string") return raw;
  const parsed = parseScope(raw);
  if (parsed) return parsed;
  const since = parseSinceScope(raw);
  if (since !== null) return { kind: "since", oid: since };
  if (raw.startsWith("since:")) throw new BadRequest("since scope must be since:<hex oid>");
  if (raw.includes(".."))
    throw new BadRequest("commit range must be two full 40-hex oids as from..to");
  throw new BadRequest("commit must name a commit of this pull request");
};

/** Membership and canonical form; an abbreviated since oid expands to R. */
export const validateScope = (session: ScopeSession, scope: Scope, deps?: ScopeDeps): Scope => {
  const commits = session.pr.commits;
  switch (scope.kind) {
    case "head":
      return scope;
    case "commit":
      return { kind: "commit", oid: requireCommit(commits, scope.oid) };
    case "range": {
      const range = requireRange(commits, scope.from, scope.to);
      return { kind: "range", from: range.from, to: range.to };
    }
    case "since": {
      const range = resolveSince(
        commits,
        session.head,
        scope.oid,
        session.base,
        deps?.reviewCommits ?? session.reviewCommits ?? [],
      );
      if (!range) {
        throw new BadRequest(
          "since must name (or uniquely abbreviate) a commit or review commit of this pull request",
        );
      }
      return { kind: "since", oid: range.from };
    }
  }
  throw new BadRequest("Invalid scope kind");
};

interface Endpoints {
  x: string;
  y: string;
  cached: boolean;
}

/** The commit whose parent entry a scope's endpoints read, if any. */
const parentOidOf = (scope: Scope): string | null =>
  scope.kind === "commit" ? scope.oid : scope.kind === "range" ? scope.from : null;

const endpointsWith = (session: ScopeSession, scope: Scope, entry?: ParentEntry): Endpoints => {
  switch (scope.kind) {
    case "head":
      return { x: session.base, y: session.head, cached: false };
    case "commit": {
      // A shallow boundary's parent is only missing: it resolves (and
      // re-resolves when history completes) like a merge, never as a root.
      const { parents, shallow } = entry ?? { parents: [], shallow: true };
      return {
        x: parents[0] ?? git.EMPTY_TREE_SHA,
        y: scope.oid,
        cached: parents.length > 1 || shallow,
      };
    }
    case "range": {
      const parents = entry?.parents ?? [];
      return { x: parents[0] ?? git.EMPTY_TREE_SHA, y: scope.to, cached: true };
    }
    case "since":
      return { x: scope.oid, y: session.head, cached: true };
  }
  throw new BadRequest("Invalid scope kind");
};

/** `endpointsOf` without waiting, when the parents it needs are already held. */
const endpointsNow = (session: ScopeSession, scope: Scope): Endpoints | null => {
  const oid = parentOidOf(scope);
  if (oid === null) return endpointsWith(session, scope);
  const entry = knownParentEntry(session, oid);
  return entry ? endpointsWith(session, scope, entry) : null;
};

/** Design 2026-09-28 §2: each scope's (X, Y), and whether it can ever replay. */
export const endpointsOf = async (session: ScopeSession, scope: Scope): Promise<Endpoints> => {
  const oid = parentOidOf(scope);
  if (oid === null) return endpointsWith(session, scope);
  return endpointsWith(session, scope, await parentEntryOf(session, oid));
};

const syncResolved = (scope: Scope, x: string, y: string): ResolvedScope => ({
  scope,
  left: x,
  right: y,
  baseline: "exact",
  basePoint: null,
  leftCommit: x === git.EMPTY_TREE_SHA ? null : x,
  leftCommits: EMPTY_MAP,
  paths: EMPTY_SET,
  conflicted: EMPTY_SET,
});

/** The head scope, resolved: base..head needs no git, so this never waits. */
export const resolvedHeadScope = (session: ScopeSession): ResolvedScope =>
  syncResolved({ kind: "head" }, session.base, session.head);

/** The projection identity of a view: its resolution token; head's over the session's resolved base and head. */
export const identityOf = async (session: ScopeSession, scope?: Scope): Promise<string> =>
  resolutionOf(scope ? await resolvedScope(session, scope) : resolvedHeadScope(session));

const fromPair = (scope: Scope, pair: PrRelativeResolution): ResolvedScope => ({
  scope,
  left: pair.left,
  right: pair.y,
  baseline: pair.baseline,
  ...(pair.reason === undefined ? {} : { reason: pair.reason }),
  basePoint: pair.basePoint,
  leftCommit: pair.left === pair.x && pair.x !== git.EMPTY_TREE_SHA ? pair.x : null,
  leftCommits: pair.leftCommits,
  paths: pair.paths,
  conflicted: pair.conflicted === undefined ? EMPTY_SET : new Set(pair.conflicted),
});

type PairOf = (x: string, y: string) => Promise<PrRelativeResolution>;

/** Since-specific steps (2026-09-24 §4): fetch a missing R, then read the pair (R, head). */
const sinceRecord = async (
  session: ScopeSession,
  scope: Scope & { kind: "since" },
  deps: ScopeDeps | undefined,
  pairOf: PairOf,
  epoch?: number,
  resolver?: ScopeResolver,
): Promise<ResolvedScope> => {
  const reviewed = scope.oid;
  const shallow = await git.depthLimited(session.dir);
  let present = await git.hasCommit(reviewed, session.dir);
  const fetcher = commitFetchOf(session, deps);
  if (!present && !shallow && fetcher.online && fetcher.fetch) {
    present = await fetcher.fetch(reviewed);
    const currency = resolver ? captureCurrency(resolver) : undefined;
    const stillCurrent = () => (currency ? currency.check() : true);
    if (present && stillCurrent()) {
      await publishOn(
        session,
        () => {
          advanceHistoryGeneration(session);
        },
        { stillCurrent },
      );
    }
  }
  if (!present) {
    const reason: ScopeBaselineReason = shallow ? "shallow" : fetcher.online ? "fetch" : "offline";
    const u = await unavailableSince(session, reviewed, reason);
    return {
      scope,
      left: u.from,
      right: session.head,
      baseline: "unavailable",
      reason,
      status: u.status,
      reviewed,
      basePoint: null,
      leftCommit: u.from,
      leftCommits: u.leftCommits,
      paths: u.paths,
      conflicted: EMPTY_SET,
    };
  }
  const pair = await pairOf(reviewed, session.head);
  const real = pair.baseline === "exact" || pair.baseline === "replayed";
  const status: SinceStatus =
    reviewed === session.head ? "at-head" : real && pair.paths.size === 0 ? "unchanged" : "changes";
  return { ...fromPair(scope, pair), status, reviewed };
};

const computeEntry = (
  session: ScopeSession,
  scope: Scope,
  x: string,
  y: string,
  deps: ScopeDeps | undefined,
  pairOf: PairOf,
  epoch?: number,
  resolver?: ScopeResolver,
): Promise<ResolvedScope> =>
  scope.kind === "since"
    ? sinceRecord(session, scope, deps, pairOf, epoch, resolver)
    : pairOf(x, y).then((pair) => fromPair(scope, pair));

const cachedPair =
  (session: ScopeSession, deps?: ScopeDeps): PairOf =>
  (x, y) =>
    ensurePrRelative(session, x, y, {
      mergeTree: deps?.mergeTree ?? defaultPrRelativeDeps.mergeTree,
    });

/**
 * `pending` for a scope with no entry: the computation runs, then lands as
 * `settled` or `provisional`; a throw removes the entry.
 */
const begin = (
  session: ScopeSession,
  map: Map<string, Entry>,
  key: string,
  scope: Scope,
  x: string,
  y: string,
  deps: ScopeDeps | undefined,
  resolver: ScopeResolver,
): Promise<ResolvedScope> => {
  const epoch = resolver.resetEpoch;
  const currency = captureCurrency(resolver);
  const stillCurrent = () => currency.check();
  // The callbacks run after `entry` is initialized: `.then` never calls back synchronously.
  const promise = computeEntry(
    session,
    scope,
    x,
    y,
    deps,
    cachedPair(session, deps),
    epoch,
    resolver,
  ).then(
    async (value) => {
      if (!stillCurrent()) return value;
      try {
        await publishOn(
          session,
          () => {
            if (map.get(key) === entry) entry.state = landed(value, stampOf(deps));
          },
          { stillCurrent },
        );
      } catch (error) {
        if (stillCurrent() && map.get(key) === entry) map.delete(key);
        throw error;
      }
      return value;
    },
    (error: unknown) => {
      if (stillCurrent() && map.get(key) === entry) map.delete(key);
      throw error;
    },
  );
  const entry: Entry = { scope, x, y, state: { kind: "pending", promise } };
  map.set(key, entry);
  return promise;
};

/**
 * `retrying` for a due entry: the previous answer is served while the scope
 * resolves again; the new value lands as usual. A throw puts the previous
 * answer back as `settled`, with a fresh settle time (so a failed fetch
 * waits out its cooldown again).
 */
const beginRetry = (
  session: ScopeSession,
  map: Map<string, Entry>,
  key: string,
  entry: Entry,
  previous: ResolvedScope,
  deps: ScopeDeps | undefined,
  resolver: ScopeResolver,
): Promise<ResolvedScope> => {
  const epoch = resolver.resetEpoch;
  const currency = captureCurrency(resolver);
  const stillCurrent = () => currency.check();
  const { scope, x, y } = entry;
  const promise = computeEntry(
    session,
    scope,
    x,
    y,
    deps,
    cachedPair(session, deps),
    epoch,
    resolver,
  ).then(
    async (value) => {
      if (!stillCurrent()) return value;
      try {
        await publishOn(
          session,
          () => {
            if (map.get(key) === retrying) retrying.state = landed(value, stampOf(deps));
          },
          { stillCurrent },
        );
      } catch (error) {
        if (stillCurrent() && map.get(key) === retrying) {
          retrying.state = { kind: "settled", value: previous, ...stampOf(deps) };
        }
        throw error;
      }
      return value;
    },
    (error: unknown) => {
      if (stillCurrent() && map.get(key) === retrying) {
        retrying.state = { kind: "settled", value: previous, ...stampOf(deps) };
      }
      throw error;
    },
  );
  const retrying: Entry = { scope, x, y, state: { kind: "retrying", previous, promise } };
  map.set(key, retrying);
  return promise;
};

/**
 * Starts (or joins) a scope's resolution. Once its parents are held this runs
 * synchronously, so concurrent callers share one entry and one promise; the
 * first read of the parent map waits for it, then claims the entry the same
 * way.
 */
export const ensureScope = (
  session: ScopeSession,
  raw: Scope,
  deps?: ScopeDeps,
): Promise<ResolvedScope> => {
  const scope = validateScope(session, raw, deps);
  const now = endpointsNow(session, scope);
  if (now) return ensureWith(session, scope, now, deps);
  return endpointsOf(session, scope).then((endpoints) =>
    ensureWith(session, scope, endpoints, deps),
  );
};

const ensureWith = (
  session: ScopeSession,
  scope: Scope,
  { x, y, cached }: Endpoints,
  deps?: ScopeDeps,
): Promise<ResolvedScope> => {
  if (!cached) return Promise.resolve(syncResolved(scope, x, y));
  const resolver = resolverOf(session, deps);
  if (resolver.isDisposed()) return Promise.resolve(syncResolved(scope, x, y));
  const map = resolver.entriesOf(session);
  const key = formatScope(scope);
  const existing = map.get(key);
  if (!existing) return begin(session, map, key, scope, x, y, deps, resolver);
  const previous = valueOf(existing);
  if (previous !== undefined && isDue(session, existing, deps)) {
    return beginRetry(session, map, key, existing, previous, deps, resolver);
  }
  return promiseOf(existing);
};

/** A since result that diffs from R itself (exact, or approximate at R). */
const ownLeft = (value: ResolvedScope): boolean =>
  value.reviewed !== undefined && value.left === value.reviewed && value.baseline !== "unavailable";

/**
 * One batched presence check (spec deviation 2) over the resolved entries
 * `scopes` name, then ensure each. Missing objects (design 2026-09-29 §2):
 * - a replayed tree T: the pair and every entry reading it go back to
 *   `pending` (removed, then recomputed: deterministic, same tree);
 * - R as its own left: the same, recomputed (or honestly `unavailable`);
 * - R under a readable left: `retrying` (still served) for one re-fetch,
 *   then back to its state, or `degraded`.
 */
export const ensureScopes = async (
  session: ScopeSession,
  scopes: readonly Scope[],
  deps?: ScopeDeps,
): Promise<void> => {
  const resolver = resolverOf(session, deps);
  const currency = captureCurrency(resolver);
  const stillCurrent = (): boolean => currency.check();

  const map = entriesOf(session, deps);
  const named: Entry[] = [];
  for (const raw of scopes) {
    let scope: Scope;
    try {
      scope = validateScope(session, raw, deps);
    } catch {
      continue; // the handler answers 400 with its own message
    }
    const entry = map.get(formatScope(scope));
    if (entry && valueOf(entry)) named.push(entry);
  }
  const checks = new Set<string>();
  for (const entry of named) {
    const value = valueOf(entry);
    if (!value || entry.state.kind === "retrying") continue;
    if (value.baseline === "replayed" || ownLeft(value)) checks.add(value.left);
    if (
      value.reviewed !== undefined &&
      value.left !== value.reviewed &&
      value.baseline !== "unavailable" &&
      entry.state.kind !== "degraded"
    ) {
      checks.add(value.reviewed);
    }
  }
  const missing = await git.missingObjects([...checks], session.dir);
  if (!stillCurrent()) return;
  for (const entry of named) {
    const value = valueOf(entry);
    const state = entry.state;
    if (!value || state.kind === "retrying" || state.kind === "pending") continue;
    const key = formatScope(entry.scope);
    if (value.baseline === "replayed" && missing.has(value.left)) {
      await publishOn(
        session,
        () => {
          if (!stillCurrent()) return;
          dropPrRelative(session, entry.x, entry.y);
          for (const [other, sibling] of map)
            if (valueOf(sibling)?.left === value.left) map.delete(other);
        },
        { stillCurrent },
      );
      continue;
    }
    if (ownLeft(value) && missing.has(value.left)) {
      await publishOn(
        session,
        () => {
          if (!stillCurrent()) return;
          map.delete(key);
        },
        { stillCurrent },
      );
      continue;
    }
    if (value.reviewed !== undefined && missing.has(value.reviewed)) {
      recoverMissingReviewed(
        session,
        map,
        key,
        entry,
        state,
        value,
        deps,
        resolver.resetEpoch,
        resolver,
      );
    }
  }
  if (!stillCurrent()) return;
  for (const raw of scopes) {
    try {
      validateScope(session, raw, deps);
    } catch {
      continue;
    }
    await ensureScope(session, raw, deps);
  }
};

/**
 * R went missing under a readable left: `retrying` while one re-fetch runs,
 * then the state it had (R is back), or `degraded` with the `leftCommits`
 * that named R dropped.
 */
const recoverMissingReviewed = (
  session: ScopeSession,
  map: Map<string, Entry>,
  key: string,
  entry: Entry,
  was: Exclude<EntryState, { kind: "pending" } | { kind: "retrying" }>,
  value: ResolvedScope,
  deps?: ScopeDeps,
  epoch?: number,
  resolver?: ScopeResolver,
): void => {
  const res = resolver ?? resolverOf(session, deps);
  const currency = captureCurrency(res);
  const stillCurrent = (): boolean => currency.check();

  const reviewed = value.reviewed!;
  const promise = recoverReviewed(session, reviewed, deps).then(
    async ({ fetched, offline }) => {
      if (!stillCurrent()) return valueOf(recovering) ?? value;
      if (map.get(key) !== recovering) return valueOf(recovering)!;
      if (fetched) {
        await publishOn(
          session,
          () => {
            if (stillCurrent() && map.get(key) === recovering) recovering.state = was;
          },
          { stillCurrent },
        );
        return value;
      }
      const leftCommits = new Map([...value.leftCommits].filter(([, oid]) => oid !== reviewed));
      const degraded = {
        ...value,
        leftCommit: value.leftCommit === reviewed ? null : value.leftCommit,
        leftCommits,
      };
      await publishOn(
        session,
        () => {
          if (stillCurrent() && map.get(key) === recovering) {
            recovering.state = { kind: "degraded", value: degraded, offline, ...stampOf(deps) };
          }
        },
        { stillCurrent },
      );
      return degraded;
    },
    async (error: unknown) => {
      if (stillCurrent() && map.get(key) === recovering) {
        await publishOn(
          session,
          () => {
            if (stillCurrent() && map.get(key) === recovering) recovering.state = was;
          },
          { stillCurrent },
        );
      }
      throw error;
    },
  );
  const recovering: Entry = { ...entry, state: { kind: "retrying", previous: value, promise } };
  map.set(key, recovering);
};

export const resolvedScope = async (
  session: ScopeSession,
  raw: Scope | string | null | undefined,
  deps?: ScopeDeps,
): Promise<ResolvedScope> => {
  const scope = validateScope(session, toScope(raw));
  const { x, y, cached } = await endpointsOf(session, scope);
  if (!cached) return syncResolved(scope, x, y);
  const resolver = resolverOf(session, deps);
  const entry = resolver.entries.get(session)?.get(formatScope(scope));
  const value = entry ? valueOf(entry) : undefined;
  if (!value) throw new ScopeNotResolvedError(scope);
  return value;
};

export const resolvedScopesOf = (session: ScopeSession, deps?: ScopeDeps): ResolvedScope[] => {
  const resolver = resolverOf(session, deps);
  return [...(resolver.entries.get(session)?.values() ?? [])].flatMap((entry) => {
    const value = valueOf(entry);
    return value ? [value] : [];
  });
};

export const knownScopeRevs = (session: ScopeSession, deps?: ScopeDeps): Set<string> => {
  const resolver = resolverOf(session, deps);
  const revs = new Set<string>();
  for (const entry of resolver.entries.get(session)?.values() ?? []) {
    const r = valueOf(entry);
    if (!r) continue;
    if (r.reviewed !== undefined) {
      // A degraded R is gone: a read at it would fail in git, so it's refused.
      if (entry.state.kind !== "degraded") revs.add(r.reviewed);
      revs.add(r.left);
      continue;
    }
    if (r.baseline === "replayed") revs.add(r.left);
    if (r.basePoint !== null && [...r.leftCommits.values()].includes(r.basePoint))
      revs.add(r.basePoint);
  }
  return revs;
};

/** Revision-only reads name a left or R directly; re-ensure the scopes that produced them. */
export const ensureScopeRevs = async (
  session: ScopeSession,
  revs: Iterable<string>,
  deps?: ScopeDeps,
): Promise<void> => {
  const wanted = new Set(revs);
  if (wanted.size === 0) return;
  const scopes = resolvedScopesOf(session, deps)
    .filter((r) => wanted.has(r.left) || (r.reviewed !== undefined && wanted.has(r.reviewed)))
    .map((r) => r.scope);
  if (scopes.length > 0) await ensureScopes(session, scopes, deps);
};

export const hasProvisionalScopes = (session: ScopeSession, deps?: ScopeDeps): boolean => {
  const resolver = resolverOf(session, deps);
  return [...(resolver.entries.get(session)?.values() ?? [])].some(
    (entry) => entry.state.kind === "provisional",
  );
};

/**
 * History completed but its re-resolution failed: every provisional result
 * settles as `approximate` with `reason`, so the "may update" note gives way
 * and the work isn't retried on every request. Returns the results that moved.
 */
export const settleProvisionalAs = async (
  session: ScopeSession,
  reason: ScopeBaselineReason,
  deps?: ScopeDeps,
): Promise<ResolvedScope[]> => {
  const resolver = resolverOf(session, deps);
  if (resolver.isDisposed()) return [];
  const currency = captureCurrency(resolver);
  const stillCurrent = () => currency.check();
  const provisional = [...(resolver.entries.get(session)?.values() ?? [])].filter(
    (entry) => entry.state.kind === "provisional",
  );
  if (provisional.length === 0) return [];
  const moved: ResolvedScope[] = [];
  await publishOn(
    session,
    () => {
      for (const entry of provisional) {
        if (entry.state.kind !== "provisional") continue;
        const value: ResolvedScope = { ...entry.state.value, baseline: "approximate", reason };
        entry.state = { kind: "settled", value, ...stampOf(deps) };
        moved.push(value);
      }
    },
    { stillCurrent },
  );
  return moved;
};

export const reresolveScopes = async (
  session: ScopeSession,
  when: (resolved: ResolvedScope) => boolean,
  deps?: ScopeDeps,
): Promise<ResolvedScope[]> => {
  const resolver = resolverOf(session, deps);
  if (resolver.isDisposed()) return [];
  const currency = captureCurrency(resolver);
  const stillCurrent = () => currency.check();
  const map = resolver.entries.get(session);
  if (!map) return [];
  const selected = [...map.entries()].filter(([, entry]) => {
    const value = valueOf(entry);
    return value !== undefined && entry.state.kind !== "retrying" && when(value);
  });
  if (selected.length === 0) return [];
  // The history changed — that is why these scopes re-resolve — so the
  // parents are read again. A history completion has usually advanced the
  // generation already (`reconcileOnce`); advancing again would only drop
  // every other cache a second time.
  if (parentMapIsCurrent(session)) {
    await publishOn(
      session,
      () => {
        advanceHistoryGeneration(session);
      },
      { stillCurrent },
    );
  }

  const pairs = new Map<string, Promise<PrRelativeResolution>>();
  // Filled as each pair settles, so the swap below can install them without awaiting.
  const settled = new Map<string, PrRelativeResolution>();
  const offCache: PairOf = (x, y) => {
    const key = `${x}\u0000${y}`;
    let pending = pairs.get(key);
    if (!pending) {
      pending = computePrRelativeResolution(session, x, y, {
        mergeTree: deps?.mergeTree ?? defaultPrRelativeDeps.mergeTree,
      }).then((pair) => {
        settled.set(key, pair);
        return pair;
      });
      pairs.set(key, pending);
    }
    return pending;
  };
  const next = await Promise.all(
    selected.map(async ([key, entry]) => {
      const { x, y } = await endpointsOf(session, entry.scope);
      const value = await computeEntry(
        session,
        entry.scope,
        x,
        y,
        deps,
        offCache,
        resolver.resetEpoch,
      );
      return { key, entry, x, y, value };
    }),
  );

  // The swap: all installed in one publishOn.
  const moved: ResolvedScope[] = [];
  await publishOn(
    session,
    () => {
      for (const { entry } of next) dropPrRelative(session, entry.x, entry.y);
      for (const pair of settled.values()) putPrRelative(session, pair);
      for (const { key, entry, x, y, value } of next) {
        const before = valueOf(entry);
        map.set(key, { scope: entry.scope, x, y, state: landed(value, stampOf(deps)) });
        // A reason alone counts: a "shallow" note that becomes "conflict" at the
        // same left must still clear the "may update" note wherever it shows.
        if (!before || resolutionOf(value) !== resolutionOf(before)) moved.push(value);
      }
    },
    { stillCurrent },
  );
  return moved;
};
