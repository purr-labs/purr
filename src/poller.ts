// Background polling of open PRs for upstream changes (new commits, pushed
// comments, anything that moves `updatedAt`) — the data behind the
// refresh-indicator badge on the Header's Refresh button.
//
// Polling is scoped to PRs that have actually been touched recently: every
// PR-scoped request calls `track`, which both (re)seeds the baseline a PR's
// session was built from and marks the PR "hot". A tick that finds a PR has
// gone untouched for longer than `idleMs` skips the `gh` call entirely — a
// long-lived server never spends `gh` calls on abandoned tabs, however many
// PRs it has ever opened.

import { refKey, type PrRef } from "./sessions.ts";
import { terminalSafe } from "./terminalText.ts";
import type { Account } from "./account/account.ts";
import type {
  AssigneePayload,
  ChecksOverallState,
  ChecksRollupPayload,
  MergeableState,
  MergeStateStatus,
  PrActivityEvent,
  PrActivityPayload,
  PrChecksPayload,
  PrGithubState,
  PrAutoMergePayload,
  PrLifecyclePayload,
  PrQueueEntryPayload,
  PrQueueSummary,
  PrStatusPayload,
  ReviewerState,
  ReviewStatePayload,
} from "@purr/api-types";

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
}

const EMPTY_CHECKS: ChecksRollupPayload = { overall: "none", checks: [] };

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
const SUBMITTED_REVIEW_STATES: ReadonlySet<ReviewerState> = new Set([
  "APPROVED",
  "CHANGES_REQUESTED",
  "COMMENTED",
  "DISMISSED",
]);

const EMPTY_REVIEW: ReviewStatePayload = {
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

const EMPTY_LIFECYCLE: PrLifecyclePayload = { merged: null, closedAt: null };

/**
 * Diffs two consecutive polls of the SAME PR into the typed events the tab
 * indicator's activity feed shows — pure and exported for direct testing.
 * `at` is the caller's observation time (the poll tick), not re-derived
 * here, so tests can pin it. Order mirrors the design doc's table:
 *
 * - `commits`: `headOid` moved (covers an ordinary push AND a force-push
 *   alike — the poller only ever sees the oid, never a commit count, so the
 *   two are indistinguishable from this data alone; both read as one event).
 * - `retarget`: `baseRefName` moved — GitHub's cascade retarget when the
 *   stack layer below merges, or a manual base change. Only ever fires when
 *   BOTH sides carry the field, so a fixture or an old `gh` that never
 *   answers it cannot manufacture a retarget out of nothing.
 * - `review`: a login's state moved TO one of `SUBMITTED_REVIEW_STATES` from
 *   something else (absent, `REQUESTED`, or a different submitted state —
 *   e.g. a re-review changing COMMENTED to APPROVED counts), OR the state
 *   stayed the same submitted state but `reviewedCommitOid` moved — a
 *   re-approval at a NEW head after a force-push (approve at A, force-push
 *   makes it `stale`, re-approve at B — `state` never stops being APPROVED,
 *   but `reviewedCommitOid` A→B is unmistakably a fresh review action, and
 *   `stale` flipping back to false is exactly its effect, never an
 *   independent signal on its own — see `stale`'s own doc in
 *   `computeReviewers`, which only ever changes as a function of headOid and
 *   `reviewedCommitOid`.
 * - `review_requested`: a login's state moved TO `REQUESTED` from something
 *   else (absent, or a prior submitted state re-asked).
 * - `checks`: the rollup's overall state flipped (missing reads as `none`,
 *   matching `EMPTY_CHECKS`).
 * - `state`: `prState` and/or `isDraft` each fired independently — a PR can
 *   in principle flip both in one poll (rare), and each gets its own event
 *   rather than picking one arbitrarily.
 * - `activity`: `updatedAt` moved and none of the above explains it — the
 *   generic "something happened" fallback (comments, labels, edits).
 *
 * Multiple events can fire from one diff (e.g. new commits alongside a
 * checks flip); `activity` only fires when NOTHING else already did.
 *
 * Composed with the tab-activity fixer's "re-approval with unchanged
 * verdict never fires" fix: reviewer state now lives under `PrStatus.review`
 * (`prev.review?.reviewers`/`next.review?.reviewers`, relocated here for the
 * review-state layer), and the per-login loop below diffs BOTH primitives a
 * `ReviewStatePayload` is actually built from — `state` (which bucket:
 * `approvedBy`/`changesRequestedBy`/etc.) and `reviewedCommitOid` (which
 * `stale` is a pure function of, together with `headOid` — see
 * `computeReviewers`'s own doc). A decision-level diff of `approvedBy`/
 * `changesRequestedBy` SETS was considered instead, but adds no case these
 * two don't already cover: any change to those derived sets traces back to
 * some reviewer's `state` moving between buckets (caught by the `state`
 * comparison), and a same-bucket re-approval after a force-push changes
 * `reviewedCommitOid` without changing set membership at all (caught by the
 * `reviewedCommitOid` comparison, which is exactly what a bare set diff
 * would miss) — so this per-login pair *is* the `ReviewStatePayload`-level
 * diff, not a narrower stand-in for one. Likewise `stale` itself is never
 * diffed directly: it's `reviewedCommitOid !== headOid`, so it can only flip
 * independently of `reviewedCommitOid` when `headOid` moves, which the
 * `commits` event above already reports (see the "staleness flipping ALONE"
 * test in poller.test.ts).
 */
export const diffStatus = (prev: PrStatus, next: PrStatus, at: string): PrActivityEvent[] => {
  const events: PrActivityEvent[] = [];

  if (next.headOid !== prev.headOid) {
    events.push({ type: "commits", at, from: prev.headOid, to: next.headOid });
  }

  if (
    prev.baseRefName !== undefined &&
    next.baseRefName !== undefined &&
    next.baseRefName !== prev.baseRefName
  ) {
    events.push({ type: "retarget", at, from: prev.baseRefName, to: next.baseRefName });
  }

  const prevByLogin = new Map((prev.review?.reviewers ?? []).map((r) => [r.login, r] as const));
  for (const reviewer of next.review?.reviewers ?? []) {
    const before = prevByLogin.get(reviewer.login);
    if (SUBMITTED_REVIEW_STATES.has(reviewer.state)) {
      const isNewReview =
        !before ||
        before.state !== reviewer.state ||
        before.reviewedCommitOid !== reviewer.reviewedCommitOid;
      if (isNewReview) {
        events.push({ type: "review", at, login: reviewer.login, state: reviewer.state });
      }
    } else if (reviewer.state === "REQUESTED" && (!before || before.state !== "REQUESTED")) {
      events.push({ type: "review_requested", at, login: reviewer.login });
    }
  }

  const prevOverall: ChecksOverallState = prev.checks?.overall ?? "none";
  const nextOverall: ChecksOverallState = next.checks?.overall ?? "none";
  if (nextOverall !== prevOverall) {
    events.push({ type: "checks", at, from: prevOverall, to: nextOverall });
  }

  if (next.prState !== undefined && next.prState !== prev.prState) {
    events.push({ type: "state", at, from: prev.prState ?? "OPEN", to: next.prState });
  }
  if (next.isDraft !== undefined && next.isDraft !== prev.isDraft) {
    events.push({
      type: "state",
      at,
      from: (prev.isDraft ?? false) ? "draft" : "ready",
      to: next.isDraft ? "draft" : "ready",
    });
  }

  if (events.length === 0 && next.updatedAt !== prev.updatedAt) {
    events.push({ type: "activity", at });
  }

  return events;
};

/** The activity ring's cap — old enough that a tab's tooltip never needs to
 * scroll, new enough that a long-idle-then-reopened tab isn't buried. */
export const MAX_ACTIVITY_EVENTS = 50;

/** Events older than this are dropped on every append — see `pruneEvents`. */
export const ACTIVITY_EVENT_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * Applies the ring's bound: drops events older than `ACTIVITY_EVENT_TTL_MS`
 * (relative to `now`), then caps at `MAX_ACTIVITY_EVENTS` — `events` is
 * assumed newest-first already, so the cap simply truncates the tail.
 * Exported for direct unit-testing.
 */
export const pruneEvents = (events: readonly PrActivityEvent[], now: number): PrActivityEvent[] =>
  events
    .filter((event) => now - Date.parse(event.at) <= ACTIVITY_EVENT_TTL_MS)
    .slice(0, MAX_ACTIVITY_EVENTS);

/**
 * What the merge-operation records say about purr's own merge of a PR
 * (async-merge spec §3.9): one still running, or one that settled `merged`
 * recently, with its merge commit.
 */
export type OwnMergeState =
  | { opId: string; settled: false }
  | { opId: string; settled: true; mergeCommitOid: string | null };

export interface PollerDeps {
  account?: Account;
  /** `gh pr view --json headRefOid,updatedAt`, faked in tests. */
  fetchStatus: (ref: PrRef) => Promise<PrStatus>;
  /** How often a hot PR is re-polled. Defaults to `PURR_POLL_INTERVAL_MS`, or 60s. */
  intervalMs?: number;
  /** A PR untouched by a request for longer than this is skipped by a tick. */
  idleMs?: number;
  /** Called at most once per PR per failure streak — never crashes the poller. */
  log?: (message: string) => void;
  /**
   * Called on every scheduled poll tick that successfully fetches status.
   * Runs before diffStatus. Errors are caught and do not crash the poller.
   */
  onPoll?: (ref: PrRef, prev: PrStatus, next: PrStatus) => void | Promise<void>;
  /**
   * Asked before a `MERGED` transition is published: purr's own merge of this
   * PR, from any process's records. A running one holds the transition until
   * `releaseMerged`; a settled one decides it at once (async-merge spec §3.9).
   */
  ownMergeState?: (ref: PrRef) => Promise<OwnMergeState | null>;
  /**
   * ONE batched read per tick of every watched PR's queue entry, auto-merge and
   * targets, keyed by `refKey` (async-merge spec §3.10). A PR missing from the
   * answer keeps its last observation.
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
   * Runs after overlapped checks, so purr's own mutations are excluded.
   */
  onDiff?: (ref: PrRef) => void | Promise<void>;
  /** The longest `settled` waits for a first-seen check. Defaults to 5s. */
  settleTimeoutMs?: number;
}

/**
 * One PR's answer from the poller's queue batch (async-merge spec §3.10):
 * its base, its stack's trunk (the effective target when present), its queue
 * entry and its auto-merge request.
 */
export interface QueueObservation {
  baseRefName: string;
  stackBaseRefName: string | null;
  queue: PrQueueEntryPayload | null;
  autoMerge: PrAutoMergePayload | null;
}

/** What a `queue` event compares. Not the estimate, which moves on its own. */
const queueSummary = (observed: QueueObservation): PrQueueSummary => ({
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
const queueIdentity = (observed: QueueObservation | null): string =>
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

const DEFAULT_QUEUE_BATCH_TIMEOUT_MS = 30_000;

/** How long a held MERGED transition waits for its own merge to settle. */
export const HELD_MERGE_RELEASE_MS = 2 * 60 * 1000;

export interface Poller {
  /**
   * An explicit (re)seed: when `baseline` actually differs (by headOid or
   * updatedAt) from what's currently tracked, resets `latest` to match it —
   * intended for the two genuinely-fresh moments only: a PR's very first
   * open, and `POST refresh`'s explicit re-track after a rebuild ("I've seen
   * the changes", see `statusBaseline`'s doc in `src/server.ts`). Calling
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
   * last-access time — it never resets `latest`/`baseline`, however much
   * `baseline` (recomputed fresh off the session's own fields on every call)
   * happens to differ from what's currently tracked; see `track`'s doc for
   * why that difference must never trigger a reset here.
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
   * Forces an immediate poll tick for `ref` on demand (explicit tick seam for tests).
   */
  pollNow: (ref: PrRef) => Promise<void>;
  /**
   * Marks a purr-caused mutation as in flight for `ref`: from just before
   * the mutating `gh` call that changes the PR on GitHub, through
   * `acknowledgeOwnUpdate` reconciling the result. While at least one is in
   * flight, a scheduled poll tick that resolves in that window folds its
   * observation into `latest` as a silent reseed instead of diffing it —
   * see `pollOnce`'s own doc for the race this closes. A counter (paired
   * `endOwnMutation` calls), so two overlapping mutations on the same PR
   * don't let the first one finishing re-arm diffing while the second is
   * still in flight. A no-op for an untracked ref — nothing to protect yet.
   */
  beginOwnMutation: (ref: PrRef) => void;
  /** Ends one `beginOwnMutation` — always pair them (a `finally`), even when
   * the mutation itself failed: the window it protects closes either way. */
  endOwnMutation: (ref: PrRef) => void;
  /**
   * Called after one of purr's own mutations that bumps the PR's
   * `updatedAt` without moving `headRefOid` (a published reply, resolve/
   * unresolve, a conversation comment, a submitted review). Advances BOTH
   * the baseline's and the latest-observed `updatedAt` to `updatedAt` — the
   * real value GitHub just assigned — so this self-caused bump is never
   * flagged as upstream drift. `headOid` on both sides is left untouched,
   * so any head-move drift already detected (real, unrelated upstream
   * activity) survives exactly as it was. A no-op for an untracked ref.
   */
  acknowledgeOwnUpdate: (
    ref: PrRef,
    updatedAt: string,
    /**
     * The piggybacked fields the caller's own refetch just observed — every
     * optional member of `PrStatus` except the two this call takes/pins
     * explicitly, so adding a field to `PrStatus` (mergeability, most
     * recently) can never leave `acknowledgeOwnUpdate` silently unable to
     * carry it.
     */
    extra?: Omit<PrStatus, "headOid" | "updatedAt">,
  ) => void;
  /** The refresh-indicator payload: drift last observed vs. the tracked baseline. */
  status: (ref: PrRef) => PrStatusPayload;
  /**
   * The header's CI-checks rollup, review state and lifecycle, last observed
   * by this SAME poll loop (`fetchStatus`'s checks/review/lifecycle, when the
   * caller computes them) — an empty rollup, an empty (all-`none`) review
   * state, and a null lifecycle for an untracked ref, never a `gh` call of
   * its own.
   */
  checks: (ref: PrRef) => PrChecksPayload;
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
   * The tab indicator's feed: the poller's current snapshot for `ref` plus
   * its bounded, newest-first event ring (see `diffStatus`/`pruneEvents`) —
   * an empty snapshot and no events for an untracked ref, never a `gh` call
   * of its own. Reading this for an ALREADY-tracked ref also keeps it hot
   * (bumps `lastAccess`, same as `touch`) — the one cost `GET /api/activity`
   * spends: an open tab's PR stays hot for as long as its tab is open.
   */
  activity: (ref: PrRef) => PrActivityPayload;
  /**
   * The PRs this process currently shows: tracked and touched within the idle
   * window. The merge-operation reconciler watches exactly these (async-merge
   * spec §3.6).
   */
  watched: () => PrRef[];
  /**
   * Settles a held `MERGED` transition (async-merge spec §3.9): dropped when the
   * op's merge commit is the one the PR merged with (the user's own merge,
   * notified by its own settle path), else published as ordinary activity with
   * `at` = now and `observedAt` = when the poller first saw it.
   */
  releaseMerged: (ref: PrRef, opId: string, mergeCommitOid: string | null) => void;
  /** A box read's own answer to "does the effective target have a queue" (async-merge spec §3.10). */
  recordQueueTarget: (ref: PrRef, target: string, exists: boolean) => void;
  /** The effective target's queue status; null until read. */
  queueTarget: (ref: PrRef) => boolean | null;
  /** Clears every interval. Call on server shutdown to avoid leaking timers. */
  stop: () => void;
}

const DEFAULT_SETTLE_TIMEOUT_MS = 5_000;

/** Any PR untouched for 5 minutes is idle — cheap to check, avoids unbounded `gh` calls. */
const DEFAULT_IDLE_MS = 5 * 60 * 1000;

export const defaultIntervalMs = (): number => {
  const raw = process.env.PURR_POLL_INTERVAL_MS;
  const parsed = raw ? Number(raw) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 60_000;
};

interface HeldTransition {
  event: PrActivityEvent;
  opId: string;
  observedAt: string;
  timer: ReturnType<typeof setTimeout>;
}

interface TrackedPr {
  /** The PR this entry tracks, for `watched()`. */
  ref: PrRef;
  /** MERGED transitions waiting on purr's own merge to settle (§3.9). */
  held: HeldTransition[];
  baseline: PrStatus;
  /** The freshest status the poller has observed; equals `baseline` until a poll sees drift. */
  latest: PrStatus;
  /** When `latest` was observed — at track time (off a just-built session) or a successful poll. */
  latestAt: number;
  lastAccess: number;
  timer: ReturnType<typeof setInterval>;
  /** True once a poll has failed since the last success — caps the log to once per streak. */
  errored: boolean;
  /**
   * The typed-events ring behind the tab indicator's activity feed, newest
   * first — appended to only by a successful `pollOnce`'s `diffStatus` (see
   * its doc); `track`/`touch`/`acknowledgeOwnUpdate` never touch it. A fresh
   * `seed` (a genuinely new baseline: first-ever open, or a refresh rebuild)
   * always starts this empty — the two moments `track`'s own doc calls
   * "genuinely fresh" are exactly the moments there is nothing yet to log,
   * and a refresh is the user's own explicit "I've seen it", so clearing the
   * log alongside the drift badge is the same acknowledgment, not a second one.
   */
  events: PrActivityEvent[];
  /**
   * A counter of purr's OWN mutations currently in flight for this PR (a
   * reply, resolve, submit, assignee change, … — see `beginOwnMutation`'s
   * doc). While positive, a scheduled `pollOnce` tick that resolves DURING
   * the window between the mutation landing on GitHub and
   * `acknowledgeOwnUpdate` reconciling it is silently folded into `latest`
   * as a reseed rather than diffed — otherwise that independent tick can
   * observe the user's own `updatedAt` bump (or the reviewer-state change a
   * submitted review just made) FIRST and log it as upstream drift, which
   * then toasts the user for their own action (only `activity` events are
   * excluded from the active-PR toast). A counter, not a boolean: two
   * concurrent mutations on the same PR must not let the first one's
   * `endOwnMutation` re-arm diffing while the second is still in flight.
   */
  mutating: number;
  /**
   * `Date.now()` when `mutating` first went 0→1 (the WHOLE window's start,
   * not each nested `beginOwnMutation`) — null while `mutating` is 0.
   * `acknowledgeOwnUpdate` uses this to purge any event that slipped into
   * the ring with an `at` inside the window despite the guard above (belt
   * and suspenders for a race this narrow: JS's single-threaded microtask
   * ordering makes it exceedingly unlikely in practice, but not provably
   * impossible against every ordering).
   */
  mutationStartedAt: number | null;
  /**
   * Own mutations begun so far, ever. A tick notes it before its fetch: a
   * mutation that began (and maybe ended) while the fetch was out shows as
   * a change here even after `mutating` is back to 0.
   */
  mutationsBegun: number;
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

/** Whether a MERGED transition is the user's own merge with this commit (§3.9). */
const isOwnMerge = (state: TrackedPr, mergeCommitOid: string | null): boolean =>
  mergeCommitOid !== null && state.latest.lifecycle?.merged?.commitOid === mergeCommitOid;

export const createPoller = (deps: PollerDeps): Poller => {
  const acct = deps.account;
  const isSignedOut = (): boolean => acct?.state().kind === "signed-out";
  const intervalMs = deps.intervalMs ?? defaultIntervalMs();
  const idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  const settleTimeoutMs = deps.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
  const log = deps.log ?? ((message: string) => console.error(terminalSafe(message)));
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 tracked PR poller records
  const tracked = new Map<string, TrackedPr>();
  /** In-flight direct fetches for `currentHeadOid`, single-flighted per PR key. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 in-flight head fetches
  const headFetches = new Map<string, Promise<PrStatus>>();

  // A tracked PR's `setInterval` stays armed for as long as it's tracked,
  // even while idle — a tick just becomes a cheap no-op (the lastAccess
  // check below) rather than a `gh` call. Deliberate: PRs are never
  // explicitly closed server-side (see sessions.ts), so there is no clean
  // hook to clear the timer itself, only to skip its work. The cost is one
  // no-op wakeup per idle PR per interval, which is negligible next to the
  // `gh` calls it's saving.
  /** Ops that settled recently, so a hook read that raced the settlement is not held. */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 settled merge operations
  const released = new Map<string, { mergeCommitOid: string | null; at: number }>();

  /** The queue batch's recurring interval (§3.10): one per poller, armed with the first PR. */
  let queueTimer: ReturnType<typeof setInterval> | null = null;
  /** When the in-flight queue batch started; null when none is in flight. */
  let queueBatchStartedAt: number | null = null;
  /** Bumped per batch, so an abandoned batch's late answer is discarded. */
  let queueBatchGeneration = 0;
  /** Latch: log a queue batch failure once until a batch succeeds (like pollOnce's errored). */
  let queueBatchErrored = false;
  /** Aborts the in-flight batch's read when it is abandoned or the poller stops. */
  let queueBatchAbort: AbortController | null = null;
  const queueBatchTimeoutMs = deps.queueBatchTimeoutMs ?? DEFAULT_QUEUE_BATCH_TIMEOUT_MS;

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 in-flight queue lookups
  const inFlightQueueLookups = new Set<string>();

  const watchedStates = (): TrackedPr[] =>
    [...tracked.values()].filter((state) => Date.now() - state.lastAccess < idleMs);

  const recordQueueTarget = (ref: PrRef, target: string, exists: boolean): void => {
    const state = tracked.get(refKey(ref));
    if (!state) return;
    state.queueTarget = exists;
    state.queueTargetFor = target;
  };

  const triggerQueueTargetLookup = (state: TrackedPr, target: string): void => {
    if (deps.queueExists === undefined || isSignedOut()) return;
    if (state.queueTargetFor === target) return;
    const key = refKey(state.ref);
    if (inFlightQueueLookups.has(key)) return;
    inFlightQueueLookups.add(key);
    void (async () => {
      try {
        const exists = await deps.queueExists!(state.ref, target);
        recordQueueTarget(state.ref, target, exists);
      } catch {
        // Left unread: later batches ask again when target still differs
      } finally {
        inFlightQueueLookups.delete(key);
      }
    })();
  };

  const applyQueueObservation = async (
    state: TrackedPr,
    observed: QueueObservation,
  ): Promise<void> => {
    const previous = state.queue;
    state.queue = observed;
    const effectiveTarget = observed.stackBaseRefName ?? observed.baseRefName;
    if (effectiveTarget !== state.queueTargetFor) {
      triggerQueueTargetLookup(state, effectiveTarget);
    }
    // The two-part own-mutation rule for the queue channel (mirroring pollOnce/acknowledgeOwnUpdate):
    // Part 2: the first answer after an own mutation reseeds instead of diffing. A change caused by
    // purr's own mutation (an enqueue, a dequeue) is folded in silently without appending a spurious
    // "queue" event — whether the mutation is still running or landed between two queue ticks.
    const ownChange = state.mutating > 0 || state.mutationsBegun !== state.queueMutationsSeen;
    state.queueMutationsSeen = state.mutationsBegun;
    if (previous !== null && !ownChange) {
      const from = queueSummary(previous);
      const to = queueSummary(observed);
      if (queueIdentity(previous) !== queueIdentity(observed)) {
        const now = Date.now();
        state.events = pruneEvents(
          [{ type: "queue", at: new Date(now).toISOString(), from, to }, ...state.events],
          now,
        );
      }
    }
  };

  let promptQueuePending = false;
  let promptQueueFollowup = false;
  const triggerPromptQueue = (): void => {
    if (deps.fetchQueueStatus === undefined) return;
    if (queueBatchStartedAt !== null) {
      promptQueueFollowup = true;
      return;
    }
    if (promptQueuePending) return;
    promptQueuePending = true;
    queueMicrotask(() => {
      promptQueuePending = false;
      void queueTick();
    });
  };

  const queueTick = async (): Promise<void> => {
    if (deps.fetchQueueStatus === undefined || isSignedOut()) return;
    // A batch older than its deadline is abandoned, never waited on forever: a
    // read that hangs must not stop queue observation for every PR (§3.10).
    if (queueBatchStartedAt !== null) {
      if (Date.now() - queueBatchStartedAt < queueBatchTimeoutMs) return;
      log("purr: merge-queue status read timed out; reading again");
      queueBatchAbort?.abort();
    }
    const states = watchedStates();
    if (states.length === 0) return;
    const snapshots = new Map<TrackedPr, { busyAtStart: boolean; begunAtStart: number }>();
    for (const state of states) {
      snapshots.set(state, {
        busyAtStart: state.mutating > 0,
        begunAtStart: state.mutationsBegun,
      });
    }
    const generation = ++queueBatchGeneration;
    queueBatchStartedAt = Date.now();
    const abort = new AbortController();
    queueBatchAbort = abort;
    try {
      const answers = await deps.fetchQueueStatus(
        states.map((state) => state.ref),
        abort.signal,
      );
      if (generation !== queueBatchGeneration) return; // abandoned: a newer batch owns state
      await Promise.all(
        states.map(async (state) => {
          // Part 1 of the queue channel's own-mutation rule: drop an overlapped answer. If an own
          // mutation was in flight when the batch started, began while the fetch was out, or is in flight
          // now, this batch's answer may be pre-mutation or racing the mutation — discard it.
          const snapshot = snapshots.get(state);
          const overlapped =
            snapshot !== undefined &&
            (snapshot.busyAtStart ||
              state.mutating > 0 ||
              state.mutationsBegun !== snapshot.begunAtStart);
          if (overlapped) return;
          const observed = answers.get(refKey(state.ref));
          if (observed !== undefined) await applyQueueObservation(state, observed);
        }),
      );
      queueBatchErrored = false;
    } catch (error) {
      if (generation === queueBatchGeneration) {
        if (!queueBatchErrored) {
          queueBatchErrored = true;
          const message = error instanceof Error ? error.message : String(error);
          log(`purr: merge-queue status failed: ${message}`);
        }
      }
    } finally {
      if (generation === queueBatchGeneration) {
        queueBatchStartedAt = null;
        if (promptQueueFollowup) {
          promptQueueFollowup = false;
          triggerPromptQueue();
        }
      }
    }
  };

  const publishHeld = (state: TrackedPr, held: HeldTransition): void => {
    if (held.event.type !== "state") return;
    const now = Date.now();
    state.events = pruneEvents(
      [
        { ...held.event, at: new Date(now).toISOString(), observedAt: held.observedAt },
        ...state.events,
      ],
      now,
    );
  };

  const settleHeld = (state: TrackedPr, opId: string, mergeCommitOid: string | null): void => {
    const [mine, others] = [
      state.held.filter((held) => held.opId === opId),
      state.held.filter((held) => held.opId !== opId),
    ];
    state.held = others;
    for (const held of mine) {
      clearTimeout(held.timer);
      if (!isOwnMerge(state, mergeCommitOid)) publishHeld(state, held);
    }
  };

  /**
   * Splits out `MERGED` transitions purr's own merge may own (async-merge spec
   * §3.9): held while that merge runs, dropped when it already settled with this
   * commit, kept otherwise.
   */
  const withOwnMergesHeld = async (
    ref: PrRef,
    state: TrackedPr,
    events: PrActivityEvent[],
  ): Promise<PrActivityEvent[]> => {
    if (deps.ownMergeState === undefined) return events;
    const kept: PrActivityEvent[] = [];
    for (const event of events) {
      if (event.type !== "state" || event.to !== "MERGED") {
        kept.push(event);
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- at most one MERGED transition per poll
      const own = await deps.ownMergeState(ref).catch(() => null);
      if (own === null) {
        kept.push(event);
      } else if (own.settled) {
        if (!isOwnMerge(state, own.mergeCommitOid)) kept.push(event);
      } else {
        const held: HeldTransition = {
          event,
          opId: own.opId,
          observedAt: event.at,
          timer: setTimeout(() => settleHeld(state, own.opId, null), HELD_MERGE_RELEASE_MS),
        };
        state.held.push(held);
        // The op may have settled while the hook was reading an older picture.
        const settled = released.get(own.opId);
        if (settled !== undefined) settleHeld(state, own.opId, settled.mergeCommitOid);
      }
    }
    return kept;
  };

  const pollOnce = async (ref: PrRef, key: string): Promise<void> => {
    if (isSignedOut()) return;
    const state = tracked.get(key);
    if (!state) return; // stopped/evicted between scheduling and firing
    if (Date.now() - state.lastAccess >= idleMs) return; // idle: no `gh` call
    try {
      const previous = state.latest;
      // Whether an own mutation overlaps this tick, at any point of its fetch.
      const busyAtStart = state.mutating > 0;
      const begunAtStart = state.mutationsBegun;
      const fetched = await deps.fetchStatus(ref);
      state.errored = false;
      // One of purr's OWN mutations overlapped this tick's fetch — in flight
      // at its start, now, or begun and ended while it was out (an async `gh`
      // lets a tick straddle a mutation's end; see `beginOwnMutation`'s doc).
      // The observation is dropped, never diffed or kept: it may predate the
      // mutation, and keeping it would undo what `acknowledgeOwnUpdate`
      // recorded, then let the next tick log the user's own action as
      // upstream drift. Diffing it instead could see the user's own
      // `updatedAt`/reviewer-state change FIRST and toast them for it. The
      // next tick reads GitHub afresh against the acknowledged state.
      const overlapped = busyAtStart || state.mutating > 0 || state.mutationsBegun !== begunAtStart;
      if (!overlapped) {
        state.latestAt = Date.now();
        state.latest = fetched;
      }
      state.markFetched();
      if (deps.onPoll) {
        try {
          await deps.onPoll(ref, previous, fetched);
        } catch {
          // Poller hook errors must never crash the poller
        }
      }
      if (overlapped) return;
      const at = new Date(state.latestAt).toISOString();
      const events = await withOwnMergesHeld(ref, state, diffStatus(previous, state.latest, at));
      if (events.length > 0) {
        state.events = pruneEvents([...events, ...state.events], state.latestAt);
      }
      if (state.latest.updatedAt !== previous.updatedAt) {
        if (deps.onDiff) {
          try {
            await deps.onDiff(ref);
          } catch {
            // Poller hook errors must never crash the poller
          }
        }
      }
    } catch (error) {
      // `latest` is left as the last known-good value; `status()` reports that.
      state.markFetched();
      if (!state.errored) {
        state.errored = true;
        const detail = error instanceof Error ? error.message : String(error);
        log(`purr: poll failed for ${key}: ${detail}`);
      }
    }
  };

  /** The unconditional (re)seed shared by `track`'s fresh-baseline case and `touch`'s first-ever-seen case. */
  const seed = (
    ref: PrRef,
    key: string,
    baseline: PrStatus,
    existing: TrackedPr | undefined,
  ): void => {
    const now = Date.now();
    if (existing) clearInterval(existing.timer);
    const timer = setInterval(() => {
      void pollOnce(ref, key);
    }, intervalMs);
    if (queueTimer === null && deps.fetchQueueStatus !== undefined) {
      queueTimer = setInterval(() => {
        void queueTick();
      }, intervalMs);
    }
    const { promise: fetched, resolve: markFetched } = Promise.withResolvers<void>();
    tracked.set(key, {
      ref,
      held: [],
      baseline,
      latest: baseline,
      latestAt: now,
      lastAccess: now,
      timer,
      errored: false,
      events: [],
      mutating: 0,
      mutationStartedAt: null,
      mutationsBegun: 0,
      queue: existing?.queue ?? null,
      queueTargetFor: existing?.queueTargetFor ?? null,
      queueTarget: existing?.queueTarget ?? null,
      queueMutationsSeen: existing?.queueMutationsSeen ?? 0,
      fetched,
      markFetched,
    });
  };

  return {
    track: (ref, baseline) => {
      const key = refKey(ref);
      const existing = tracked.get(key);
      const isFreshBaseline =
        !existing ||
        existing.baseline.headOid !== baseline.headOid ||
        existing.baseline.updatedAt !== baseline.updatedAt;
      if (!isFreshBaseline) {
        existing.lastAccess = Date.now();
        return;
      }
      seed(ref, key, baseline, existing);
      // Its baseline was just read from GitHub: nothing to wait for.
      tracked.get(key)?.markFetched();
    },

    touch: (ref, baseline) => {
      const key = refKey(ref);
      const existing = tracked.get(key);
      if (existing) {
        existing.lastAccess = Date.now();
        return;
      }
      seed(ref, key, baseline, undefined);
      void pollOnce(ref, key);
      triggerPromptQueue();
    },

    settled: (ref) => {
      if (isSignedOut()) return Promise.resolve();
      const state = tracked.get(refKey(ref));
      if (!state) return Promise.resolve();
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, settleTimeoutMs);
        timer.unref();
        void state.fetched.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },

    pollNow: (ref) => pollOnce(ref, refKey(ref)),

    beginOwnMutation: (ref) => {
      const state = tracked.get(refKey(ref));
      if (!state) return;
      if (state.mutating === 0) state.mutationStartedAt = Date.now();
      state.mutating += 1;
      state.mutationsBegun += 1;
    },

    endOwnMutation: (ref) => {
      const state = tracked.get(refKey(ref));
      if (!state || state.mutating === 0) return;
      state.mutating -= 1;
      if (state.mutating === 0) state.mutationStartedAt = null;
    },

    acknowledgeOwnUpdate: (ref, updatedAt, extra) => {
      const state = tracked.get(refKey(ref));
      if (!state) return;
      state.baseline = { ...state.baseline, updatedAt };
      state.latest = { ...state.latest, updatedAt, ...extra };
      // Belt-and-suspenders (see `mutationStartedAt`'s doc): drop any event
      // that landed in the ring at or after the mutation window's start —
      // it can only be an artifact of this same mutation, never independent
      // upstream activity, since `pollOnce` already skips diffing entirely
      // while `mutating > 0`.
      const { mutationStartedAt } = state;
      if (mutationStartedAt !== null) {
        state.events = state.events.filter((event) => Date.parse(event.at) < mutationStartedAt);
      }
    },

    currentHeadOid: async (ref) => {
      const key = refKey(ref);
      const state = tracked.get(key);
      if (isSignedOut()) return state?.latest.headOid ?? "";
      if (state && Date.now() - state.latestAt < intervalMs) return state.latest.headOid;
      // Single-flight per PR: concurrent checks (two batches dispatching
      // close together) share one `gh` call — cheaper, and their answers
      // can't interleave out of order.
      let inFlight = headFetches.get(key);
      if (!inFlight) {
        inFlight = deps.fetchStatus(ref).finally(() => headFetches.delete(key));
        headFetches.set(key, inFlight);
      }
      const fetched = await inFlight;
      if (state) {
        state.latest = fetched;
        state.latestAt = Date.now();
        state.errored = false;
      }
      return fetched.headOid;
    },

    status: (ref) => {
      const state = tracked.get(refKey(ref));
      if (!state) return { changed: false, headMoved: false, baseMoved: false, updatedAt: "" };
      const headMoved = state.latest.headOid !== state.baseline.headOid;
      const baseMoved =
        state.latest.baseRefName !== undefined &&
        state.baseline.baseRefName !== undefined &&
        state.latest.baseRefName !== state.baseline.baseRefName;
      const changed = headMoved || baseMoved || state.latest.updatedAt !== state.baseline.updatedAt;
      return {
        changed,
        headMoved,
        baseMoved,
        updatedAt: state.latest.updatedAt,
        ...((state.queue !== null || state.queueTarget !== null) && {
          queueRevision: `${queueIdentity(state.queue)}|${String(state.queueTarget)}`,
          queueEstimateSeconds: state.queue?.queue?.estimatedTimeToMerge ?? null,
        }),
      };
    },

    checks: (ref) => {
      const state = tracked.get(refKey(ref));
      return {
        checks: state?.latest.checks ?? EMPTY_CHECKS,
        // Which head that rollup is for — after a push, not the session's.
        ...(state && { headOid: state.latest.headOid }),
        review: state?.latest.review ?? EMPTY_REVIEW,
        lifecycle: state?.latest.lifecycle ?? EMPTY_LIFECYCLE,
        // Absent (not defaulted) for an untracked ref — the client falls
        // back to its session's own `pr.state`/`pr.isDraft`/`pr.assignees` snapshot.
        ...(state?.latest.prState !== undefined && { prState: state.latest.prState }),
        ...(state?.latest.isDraft !== undefined && { isDraft: state.latest.isDraft }),
        ...(state?.latest.assignees !== undefined && { assignees: state.latest.assignees }),
        ...(state?.latest.mergeStateStatus !== undefined && {
          mergeStateStatus: state.latest.mergeStateStatus,
        }),
        ...(state?.latest.mergeable !== undefined && { mergeable: state.latest.mergeable }),
      };
    },

    /**
     * The tab indicator's feed for `ref`: the poller's current snapshot plus
     * its bounded event ring. ALSO the one place `GET /api/activity` keeps a
     * PR hot without a fresh `gh` call (see the route's doc in
     * `src/server.ts`) — reading this bumps `lastAccess` exactly like
     * `touch` would, but ONLY for a ref already tracked; an untracked ref is
     * answered with the same empty shape `checks()` uses and is left
     * untracked (no baseline to seed one with, and none should be spent
     * fetching just because a tab polled — the ref becomes tracked the
     * normal way, via its own session's PR-scoped requests).
     */
    releaseMerged: (ref, opId, mergeCommitOid) => {
      const now = Date.now();
      released.set(opId, { mergeCommitOid, at: now });
      for (const [id, entry] of released) {
        if (now - entry.at > HELD_MERGE_RELEASE_MS) released.delete(id);
      }
      const state = tracked.get(refKey(ref));
      if (state) settleHeld(state, opId, mergeCommitOid);
    },

    recordQueueTarget,

    queueTarget: (ref) => tracked.get(refKey(ref))?.queueTarget ?? null,

    watched: () => watchedStates().map((state) => state.ref),

    activity: (ref) => {
      const state = tracked.get(refKey(ref));
      if (!state) {
        return { updatedAt: "", headOid: "", checksOverall: "none", events: [] };
      }
      state.lastAccess = Date.now();
      // The 24h TTL is only ever APPLIED on a successful poll's append
      // (`pollOnce`, below) — an idle-but-still-tracked PR (hot enough not to
      // be evicted, quiet enough that nothing new ever arrives to trigger
      // that prune) would otherwise keep events past their TTL indefinitely.
      // Re-pruning here, on every read, closes that gap without needing a
      // timer of its own; written back so the cost is paid once per stale
      // read, not every read after.
      state.events = pruneEvents(state.events, Date.now());
      return {
        updatedAt: state.latest.updatedAt,
        headOid: state.latest.headOid,
        checksOverall: state.latest.checks?.overall ?? "none",
        events: state.events,
        ...(state.latest.prState !== undefined && { prState: state.latest.prState }),
        ...(state.latest.isDraft !== undefined && { isDraft: state.latest.isDraft }),
        // Absent (never `""`) for a ref whose observations carry no title —
        // the client's identity merge must be able to tell "the poller has
        // nothing to say" from "this PR has an empty title".
        ...(state.latest.title !== undefined && { title: state.latest.title }),
      };
    },

    stop: () => {
      promptQueueFollowup = false;
      if (queueTimer !== null) clearInterval(queueTimer);
      queueBatchAbort?.abort();
      queueTimer = null;
      inFlightQueueLookups.clear();
      for (const state of tracked.values()) {
        clearInterval(state.timer);
        for (const held of state.held) clearTimeout(held.timer);
      }
      tracked.clear();
    },
  };
};
