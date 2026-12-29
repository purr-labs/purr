// The merged browse list of one server (spec §4, §11, §8.1 step 3): with two or more identities
// that can act, one answer reads every live identity's own list and merges the rows. The lists of
// several servers are put together above it (`mergedLists.ts`).
//
//  - Each identity reads through its own `PrBrowser` (its own budget gate, first-page cache and
//    rate-limit hold), built over its own context: its GitHub client, account and scope. Only
//    contexts that are already live are read (`liveFor`): listing never reads a credential.
//  - `sources` lists every stored identity, in stored order, with what its read did; one that
//    cannot act (it needs sign-in) is "signed-out", and one the filter leaves out "unselected".
//  - A degraded identity (refused, rate-limited, failing, or late) keeps its last good first
//    page, which this module owns per identity and per request; one degraded identity never
//    degrades the list. Only when every read identity is degraded does `remote` say so, as with
//    one identity.
//  - A first-page row carries `via` (what routing step 3 decides by) only when it is complete:
//    every other identity's list was read now and reaches past it (`isCovered`). Load-more rows
//    never carry it.

import type { PrRef } from "@purr/github-refs";
import {
  type AnswerStamp,
  type BrowsePage,
  type BrowsePrRow,
  type BrowseRowFields,
  type BrowseSource,
  type FinderScope,
  isHeaderSafeId,
  mergeBrowsePages,
  type PrStackSummaryRead,
  type RemoteSearchState,
  type RemoteSearchStatus,
} from "@purr/api-types";
import { legacyKeyAsGiven } from "./providers/github/prKeys.ts";
import type { StoredIdentity } from "./account/settings.ts";
import {
  browseFirstPageKey,
  type PrBrowser,
  type PrBrowseOutcome,
  type PrBrowseRequest,
} from "./browse.ts";
import { createCache, createWeakOwnerMemo, type Cache } from "./cache.ts";
import { ListChangedError } from "./errorAnswers.ts";
import type { IdentityChoices } from "./identityChoices.ts";
import type { AccountReading, IdentityContext } from "./identityContexts.ts";
import { LATE_RETRY_MS, type Grace, type ReadPart } from "./grace.ts";
import type { IdentityReachStore } from "./reach.ts";

/**
 * How long a first-page answer waits for the other identities once one answered ok.
 *
 * A custom mechanism, with its reason (AGENTS.md §7): one answer must not wait on the slowest
 * identity, and per-identity client queries would move the merge (and the completeness rule) to
 * the client. A late identity answers "loading" with `retryAfterMs`, which the client's
 * `refetchInterval` follows; its search finishes into its own first-page cache meanwhile.
 */
export const BROWSE_FANOUT_GRACE_MS = 1500;

/** Clock-skew margin for coverage: a source covers no row updated within this of its read (R1). */
export const BROWSE_COVERAGE_MARGIN_MS = 60_000;

/** `retryAfterMs` for a context whose first load (perhaps a keychain prompt) has not settled. */
const RETRY_AFTER_UNSETTLED_MS = 5000;

/** The longest place in its list one account may have. */
const MAX_CURSOR_VALUE = 512;
/**
 * The longest a cursor can be for each account it names, as base64url of its JSON, with room for
 * a place and a user id whose every character is escaped: anything longer is refused unread.
 */
const MAX_CURSOR_RAW = 8 * 1024;

/** How many last good pages one identity keeps (one per filter/scope/sort/text). */
const MAX_LAST_GOOD = 50;

export interface MergedBrowseDeps {
  /** Every stored identity, in stored order: one that cannot act is listed "signed-out". */
  stored: () => readonly { userId: string }[];
  /** The acting candidates (`actingCandidates`), in stored order. */
  candidates: () => readonly { userId: string }[];
  /** The user's live context, or null; never builds one (no credential read). */
  liveFor: (userId: string) => IdentityContext | null;
  /** Whether a context's first load settled (`IdentityContexts.loaded`). */
  loaded: (ctx: IdentityContext) => boolean;
  /** Whether the user's account is about to be loaded (`IdentityContexts.isFollowing`). */
  isFollowing: (userId: string) => boolean;
  /** Whom a read as the context is of, taken before it (`IdentityContexts.readingAs`). */
  readingAs: (ctx: IdentityContext) => AccountReading;
  /** Whether what was read so may still go out (`IdentityContexts.stands`). */
  stands: (reading: AccountReading) => boolean;
  /** The context's own browser: memoized per context, built in its scope. */
  browserOf: (ctx: IdentityContext) => PrBrowser;
  /**
   * A user id's identity key (`identityKey` on the served host): what the answer names each source
   * and each row's `as`/`via` by. Undefined for an identity no key names: it is left out of them.
   */
  identityKeyOf: (userId: string) => string | undefined;
  now?: () => number;
}

export interface MergedBrowseRequest extends PrBrowseRequest {
  /**
   * The identity filter's selection: non-candidates drop, and none left means all. Given empty, it
   * means none: the filter names accounts of another server only.
   */
  identities?: readonly string[];
  /** The request's one wait, which a first page ends with. A Load more waits for its accounts. */
  grace: Grace;
  /**
   * Single-identity mode (`filter === "all"`): non-chosen identities that are not live keep
   * `"not-live"` (so the UI can offer Load directly), while non-chosen live ones are `"unselected"`.
   */
  singleIdentityMode?: boolean;
}

export interface BrowseTarget {
  owner: string;
  repo?: string;
}

const VALID_GITHUB_SEGMENT = /^[a-z0-9._-]+$/i;

/**
 * Extracts an unambiguous repo (`owner/repo`) or owner from a browse request's scope or `q`
 * qualifiers (`repo:owner/name`, `org:owner`, `user:owner`), ignoring double-quoted phrases.
 */
export const extractBrowseTarget = (
  scope: FinderScope,
  q: string | undefined,
): BrowseTarget | null => {
  if (scope.kind === "repo") {
    return { owner: scope.owner.toLowerCase(), repo: scope.repo.toLowerCase() };
  }
  if (scope.kind === "owner") {
    return { owner: scope.owner.toLowerCase() };
  }
  const text = q?.trim();
  if (!text) return null;
  // Drop double-quoted phrases so words inside quotes are never mistaken for qualifiers.
  const unquoted = text.replace(/"[^"]*"/g, " ");
  const owners = new Set<string>();
  const repos = new Set<string>();
  for (const token of unquoted.split(/\s+/)) {
    const match = /^(repo|org|user):(\S+)$/i.exec(token);
    if (!match) continue;
    const kind = match[1]!.toLowerCase();
    const raw = match[2]!;
    if (kind === "repo") {
      const parts = raw.split("/");
      if (
        parts.length === 2 &&
        VALID_GITHUB_SEGMENT.test(parts[0]!) &&
        VALID_GITHUB_SEGMENT.test(parts[1]!)
      ) {
        const owner = parts[0]!.toLowerCase();
        const repo = parts[1]!.toLowerCase();
        owners.add(owner);
        repos.add(`${owner}/${repo}`);
      }
    } else if (VALID_GITHUB_SEGMENT.test(raw)) {
      owners.add(raw.toLowerCase());
    }
  }
  if (owners.size !== 1) return null;
  const [owner] = owners;
  if (owner === undefined) return null;
  if (repos.size === 1) {
    const [full] = repos;
    const repo = full!.slice(owner.length + 1);
    return { owner, repo };
  }
  return { owner };
};

export interface PickAllBrowseIdentityParams {
  candidates: readonly StoredIdentity[];
  requestedIdentities?: readonly string[];
  target: BrowseTarget | null;
  liveFor: (userId: string) => IdentityContext | null;
  loaded: (ctx: IdentityContext) => boolean;
  choices: () => IdentityChoices;
  reach: () => IdentityReachStore;
  defaultUserId: string | null;
  now?: () => number;
}

/**
 * Picks the single serving candidate for `filter === "all"` (keeping the 1-search budget):
 * 1. Explicit single `?identities=<userId>` if it is a candidate (even if not-live, so the
 *    response marks it `not-live` and offers Load).
 * 2. Remembered identity choice for the target repo or owner (when live, loaded, signed in).
 * 3. The reach store's answers (`repoReach`, `pastInvolvementOf`, `ownerReach`: fresh and
 *    credential-matched only) across live, loaded, signed-in candidates for the target
 *    repo/owner, preferring positive reach and avoiding one inferred unable to see it.
 * 4. Fallback to the default identity (if live, loaded, signed in), else first live candidate.
 */
export const pickAllBrowseIdentity = ({
  candidates,
  requestedIdentities,
  target,
  liveFor,
  loaded,
  choices,
  reach,
  defaultUserId,
  now = Date.now,
}: PickAllBrowseIdentityParams): string | null => {
  if (candidates.length === 0) return null;
  // The only identity that can act serves, without reading choices or reach.
  if (candidates.length === 1) return candidates[0]!.userId;
  const isCandidate = (userId: string): boolean => candidates.some((c) => c.userId === userId);
  const isLiveReady = (userId: string): boolean => {
    const ctx = liveFor(userId);
    return ctx !== null && loaded(ctx) && ctx.account.state().kind !== "signed-out";
  };

  // 1. Explicit single requested identity.
  if (requestedIdentities?.length === 1) {
    const requested = requestedIdentities[0]!;
    if (isCandidate(requested)) return requested;
  }

  // 2. Remembered choice for target repo/owner (only when live, loaded, signed in).
  if (target !== null) {
    const remembered = choices().lookup(target.owner, target.repo ?? "");
    if (remembered !== null && isCandidate(remembered.userId) && isLiveReady(remembered.userId)) {
      return remembered.userId;
    }
  }

  const liveCandidates = candidates.filter((c) => isLiveReady(c.userId));

  // 3. Stored reach across live, loaded, signed-in candidates for target repo/owner.
  if (target !== null && liveCandidates.length > 0) {
    const reachStore = reach();
    const nowMs = now();
    const ownerLower = target.owner.toLowerCase();
    const fullRepo =
      target.repo !== undefined ? `${ownerLower}/${target.repo.toLowerCase()}` : null;
    const repoReach =
      fullRepo !== null ? reachStore.repoReach(liveCandidates, fullRepo, nowMs) : null;
    const pastInvolvement =
      fullRepo !== null ? reachStore.pastInvolvementOf(liveCandidates, fullRepo, nowMs) : null;

    // Only the reach owner's answers count: each applies its own age and credential rules.
    const ownerReach =
      fullRepo === null ? reachStore.ownerReach(liveCandidates, ownerLower, nowMs) : null;

    const scoreOf = (candidate: StoredIdentity): number => {
      const userId = candidate.userId;
      if (repoReach !== null && pastInvolvement !== null) {
        if (repoReach.inferredNotVisible.has(userId)) return 0;
        if (repoReach.visible.has(userId) || pastInvolvement.get(userId) === true) return 3;
        if (repoReach.orgMembers.has(userId)) return 2;
        return 1;
      }
      if (ownerReach?.needsAuthorising.has(userId)) return 0;
      if (ownerReach?.known.has(userId)) return 2;
      return 1;
    };

    // Order ties with default identity first, then stored order.
    const ordered =
      defaultUserId !== null
        ? [
            ...liveCandidates.filter((c) => c.userId === defaultUserId),
            ...liveCandidates.filter((c) => c.userId !== defaultUserId),
          ]
        : liveCandidates;
    let best = ordered[0]!;
    let bestScore = scoreOf(best);
    for (const candidate of ordered.slice(1)) {
      const score = scoreOf(candidate);
      if (score > bestScore) {
        best = candidate;
        bestScore = score;
      }
    }
    return best.userId;
  }

  // 4. Fallback: default identity if live, else first live candidate, else first candidate.
  if (defaultUserId !== null && isCandidate(defaultUserId) && isLiveReady(defaultUserId)) {
    return defaultUserId;
  }
  return liveCandidates[0]?.userId ?? candidates[0]!.userId;
};

export interface MergedBrowseOutcome {
  rows: BrowsePrRow<PrRef, PrStackSummaryRead>[];
  total: number;
  totalExact?: false;
  cursor?: string;
  remote: RemoteSearchState;
  sources: BrowseSource[];
  /** Each account that was read, and its revision as its request was sent. */
  stamps: Omit<AnswerStamp, "host">[];
}

/** A source as this module tracks it: by its user id, before the answer names it by its key. */
type TrackedSource = Omit<BrowseSource, "identityKey"> & { userId: string };

/** What one identity's read gave this answer. Server-only: watermarks never go on the wire. */
export interface SourceRead {
  status: BrowseSource["status"];
  rows: readonly BrowsePrRow<PrRef, PrStackSummaryRead>[];
  /** When its page was read from GitHub (ms); null when nothing was read now. */
  readAt: number | null;
  /** The sort key of its page's last row; null with no rows. */
  watermark: string | null;
  /** Its next page's cursor; absent when it has no more (exhausted). */
  cursor?: string;
}

type Sort = "updated" | "created";

export const browseSortOf = (sort: MergedBrowseRequest["sort"]): Sort =>
  sort === "created-desc" ? "created" : "updated";

/** What rows are ordered by. */
type SortedFields = Pick<BrowseRowFields, "createdAt" | "updatedAt" | "searchRank">;

const sortKeyOf = (row: SortedFields, sort: Sort): number =>
  Date.parse(sort === "created" ? row.createdAt : row.updatedAt);

/**
 * Server-only (R1). A source covers a row when it is "ok" for this request, the row was last
 * updated before its read minus `BROWSE_COVERAGE_MARGIN_MS` (a row updated since may have
 * changed whose list it is on; on either sort, since a new review request moves `updatedAt`,
 * not `createdAt`), and the source is exhausted or its watermark (its last row's sort key) is
 * older than the row's sort key. A ranked (text-search) answer counts only exhausted sources.
 * Equal keys are not covered.
 */
export const isCovered = (
  row: BrowsePrRow<PrRef, PrStackSummaryRead>,
  source: SourceRead,
  sort: Sort,
  ranked: boolean,
): boolean => {
  if (source.status !== "ok" || source.readAt === null) return false;
  const changed = Date.parse(row.updatedAt);
  if (!Number.isFinite(changed) || !(changed < source.readAt - BROWSE_COVERAGE_MARGIN_MS)) {
    return false;
  }
  if (source.cursor === undefined) return true;
  const key = sortKeyOf(row, sort);
  if (ranked || source.watermark === null) return false;
  const watermark = Date.parse(source.watermark);
  return Number.isFinite(key) && Number.isFinite(watermark) && watermark < key;
};

/** Opaque composite cursor: base64url JSON `{ [userId]: endCursor }`. */
export const encodeBrowseCursor = (cursors: Readonly<Record<string, string>>): string =>
  Buffer.from(JSON.stringify(cursors)).toString("base64url");

/**
 * The composite cursor a client sent back to a server of `accounts` stored accounts: header-safe
 * user ids, each with a cursor of at most `MAX_CURSOR_VALUE` characters. Anything else is null, as
 * is one longer than that many accounts can need. It may name one that is stored no more.
 */
export const decodeBrowseCursor = (
  raw: string,
  accounts: number,
): Record<string, string> | null => {
  if (raw === "" || raw.length > MAX_CURSOR_RAW * accounts) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const entries = Object.entries(parsed);
  if (entries.length === 0) return null;
  const valid = entries.filter(
    (entry): entry is [string, string] =>
      isHeaderSafeId(entry[0]) &&
      typeof entry[1] === "string" &&
      entry[1] !== "" &&
      entry[1].length <= MAX_CURSOR_VALUE,
  );
  return valid.length === entries.length ? Object.fromEntries(valid) : null;
};

/** A source's last ok first page for one request, and when it was read. */
interface LastGood {
  rows: BrowsePrRow<PrRef, PrStackSummaryRead>[];
  readAt: number;
}

/** What a read source settled with: its browser's outcome, or what it threw. */
type Settled = { outcome: PrBrowseOutcome } | { error: unknown };

/** One candidate's plan: an answer fixed without a read, or its read in flight. */
type Plan =
  | { userId: string; fixed: TrackedSource }
  | { userId: string; reading: AccountReading; read: Promise<Settled> };

/**
 * An erring source's details, copied from its browser's `remote`: the browser already
 * mapped them from the response (the SSO URL validated there), so nothing raw passes.
 */
const errorDetailsOf = ({
  message,
  code,
  url,
  org,
  hint,
}: RemoteSearchState): Pick<BrowseSource, "message" | "code" | "url" | "org" | "hint"> => ({
  ...(message === undefined ? {} : { message }),
  ...(code === undefined ? {} : { code }),
  ...(url === undefined ? {} : { url }),
  ...(org === undefined ? {} : { org }),
  ...(hint === undefined ? {} : { hint }),
});

/** One candidate's part in this answer. */
interface SourcePart {
  source: TrackedSource;
  read: SourceRead;
  /** The source's own remote state, when it was read (for the all-degraded `remote`). */
  remote?: RemoteSearchState;
  /** Its total match count, when it answered ok. */
  total?: number;
}

/**
 * When every read identity is degraded, `remote` is the worst of their states, as one
 * identity's would be. Earlier is worse.
 */
const WORST_FIRST: readonly RemoteSearchStatus[] = [
  "error",
  "rate-limited",
  "budget",
  "offline",
  "superseded",
  "skipped",
  "local-complete",
];

const severity = (status: RemoteSearchStatus): number => {
  const index = WORST_FIRST.indexOf(status);
  return index === -1 ? WORST_FIRST.length : index;
};

const iso = (ms: number): string => new Date(ms).toISOString();

/**
 * The places a cursor names of accounts that can act now, for a server with `accounts` of them.
 * Throws `ListChangedError` when it names none, or is none this server made.
 */
export const actingPlaces = (
  cursor: string,
  accounts: number,
  canAct: (userId: string) => boolean,
): Readonly<Record<string, string>> => {
  const named = decodeBrowseCursor(cursor, accounts) ?? {};
  const kept = Object.entries(named).filter(([userId]) => canAct(userId));
  if (kept.length === 0) throw new ListChangedError();
  return Object.fromEntries(kept);
};

/** `ids` that are candidates, as a set; null (all) when none of those given is. */
const selectionOf = (
  ids: readonly string[] | undefined,
  candidates: readonly { userId: string }[],
): ReadonlySet<string> | null => {
  if (ids === undefined) return null;
  if (ids.length === 0) return new Set();
  const selected = new Set(
    ids.filter((userId) => candidates.some((candidate) => candidate.userId === userId)),
  );
  return selected.size === 0 ? null : selected;
};

/** A part without rows, for what `source` says. */
const emptyPart = (source: TrackedSource): SourcePart => ({
  source,
  read: { status: source.status, rows: [], readAt: null, watermark: null },
});

/** What a source says that has nothing to go on with: its place in the list is dropped. */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: statuses that keep no place
const DROPS_PLACE: ReadonlySet<BrowseSource["status"]> = new Set([
  "signed-out",
  "unselected",
  "not-live",
]);

/**
 * The merged browser: one answer over every live identity's own list (see the module doc).
 * - Sources run in parallel without the request's signal, so a late first page finishes into
 *   its identity's cache.
 * - A first page waits for every source, or until the request's `grace` is over, which the first
 *   that answers ok starts; a Load more waits for all of its sources (their pages are not cached).
 * - The answer is put together only by the function it resolves with, called as the whole answer
 *   goes out. An identity whose account has changed or gone since it was read gives nothing: not
 *   its rows, nor what they say of another's, nor its place. With none left it is null, and
 *   throws `ListChangedError` for a Load more none of whose identities is left to go on.
 */
export const createMergedBrowser = ({
  stored,
  candidates,
  liveFor,
  loaded,
  isFollowing,
  readingAs,
  stands,
  browserOf,
  identityKeyOf,
  now = Date.now,
}: MergedBrowseDeps): ((
  request: MergedBrowseRequest,
) => Promise<ReadPart<MergedBrowseOutcome | null>>) => {
  /** Each identity's last ok first pages, by request key; reset with its account's generation. */
  const lastGoodOf = createWeakOwnerMemo<IdentityContext, Cache<string, LastGood>>((ctx) =>
    createCache<string, LastGood>(
      {
        name: "browse-last-good",
        invalidation: { on: "generation" },
        // Read with `peekStale`: a last good page stays the last good one until replaced.
        okTtlMs: 0,
        failureTtlMs: 0,
        maxEntries: MAX_LAST_GOOD,
      },
      { account: ctx.account, scope: ctx.scope, now },
      (key) => key,
    ),
  );

  return async (request) => {
    // The signal releases a parked text read whose answer nobody waits for; first pages ignore
    // it (`createPrBrowser`), so a late one still finishes into its identity's cache.
    const { identities, after, singleIdentityMode, grace, ...base } = request;
    const ranked = (base.q?.trim() ?? "") !== "";
    const sort = browseSortOf(base.sort);
    const key = browseFirstPageKey(base);
    const accounts = stored();
    const acting = candidates();
    const canAct = (userId: string): boolean => acting.some((c) => c.userId === userId);
    const incoming =
      after === undefined || ranked ? null : actingPlaces(after, accounts.length, canAct);
    const firstPage = incoming === null;
    const selected = selectionOf(identities, acting);

    // Planned synchronously, so a context's liveness is read when the request arrives.
    const plans = accounts.map(({ userId }): Plan => {
      const fixed = (status: BrowseSource["status"], extra: Partial<TrackedSource> = {}) => ({
        userId,
        fixed: { userId, status, ...extra },
      });
      // A stored identity that cannot act (it needs sign-in): listed, never looked up or read.
      if (!canAct(userId)) return fixed("signed-out");
      if (selected !== null && !selected.has(userId)) {
        // In single-identity mode (`All`), surface non-live identities as `"not-live"` so the
        // filter row offers Load directly on them, while non-chosen live ones stay `"unselected"`.
        if (singleIdentityMode && liveFor(userId) === null) return fixed("not-live");
        return fixed("unselected");
      }
      const ctx = liveFor(userId);
      if (ctx === null) {
        return isFollowing(userId)
          ? fixed("loading", { retryAfterMs: LATE_RETRY_MS })
          : fixed("not-live");
      }
      // Built moments ago (its first load, perhaps a keychain prompt, is still running): it has
      // no last good page yet.
      if (!loaded(ctx)) return fixed("loading", { retryAfterMs: RETRY_AFTER_UNSETTLED_MS });
      if (incoming !== null && incoming[userId] === undefined) {
        // Nothing left to page for it: it answers this Load more with no rows.
        return fixed("ok");
      }
      const generation = ctx.account.generation();
      // Before the request is sent: an answer that crosses a change is never marked as the new one.
      const reading = readingAs(ctx);
      const read: Promise<Settled> = browserOf(ctx)({
        ...base,
        ...(incoming === null ? {} : { after: incoming[userId] }),
      }).then(
        (outcome) => ({ outcome }),
        (error: unknown) => ({ error }),
      );
      if (firstPage) {
        void read.then((settled) => {
          const outcome = "outcome" in settled ? settled.outcome : undefined;
          if (outcome?.remote.status === "ok") grace.answered();
          if (
            outcome?.remote.status === "ok" &&
            outcome.readAt !== undefined &&
            ctx.account.generation() === generation
          ) {
            lastGoodOf(ctx).put(key, {
              kind: "ok",
              value: { rows: outcome.rows, readAt: outcome.readAt },
            });
          }
        });
      }
      return { userId, reading, read };
    });

    // Each read records what it settled with before the wait below sees it settle.
    const reads = plans.flatMap((plan) => ("read" in plan ? [plan.read] : []));
    const settledReads = new Map<Promise<Settled>, Settled>();
    for (const read of reads) void read.then((settled) => settledReads.set(read, settled));
    const all = Promise.all(reads);
    await (firstPage ? Promise.race([all, grace.over]) : all);

    /** A degraded source's rows: its last good first page (first pages only). */
    const lastGood = (ctx: IdentityContext): LastGood | undefined =>
      firstPage ? lastGoodOf(ctx).peekStale(key)?.value : undefined;

    const partOf = (
      userId: string,
      { ctx }: AccountReading,
      read: Promise<Settled>,
    ): SourcePart => {
      const budget = ctx.github.budget.snapshot("graphql");
      const settled = settledReads.get(read);
      const degraded = (
        status: BrowseSource["status"],
        remote: RemoteSearchState | undefined,
        extra: Partial<TrackedSource> = {},
      ): SourcePart => {
        // An identity that signed out says so. Its rows drop out: signing out moves its
        // account's generation, which empties its last good pages.
        const out = ctx.account.state().kind === "signed-out";
        const good = lastGood(ctx);
        return {
          source: {
            userId,
            status: out ? "signed-out" : status,
            ...extra,
            ...(good === undefined ? {} : { lastGoodAt: iso(good.readAt) }),
            ...(remote === undefined
              ? {}
              : {
                  remaining: remote.remaining ?? budget.remaining,
                  resetAt: remote.resetAt ?? budget.resetAt,
                }),
            ...(remote?.status === "error" ? errorDetailsOf(remote) : {}),
          },
          read: {
            status: out ? "signed-out" : status,
            rows: good?.rows ?? [],
            readAt: null,
            watermark: null,
          },
          ...(remote === undefined ? {} : { remote }),
        };
      };
      if (settled === undefined) {
        return degraded("loading", undefined, { retryAfterMs: LATE_RETRY_MS });
      }
      if ("error" in settled) {
        const message =
          settled.error instanceof Error ? settled.error.message : String(settled.error);
        return degraded("error", { status: "error", message, remaining: budget.remaining });
      }
      const { outcome } = settled;
      if (outcome.remote.status === "superseded") {
        return degraded("loading", outcome.remote, { retryAfterMs: LATE_RETRY_MS });
      }
      if (outcome.remote.status !== "ok") return degraded(outcome.remote.status, outcome.remote);
      const last = outcome.rows.at(-1);
      return {
        source: {
          userId,
          status: "ok",
          ...(outcome.readAt === undefined ? {} : { readAt: iso(outcome.readAt) }),
          remaining: outcome.remote.remaining ?? budget.remaining,
          resetAt: budget.resetAt,
        },
        read: {
          status: "ok",
          rows: outcome.rows,
          readAt: outcome.readAt ?? null,
          watermark:
            last === undefined ? null : sort === "created" ? last.createdAt : last.updatedAt,
          ...(outcome.cursor === undefined ? {} : { cursor: outcome.cursor }),
        },
        remote: outcome.remote,
        total: outcome.total,
      };
    };

    return () => {
      const held = new Set(stored().map(({ userId }) => userId));
      const readings: AccountReading[] = [];
      // Of an account that is gone nothing is said, as of one that never was. One that has changed
      // is asked again.
      const parts = plans.flatMap((plan): SourcePart[] => {
        const { userId } = plan;
        if (!held.has(userId)) return [];
        if ("fixed" in plan) return [emptyPart(plan.fixed)];
        if (stands(plan.reading)) {
          readings.push(plan.reading);
          return [partOf(userId, plan.reading, plan.read)];
        }
        const canActNow = candidates().some((candidate) => candidate.userId === userId);
        return [
          emptyPart(
            canActNow
              ? { userId, status: "loading", retryAfterMs: LATE_RETRY_MS }
              : { userId, status: "signed-out" },
          ),
        ];
      });
      if (
        incoming !== null &&
        !parts.some(
          ({ source }) => incoming[source.userId] !== undefined && !DROPS_PLACE.has(source.status),
        )
      ) {
        throw new ListChangedError();
      }
      if (parts.length === 0 && plans.length > 0) return null;

      // The answer names identities by key: sources, and each row's `as` (so `via`).
      const keyed = parts.flatMap((part) => {
        const sourceKey = identityKeyOf(part.source.userId);
        return sourceKey === undefined ? [] : [{ part, sourceKey }];
      });
      const sources: BrowseSource[] = keyed.map(({ part, sourceKey }) => {
        const { userId: _userId, ...source } = part.source;
        return { ...source, identityKey: sourceKey };
      });
      const pages: BrowsePage<PrRef, PrStackSummaryRead>[] = keyed.map(({ part, sourceKey }) => ({
        rows: part.read.rows.map((row) => ({ ...row, as: [sourceKey] })),
        sources,
      }));
      const merged = mergeBrowsePages(pages, legacyKeyAsGiven);
      const rows = sortBrowseRows(merged, sort, ranked);

      // Completeness (first pages only): every other acting identity read now and reaches past
      // the row. A `not-live` (unloaded) identity has NOT been read yet, so it withholds `via`
      // (letting clicking the row run routing without extra credential reads); only `signed-out`
      // identities cannot act. A row also needs each identity that brought it to have answered now:
      // a last good page says where a row was, not where it is. Nothing is known of an identity
      // stored since the page was asked for.
      const knowsAll = [...held].every((userId) => plans.some((plan) => plan.userId === userId));
      const withVia =
        firstPage && knowsAll
          ? rows.map((row) => {
              const as = row.as ?? [];
              const complete = parts.every(({ source, read }) => {
                const sourceKey = identityKeyOf(source.userId);
                if (sourceKey !== undefined && as.includes(sourceKey)) return read.status === "ok";
                if (read.status === "signed-out") return true;
                return isCovered(row, read, sort, ranked);
              });
              return complete ? { ...row, via: [...as] } : row;
            })
          : rows;

      // The cursor: each ok source's next page; on a Load more, a source that failed keeps the
      // cursor it came with, so its next click continues where it was (R3). One that is
      // unselected, not live or signed out drops it: a filter change or Load starts over.
      // `total` counts each ok source's matches, and at least one more for a kept cursor, so
      // `rows.length < total` holds exactly while more exists.
      const cursors: Record<string, string> = {};
      let counted = 0;
      for (const part of parts) {
        const { userId } = part.source;
        const incomingCursor = incoming?.[userId];
        if (part.read.status === "ok" && part.read.cursor !== undefined) {
          cursors[userId] = part.read.cursor;
          counted += part.total ?? 0;
        } else if (
          incomingCursor !== undefined &&
          part.read.status !== "ok" &&
          !DROPS_PLACE.has(part.read.status)
        ) {
          cursors[userId] = incomingCursor;
          counted += 1;
        }
      }
      const more = Object.keys(cursors).length > 0;

      return {
        rows: withVia,
        total: more ? counted + withVia.length : withVia.length,
        ...(more ? { totalExact: false as const, cursor: encodeBrowseCursor(cursors) } : {}),
        remote: mergedRemote(parts),
        sources,
        stamps: readings.flatMap(({ userId, revision }) => {
          const identityKey = userId === null ? undefined : identityKeyOf(userId);
          return identityKey === undefined ? [] : [{ identityKey, revision }];
        }),
      };
    };
  };
};

/**
 * Newest first by the sort key (a row without one last); a ranked answer by `searchRank`. Ties
 * keep the order given: the stored order of one server's accounts.
 */
export const sortBrowseRows = <R extends SortedFields>(
  rows: readonly R[],
  sort: Sort,
  ranked: boolean,
): R[] => {
  if (ranked) {
    return rows.toSorted(
      (a, b) =>
        (a.searchRank ?? Number.MAX_SAFE_INTEGER) - (b.searchRank ?? Number.MAX_SAFE_INTEGER),
    );
  }
  const keyOf = (row: R): number => {
    const key = sortKeyOf(row, sort);
    return Number.isFinite(key) ? key : Number.NEGATIVE_INFINITY;
  };
  return rows.toSorted((a, b) => {
    const ka = keyOf(a);
    const kb = keyOf(b);
    return ka === kb ? 0 : kb > ka ? 1 : -1;
  });
};

/**
 * Ok when any read identity answered ok now: `remaining` is the lowest among those (so the
 * client's pause under its floor applies when any one is low), with that identity's `resetAt`.
 * When every read identity is degraded, the worst one's own state, as with one identity. When
 * nothing was read (every selected identity is not live, loading or signed out), "skipped"
 * with no `remaining`: no identity's budget was asked, so there is no headroom to report.
 */
const mergedRemote = (parts: readonly SourcePart[]): RemoteSearchState => {
  const ok = parts.filter((part) => part.read.status === "ok" && part.remote !== undefined);
  if (ok.length > 0) {
    let lowest: SourcePart | undefined;
    for (const part of ok) {
      const remaining = part.source.remaining;
      if (remaining === null || remaining === undefined) continue;
      const current = lowest?.source.remaining;
      if (
        current === null ||
        current === undefined ||
        remaining < current ||
        (remaining === current && (part.source.resetAt ?? "") > (lowest?.source.resetAt ?? ""))
      ) {
        lowest = part;
      }
    }
    return {
      status: "ok",
      remaining: lowest?.source.remaining ?? null,
      ...(lowest?.source.resetAt ? { resetAt: lowest.source.resetAt } : {}),
    };
  }
  const read = parts.flatMap((part) => (part.remote === undefined ? [] : [part.remote]));
  const worst = read.reduce<RemoteSearchState | undefined>(
    (acc, remote) =>
      acc === undefined || severity(remote.status) < severity(acc.status) ? remote : acc,
    undefined,
  );
  return worst ?? { status: "skipped" };
};
