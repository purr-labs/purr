import type {
  AnonymousReviewPayload,
  AssigneePayload,
  ChecksRollupPayload,
  MergeableState,
  MergeStateStatus,
  PrActivityEvent,
  PrActivityPayload,
  PrAutoMergePayload,
  PrChecksPayload,
  PrGithubState,
  PrIdentity,
  PrLifecyclePayload,
  PrQueueEntryPayload,
  PrQueueSummary,
  PrStackRead,
  PrStackSummaryRead,
  PrStatusPayload,
  ReviewerState,
  ReviewStatePayload,
} from "@purr/api-types";
import type { Account } from "../account/account.ts";
import type { CurrencyCheck } from "../cache.ts";
import type { Connectivity } from "../connectivity.ts";
import type { DetailedIdentitiesResult } from "../github.ts";
import type { GitHubBudget } from "../githubBudget.ts";
import type { StackLayerMergeFacts } from "../readyToMerge.ts";
import type { PrRef } from "../sessions.ts";

/**
 * The checks the poller observed: a checks answer before the server adds the viewer's offer
 * (`PrChecksPayload.stateActions`), which only a session can decide. Never sent as is.
 */
export type PolledChecks = Omit<PrChecksPayload, "stateActions">;

export type ObservationTier = "status" | "identity";

export type StatusObservationOutcome = { kind: "ok"; value: PrStatus } | { kind: "failed" };

export type IdentityObservationValue = PrIdentity<PrStackRead> & {
  headRefOid: string;
  selfReady?: boolean;
  stackLayers?: StackLayerMergeFacts[];
};

export type IdentityObservationOutcome =
  | { kind: "ok"; value: IdentityObservationValue }
  | { kind: "inaccessible" }
  | { kind: "failed" };

export type ObservationOutcome = StatusObservationOutcome | IdentityObservationOutcome;

export interface StatusRecord {
  epoch: number;
  seq: number;
  observedAt: number;
  value: PrStatus;
  principal: { host: string; login: string } | null;
}

export interface IdentityRecord {
  seq: number;
  observedAt: number;
  value: IdentityObservationValue | { inaccessible: true };
  principal: { host: string; login: string } | null;
}

export interface ObservationHandle {
  readonly epoch: number;
  readonly seq: number;
  readonly currency: CurrencyCheck;
  readonly ref: PrRef;
  readonly principal: { host: string; login: string } | null;
}

export interface LastAttemptInfo {
  kind: "ok" | "not-found" | "error" | "rate-limited" | "budget" | "offline";
  at: number;
  resetAt?: string;
  message?: string;
  remaining?: number | null;
}

/**
 * A PR's own currency: its epoch and its serving account's generation, captured now. Every
 * per-PR result (a status read, an identity in a batch, a queue observation, an attempt, a hook)
 * is stored only while it still checks.
 *
 * Why per PR, not one poller-wide epoch: a reset must not drop another identity's reads. A
 * default change bumps only the epochs of the PRs it owned, and a per-PR forget only that PR's,
 * so a read for a PR served by another identity commits across both.
 */
export type CurrencyOf = (ref: PrRef) => CurrencyCheck;
/** An account-level currency (batch flights): the base epoch and `account`'s generation. */
export type AccountCurrencyOf = (account: Account | null | undefined) => CurrencyCheck;

export interface IdentityTier {
  ensure: (
    refs: readonly PrRef[],
    reason: "scheduled" | "route" | "activation" | "refresh",
  ) => Promise<void>;
  invalidate: (ref: PrRef) => void;
  isStale: (ref: PrRef) => boolean;
  nextAttemptAt: (ref: PrRef) => number | null;
  lastAttempt: (ref: PrRef) => LastAttemptInfo | null;
  /** Whether an identity read of the PR is in flight (a batch or scheduled flight holds it). */
  reading: (ref: PrRef) => boolean;
}

export const DEFAULT_IDENTITY_INTERVAL_MS = 5 * 60 * 1000;

/**
 * The two fields a poll compares against the tracked baseline, plus the
 * CI-checks rollup, review state and lifecycle a tick can piggyback off the
 * SAME `gh` call (see `fetchStatus`'s doc below and
 * `github.pullRequestStatusFor`) — optional because a caller that only cares
 * about drift (most callers) needn't compute any of them.
 */
export interface PrStatus {
  headOid: string;
  updatedAt: string;
  checks?: ChecksRollupPayload;
  review?: ReviewStatePayload;
  anonymousReviews?: AnonymousReviewPayload[];
  hasUnidentifiedAnonymousReviews?: boolean;
  lifecycle?: PrLifecyclePayload;
  /** OPEN/MERGED/CLOSED + draftness, riding the same `gh` call — what lets
   * the header's status chip notice a merge/close without a session refresh. */
  prState?: PrGithubState;
  isDraft?: boolean;
  /**
   * The PR's title, riding the same `gh` call (`PR_STATUS_FIELDS`) — what
   * carries a RENAME to every open tab's label and card within one poll
   * interval (`PrActivityPayload.title`). Carried for DISPLAY only:
   * `diffStatus` deliberately does not diff it into a typed `renamed` event —
   * a rename moves `updatedAt`, which already fires the generic `activity`
   * event and lights the dot.
   */
  title?: string;
  /** Current assignees, riding the same `gh` call — see `PrChecksPayload.assignees`. */
  assignees?: AssigneePayload[];
  /**
   * GitHub's mergeability, riding the same `gh` call — see
   * `PrChecksPayload.mergeStateStatus`. Carried for DISPLAY only: `diffStatus`
   * deliberately does not diff them into an event (a mergeability flip is a
   * consequence of pushes/checks/base moves the ring already logs; a "became
   * mergeable" event is a deferred follow-up, not this layer), and the merge
   * GATE never reads them (it re-reads the box itself — §3.7).
   */
  mergeStateStatus?: MergeStateStatus;
  mergeable?: MergeableState;
  /**
   * The PR's base branch name, riding the same `gh pr view` call — lets
   * `diffStatus` notice GitHub's cascade retarget (a lower stack layer
   * merging moves this PR's base to trunk) as its own `retarget` event,
   * distinct from the generic `activity` fallback. Optional for the same
   * reason every other piggybacked field is: a fixture or an old `gh`
   * that never answers it must not manufacture a spurious "retargeted
   * from undefined" event — `diffStatus` only compares this field when
   * BOTH sides are defined.
   */
  baseRefName?: string;
  stack?: PrStackSummaryRead | null;
  inMergeQueue?: boolean;
  autoMergeEnabled?: boolean;
  stackLayers?: StackLayerMergeFacts[];
}

export const EMPTY_CHECKS: ChecksRollupPayload = { overall: "none", checks: [] };

/**
 * Reviewer states that mean "a review was actually submitted" — as opposed
 * to `REQUESTED` (no review yet) or `PENDING` (a review STARTED but not yet
 * submitted — a real GitHub review state, `computeReviewers` normalizes
 * both it and a genuinely unrecognized future state to this same value; see
 * `STATE_RANK`'s doc in `src/reviewState.ts`, corrected — F14, adversarial
 * review — from an earlier claim that gh "never emits" `PENDING`). Used by
 * `diffStatus` to tell a fresh review apart from a fresh request.
 */
// oxlint-disable-next-line purr/no-adhoc-state -- constant: poller empty payloads and review states
export const SUBMITTED_REVIEW_STATES: ReadonlySet<ReviewerState> = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
]);

export const EMPTY_REVIEW: ReviewStatePayload = {
  decision: "none",
  githubDecision: null,
  reviewRequired: false,
  approvedBy: [],
  changesRequestedBy: [],
  commentedBy: [],
  dismissed: [],
  awaiting: [],
  latest: null,
  reviewers: [],
};

export const EMPTY_LIFECYCLE: PrLifecyclePayload = { merged: null, closedAt: null };

/**
 * What the merge-operation records say about purr's own merge of a PR
 * (async-merge spec §3.9): one still running, or one that settled `merged`
 * recently, with its merge commit.
 */
export type OwnMergeState =
  | { opId: string; settled: false }
  | { opId: string; settled: true; mergeCommitOid: string | null };

export interface PollerDeps {
  /**
   * Polls `ref`'s status on GitHub. Should answer with the two baseline
   * fields (headOid and updatedAt) and may piggyback checks and review state
   * (e.g. `github.pullRequestStatusFor`).
   */
  fetchStatus: (ref: PrRef) => Promise<PrStatus>;
  /**
   * Hook called once per successful check that observed actual drift
   * (`updatedAt` moved upstream) — e.g. for `engine.ts` to invalidate the
   * viewed-state stale-head cache and notify open tabs via SSE.
   */
  onPoll?: (
    ref: PrRef,
    previous: PrStatus,
    next: PrStatus,
    stillCurrent: () => boolean,
  ) => void | Promise<void>;
  /**
   * Called to check whether a running or recently-settled merge operation
   * belongs to this purr process (async-merge spec §3.9). Null when none is
   * known; called before committing any `MERGED` transition.
   */
  ownMergeState?: (ref: PrRef) => OwnMergeState | null | Promise<OwnMergeState | null>;
  /** Legacy fallback: the PRs (by ref key) whose own merge is currently in flight. */
  mergesInFlight?: { has(key: string): boolean };
  /** How often a hot PR is polled, in milliseconds. Defaults to 60s. */
  intervalMs?: number;
  /** Untouched PRs go idle after this long, in milliseconds. Defaults to 5m. */
  idleMs?: number;
  /** Test log sink. Defaults to console.error. */
  log?: (message: string) => void;
  /** The PR of a key as a log line names it (default: the key). */
  prName?: (key: string) => string;
  /**
   * The default account: its account-scoped reset (`poller-records`). Also every PR's serving
   * account (gate and currency) when `accountOf` is absent.
   */
  account: Account;
  /**
   * The account serving `ref` now (spec §5): a PR is skipped for a tick while it is signed
   * out, and null skips it; another identity's state never does. Absent: `account`.
   */
  accountOf?: (ref: PrRef) => Account | null;
  /**
   * The budget of the identity serving `ref`: its identity reads stop while it is low. Absent:
   * `budget`.
   */
  budgetOf?: (ref: PrRef) => PollerBudget | undefined;
  /**
   * The PRs (by ref key) the default account's change resets the records and epochs of, read
   * when its reset runs. Absent: every PR's (a full reset), as one account's change always did.
   */
  ownedAtReset?: () => (key: string) => boolean;
  /**
   * The PRs (by ref key) a pinned account's change resets, as `ownedAtReset` is for the default.
   * Absent: a pinned account's change resets nothing here.
   */
  ownedAtPinnedReset?: (account: Account) => (key: string) => boolean;
  /**
   * Reads merge-queue status for `refs` in one batch (async-merge spec §3.10).
   * Optional: when omitted, queue polling is skipped entirely.
   */
  fetchQueueStatus?: (
    refs: PrRef[],
    /** Aborted when the batch outlives its deadline: the read must stop, not linger. */
    signal?: AbortSignal,
  ) => Promise<Map<string, QueueObservation>>;
  /** How long a queue batch may take before the next tick abandons it. Defaults to 30s. */
  queueBatchTimeoutMs?: number;
  /** Whether `branch` merges through a queue; asked only when a PR's effective target is new or changed. */
  queueExists?: (ref: PrRef, branch: string) => Promise<boolean>;
  /**
   * Called when the PR's `updatedAt` moves upstream.
   */
  onDiff?: (ref: PrRef, stillCurrent: () => boolean) => void | Promise<void>;
  /**
   * Called after every successful hot status observation (after onDiff when both fire) (C7).
   */
  onHotTick?: (ref: PrRef, stillCurrent: () => boolean) => void | Promise<void>;
  /** The longest `settled` waits for a first-seen check. Defaults to 5s. */
  settleTimeoutMs?: number;
  /** Injectable clock for deterministic tests. */
  now?: () => number;
  /** How long a PR remains hot after being named active in modern mode. Defaults to 5m. */
  activeTtlMs?: number;
  /** How long modern mode lasts after an active-bearing request. Defaults to 5m. */
  modernModeTtlMs?: number;
  /** How long an open PR remains open before expiring. Defaults to 10m. */
  openTtlMs?: number;
  /** Throttle window between immediate activation polls. Defaults to 10s. */
  activationThrottleMs?: number;
  /** Identity batch spreading interval. Defaults to 5 minutes (C5). */
  identityIntervalMs?: number;
  budget?: PollerBudget;
  connectivity?: Pick<Connectivity, "isOnline">;
  /**
   * One batched identity read, as `account`: called once per group of PRs that account serves
   * (`accountOf`).
   */
  fetchIdentitiesDetailed?: (
    refs: readonly PrRef[],
    account?: Account | null,
  ) => Promise<DetailedIdentitiesResult>;
}

/** What the identity tier spends from a GitHub budget. */
export type PollerBudget = Pick<GitHubBudget, "reserveFor" | "markExhausted" | "snapshot">;

/**
 * One PR's answer from the poller's queue batch (async-merge spec §3.10):
 * its base branch (for the target-queue lookup), its current merge-queue
 * entry and its auto-merge request.
 */
export interface QueueObservation {
  baseRefName: string;
  stackBaseRefName: string | null;
  queue: PrQueueEntryPayload | null;
  autoMerge: PrAutoMergePayload | null;
}

/** What a `queue` event compares. Not the estimate, which moves on its own. */
export const queueSummary = (observed: QueueObservation): PrQueueSummary => ({
  queued: observed.queue !== null,
  position: observed.queue?.position ?? null,
  autoMerge: observed.autoMerge !== null,
  state: observed.queue?.state ?? null,
  entryId: observed.queue?.entryId ?? null,
});

/**
 * THE identity of a PR's queue state (async-merge spec §3.10): its entry, place
 * and state, and its auto-merge request in full — never GitHub's estimate, which
 * moves on its own every tick. A change here is a `queue` event, and the status
 * payload's `queueRevision` is built from it, so the client's refetch and the
 * activity feed can never disagree about what counts as a change.
 */
export const queueIdentity = (observed: QueueObservation | null): string =>
  observed === null
    ? "none"
    : JSON.stringify([
        observed.queue === null
          ? null
          : [observed.queue.entryId, observed.queue.position, observed.queue.state],
        observed.autoMerge === null
          ? null
          : [observed.autoMerge.enabledAt, observed.autoMerge.method, observed.autoMerge.login],
      ]);

export const DEFAULT_QUEUE_BATCH_TIMEOUT_MS = 30_000;

/** How long a held MERGED transition waits for its own merge to settle. */
export const HELD_MERGE_RELEASE_MS = 2 * 60 * 1000;

export interface Poller {
  /**
   * An explicit (re)seed: when `baseline` actually differs (by headOid or
   * updatedAt) from what's currently tracked, resets the tracked observation and
   * seen baseline to match it — intended for the two genuinely-fresh moments only:
   * a PR's very first open, and `POST refresh`'s explicit re-track after a rebuild
   * ("I've seen the changes", see `statusBaseline`'s doc in `src/engine.ts`). Calling
   * this with the SAME baseline repeatedly only bumps the PR's last-access
   * time and never disturbs whatever the poller has since detected — but a
   * DIFFERING baseline always resets, which is exactly right for those two
   * moments and exactly WRONG for the routine repeat-access case below,
   * where the difference is never a real rebuild but `acknowledgeOwnUpdate`
   * having since advanced `updatedAt` (and checks/reviewers) past what a
   * session's own, never-changing `pr` snapshot still says. Callers other
   * than the two fresh moments should use `touch` instead.
   */
  track: (ref: PrRef, baseline: PrStatus) => void;
  /**
   * Called once per PR-scoped request — the routine, repeat-access
   * counterpart to `track`: marks the PR hot and, ONLY for a ref never
   * tracked before, seeds it exactly like `track` would (there is nothing
   * yet to clobber). For an ALREADY-tracked ref this only bumps the
   * last-access time — it never resets the tracked observation or baseline,
   * however much `baseline` (recomputed fresh off the session's own fields
   * on every call) happens to differ from what's currently tracked; see
   * `track`'s doc for why that difference must never trigger a reset here.
   *
   * A first-seen ref is also polled at once rather than an interval later:
   * its baseline can be a snapshot from an earlier run (the session cache
   * restores the session on open), so the PR may have moved since.
   */
  touch: (ref: PrRef, baseline: PrStatus) => void;
  /**
   * Resolves once a status fetch has finished since a first-seen `touch` —
   * the immediate check, or a later tick if that one hangs; failed fetches
   * count. Never waits on `onPoll`, and gives up after `settleTimeoutMs`.
   * Resolves at once for an untracked ref or a `track` seed. Never rejects.
   * `GET status` waits on it so the first answer after an open is GitHub's,
   * not the restored snapshot's.
   */
  settled: (ref: PrRef) => Promise<void>;
  /**
   * Forgets the account-scoped records of `refs`, as an account change forgets its own PRs':
   * for PRs that leave the identity serving them (`leavePr`: a switch, a re-route, the
   * default's migration within its change, before the reset that selects by record no
   * longer counts them). Bumps their epochs, so their reads in flight are dropped; a batch
   * that also reads other PRs keeps running for those (and every `ensure` joined to it).
   */
  forgetAccountState: (refs: readonly PrRef[]) => void;
  /** `ref` is skipped this tick: no account serves it, or that account is signed out. */
  skips: (ref: PrRef) => boolean;
  /** `account` serves no more (a removed identity's): its change no longer re-arms anything. */
  unwatchAccount: (account: Account) => void;
  /**
   * Forces an immediate poll tick for `ref` on demand (explicit tick seam for tests).
   */
  pollNow: (ref: PrRef) => Promise<void>;
  /**
   * Marks a purr-caused mutation as in flight for `ref`: from just before
   * the mutating `gh` call that changes the PR on GitHub, through
   * `endOwnMutation` (paired via a `finally`). While at least one is in
   * flight, generic activity drift is withheld at commit and reconciled when
   * `mutating` drops to 0, while typed events (head/base moves, reviews, checks)
   * remain live. A counter (paired `endOwnMutation` calls), so two overlapping
   * mutations on the same PR don't let the first one finishing re-arm diffing
   * while the second is still in flight. A no-op for an untracked ref.
   */
  beginOwnMutation: (ref: PrRef) => void;
  /** Ends one `beginOwnMutation` — always pair them (a `finally`), even when
   * the mutation itself failed: the window it protects closes either way. */
  endOwnMutation: (ref: PrRef) => void;
  /**
   * Reconciles one of purr's own mutations that completed with the poller.
   * Commits the full status snapshot using an observation handle allocated
   * before the acknowledgement re-read. Withholds generic activity drift, advances
   * the seen baseline, and holds any pending own merge transitions until their
   * outcome is known.
   */
  acknowledgeOwnUpdate: (
    handle: ObservationHandle,
    value: PrStatus,
    options?: { applyIf?: () => boolean },
  ) => Promise<boolean>;
  /** The refresh-indicator payload: drift last observed vs. the tracked baseline. */
  status: (ref: PrRef) => PrStatusPayload;
  /**
   * The header's CI-checks rollup, review state and lifecycle, last observed
   * by this SAME poll loop (`fetchStatus`'s checks/review/lifecycle, when the
   * caller computes them) — an empty rollup, an empty (all-`none`) review
   * state, and a null lifecycle for an untracked ref, never a `gh` call of
   * its own.
   */
  checks: (ref: PrRef) => PolledChecks;
  /**
   * GitHub's current head oid for `ref`, for the viewed-sync stale-head
   * guard. Served from the poller's last observation when it is fresh
   * (younger than the poll interval) — the common case, costing no `gh`
   * call — and otherwise fetched directly (also refreshing the tracked
   * observation, so back-to-back checks stay cheap). Rejects only when the
   * direct fetch does.
   */
  currentHeadOid: (ref: PrRef) => Promise<string>;
  /**
   * The tab indicator's feed: the poller's current observation for `ref` (status
   * or identity tier) plus its bounded, newest-first event ring (see `diffStatus`/
   * `pruneEvents`) — an empty snapshot and no events for an untracked/unobserved ref,
   * never a `gh` call of its own. Reading this does not keep the PR hot;
   * route-level `noteOpen`/`noteActivity` manage open tabs and heat instead.
   */
  activity: (ref: PrRef) => PrActivityPayload<PrStackSummaryRead, PrStackRead>;
  /**
   * The PRs currently selected as hot (via modern active leases or legacy
   * idle-window touched refs). The merge-operation reconciler watches exactly
   * these (async-merge spec §3.6).
   */
  watched: () => PrRef[];
  /**
   * Settles a held `MERGED` transition (async-merge spec §3.9): dropped when the
   * merge matches this op, published to the event ring otherwise.
   */
  releaseMerged: (ref: PrRef, opId: string, mergeCommitOid: string | null) => void;
  /**
   * Records whether `branch` merges through a queue (async-merge spec §3.10),
   * populated as `queueExists` resolves and kept until `effectiveTarget` moves.
   */
  recordQueueTarget: (ref: PrRef, branch: string, exists: boolean) => void;
  /** The effective target's queue status; null until read. */
  queueTarget: (ref: PrRef) => boolean | null;
  /**
   * Notes which PRs are currently open in any client window.
   * Expired after 10 minutes (openTtlMs); lists across windows are unioned.
   */
  noteOpen: (refs: PrRef[]) => void;
  /**
   * Notes the window's active PR tab: undefined if absent/legacy, null if visible
   * with no PR tab active, a PrRef when a PR tab is active. Switches the server
   * into modern mode for 5 minutes (modernModeTtlMs).
   */
  noteActivity: (active: PrRef | null | undefined) => void;
  /** Whether ref is currently hot (modern mode: active within 5m; legacy mode: touched within 5m). */
  isHot: (ref: PrRef) => boolean;
  /** Whether ref is currently considered open (listed within 10m). */
  isOpen: (ref: PrRef) => boolean;
  /** Returns all currently open PR refs. */
  open: () => PrRef[];
  /** Begins an observation sequence for a PR. */
  beginObservation: (ref: PrRef) => ObservationHandle;
  /** Ingests an observation outcome into the status or identity tier. */
  observe: ((
    handle: ObservationHandle,
    tier: "status",
    outcome: StatusObservationOutcome,
  ) => void) &
    ((handle: ObservationHandle, tier: "identity", outcome: IdentityObservationOutcome) => void);
  /** Returns the current atomic status record, or null if unobserved. */
  statusRecord: (ref: PrRef) => StatusRecord | null;
  /** The head oid the latest status observation saw upstream, or null if unobserved. */
  upstreamHead: (ref: PrRef) => string | null;
  /** Returns the current atomic identity record, or null if unobserved. */
  identityRecord: (ref: PrRef) => IdentityRecord | null;
  /** The identity tier for ensuring tab-strip metadata. */
  identityTier: IdentityTier;
  /** Cleans up every interval timer — nothing runs after this. */
  stop: () => void;
}

export const DEFAULT_SETTLE_TIMEOUT_MS = 5_000;
export const DEFAULT_IDLE_MS = 5 * 60 * 1000;
export const DEFAULT_OPEN_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_ACTIVE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_MODERN_MODE_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_ACTIVATION_THROTTLE_MS = 10_000;

export const defaultIntervalMs = (): number => {
  const raw = process.env.PURR_POLL_INTERVAL_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
};

export interface MergeClassification {
  held: HeldTransition[];
  ownMergeDropped: boolean;
}

export type HeldTransitionState = "pending-operation" | "awaiting-evidence";

export interface HeldTransition {
  event: PrActivityEvent;
  opId: string;
  observedAt: string;
  state?: HeldTransitionState;
  expectedCommit?: string | null;
}

export interface HeldTransitionEntry {
  event: PrActivityEvent;
  opId: string;
  observedAt: string;
  state: HeldTransitionState;
  expectedCommit?: string | null;
  timer: ReturnType<typeof setTimeout>;
  currency: CurrencyCheck;
}

export interface TrackedPr {
  /** The PR this entry tracks, for `watched()`. */
  ref: PrRef;
  baseline: PrStatus;
  lastAccess: number;
  /**
   * When a status check last finished, success or failure (the seed counts:
   * it is built from GitHub's answer). `settled` asks GitHub again only past
   * one interval of this, so a failing or rate-limited PR costs no extra calls.
   */
  checkedAt: number;
  timer: ReturnType<typeof setInterval>;
  /** True once a poll has failed since the last success — caps the log to once per streak. */
  errored: boolean;
  /**
   * A counter of purr's OWN mutations currently in flight for this PR (a
   * reply, resolve, submit, assignee change, … — see `beginOwnMutation`'s
   * doc). While positive, generic activity drift is withheld at commit and
   * reconciled when `mutating` drops to 0, while typed events remain live. A
   * counter, not a boolean: two concurrent mutations on the same PR must not
   * let the first one's `endOwnMutation` re-arm generic drift while the second
   * is still in flight.
   */
  mutating: number;
  /**
   * Own mutations begun so far, ever. A tick notes it before its fetch: a
   * mutation that began (and maybe ended) while the fetch was out shows as
   * a change here even after `mutating` is back to 0.
   */
  mutationsBegun: number;
  /** Whether generic drift (updatedAt !== baseline.updatedAt) was shown before mutating went 0->1. */
  genericDriftBeforeMutation?: boolean;
  /** The queue batch's last answer for this PR; null until the first one (§3.10). */
  queue: QueueObservation | null;
  /** The effective target `queueTarget` was read for; null until read. */
  queueTargetFor: string | null;
  queueTarget: boolean | null;
  /** `mutationsBegun` when the queue was last observed: an own mutation since then owns the change. */
  queueMutationsSeen: number;
  /** Resolves on the first status fetch to finish after a first-seen `touch`; already resolved for a `track` seed. */
  fetched: Promise<void>;
  markFetched: () => void;
}

export interface TierAttemptRecord {
  consecutiveErrors: number;
  nextAttemptAt: number | null;
  lastAttempt: LastAttemptInfo | null;
}

export type IdentityAttemptOutcome =
  | { kind: "ok" | "not-found"; remaining?: number | null; resetAt?: string; at?: number }
  | { kind: "error"; message?: string; remaining?: number | null; resetAt?: string; at?: number }
  | {
      kind: "rate-limited";
      resetAtMs: number;
      resetAt?: string;
      remaining?: number | null;
      at?: number;
    }
  | {
      kind: "budget";
      resetAtMs: number;
      resetAt?: string;
      remaining?: number | null;
      at?: number;
    }
  | { kind: "offline"; remaining?: number | null; at?: number };

export const toTierAttemptRecord = (
  prev: TierAttemptRecord | undefined,
  outcome: IdentityAttemptOutcome,
  current: number,
): TierAttemptRecord => {
  const remaining = outcome.remaining ?? null;
  if (outcome.kind === "ok" || outcome.kind === "not-found") {
    return {
      consecutiveErrors: 0,
      nextAttemptAt: current + 5 * 60 * 1000,
      lastAttempt: {
        kind: outcome.kind,
        at: current,
        remaining,
        ...(outcome.resetAt !== undefined ? { resetAt: outcome.resetAt } : {}),
      },
    };
  }
  if (outcome.kind === "rate-limited" || outcome.kind === "budget") {
    return {
      consecutiveErrors: prev?.consecutiveErrors ?? 0,
      nextAttemptAt: outcome.resetAtMs,
      lastAttempt: {
        kind: outcome.kind,
        at: current,
        resetAt: outcome.resetAt,
        remaining,
      },
    };
  }
  const errors = (prev?.consecutiveErrors ?? 0) + 1;
  const backoffMs = errors === 1 ? 30 * 1000 : errors === 2 ? 2 * 60 * 1000 : 10 * 60 * 1000;
  return {
    consecutiveErrors: errors,
    nextAttemptAt: current + backoffMs,
    lastAttempt: {
      kind: outcome.kind,
      at: current,
      remaining,
      ...("message" in outcome && outcome.message !== undefined
        ? { message: outcome.message }
        : {}),
      ...("resetAt" in outcome && outcome.resetAt !== undefined
        ? { resetAt: outcome.resetAt }
        : {}),
    },
  };
};
