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

import type { PrActivityEvent, PrIdentity, PrStackRead } from "@purr/api-types";
import { AccountChangedError, type Account } from "./account/account.ts";
import {
  captureCurrency,
  DisposedError,
  type CurrencyCheck,
  type CurrencyController,
} from "./cache.ts";
import { comparableCommit, diffSharedFields, isOwnMerge, toStackSummary } from "./poller/events.ts";
import { startFlight, type Flight } from "./poller/flights.ts";
import { createHookScheduler } from "./poller/hooks.ts";
import { createIdentityTier } from "./poller/identityTier.ts";
import { createQueueObserver } from "./poller/queueObserver.ts";
import { createObservationStore } from "./poller/store.ts";
import {
  DEFAULT_ACTIVATION_THROTTLE_MS,
  DEFAULT_ACTIVE_TTL_MS,
  DEFAULT_IDENTITY_INTERVAL_MS,
  DEFAULT_IDLE_MS,
  DEFAULT_MODERN_MODE_TTL_MS,
  DEFAULT_OPEN_TTL_MS,
  DEFAULT_SETTLE_TIMEOUT_MS,
  defaultIntervalMs,
  EMPTY_CHECKS,
  EMPTY_LIFECYCLE,
  EMPTY_REVIEW,
  queueIdentity,
  type AccountCurrencyOf,
  type CurrencyOf,
  type HeldTransition,
  type MergeClassification,
  type ObservationHandle,
  type OwnMergeState,
  type Poller,
  type PollerDeps,
  type PrStatus,
  type TrackedPr,
} from "./poller/types.ts";
import type { PrRef } from "./sessions.ts";
import { terminalSafe } from "./terminalText.ts";
import { legacyKey } from "./providers/github/prKeys.ts";

export {
  defaultIntervalMs,
  HELD_MERGE_RELEASE_MS,
  type OwnMergeState,
  type Poller,
  type PollerDeps,
  type PrStatus,
  type QueueObservation,
} from "./poller/types.ts";
export {
  ACTIVITY_EVENT_TTL_MS,
  diffStatus,
  MAX_ACTIVITY_EVENTS,
  pruneEvents,
} from "./poller/events.ts";

export const createPoller = (deps: PollerDeps): Poller => {
  const acct = deps.account;
  // Each PR's gates are its own serving account's (spec §5): signed out skips it this tick.
  const resolveAccountOf = deps.accountOf ?? ((): Account => acct);
  /**
   * Each pinned account's change resets the records of the PRs it serves, as the default's
   * does: registered when the account first serves a PR met here, released with the poller.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: pinned accounts with their scoped reset's release
  const scopedAccounts = new Map<Account, () => void>();
  const accountOf = (ref: PrRef): Account | null => {
    const account = resolveAccountOf(ref);
    if (
      account &&
      account !== acct &&
      deps.ownedAtPinnedReset !== undefined &&
      !scopedAccounts.has(account) &&
      !stopped
    ) {
      const ownedAtPinnedReset = deps.ownedAtPinnedReset;
      scopedAccounts.set(
        account,
        account.registerScoped({
          name: "poller-records",
          reset: () => {
            cleanupAccountState(
              new AccountChangedError("account changed"),
              ownedAtPinnedReset(account),
            );
            identityTierMgr.rearmSchedule();
          },
        }),
      );
    }
    return account;
  };
  const budgetOf = deps.budgetOf ?? (() => deps.budget);
  /**
   * Accounts besides the default whose change re-arms the identity schedule. Met lazily, when
   * one of their PRs is skipped: a schedule whose every PR is skipped stops, and only that
   * account coming back can restart it. The default re-arms through its own onChange below,
   * so one identity keeps no listener of its own.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- registry: accounts whose change re-arms the identity schedule, with their listener's release
  const watchedAccounts = new Map<Account, () => void>();
  const watchAccount = (account: Account): void => {
    if (account === acct || watchedAccounts.has(account) || stopped) return;
    const rearm = (): void => identityTierMgr.rearmSchedule();
    watchedAccounts.set(account, account.onChange(rearm));
    // A first load (a slow keychain read at boot) settling is no change of its own.
    void account.ready.then(rearm, rearm);
  };
  const skips = (ref: PrRef): boolean => {
    const account = accountOf(ref);
    if (account === null) return true;
    if (account.state().kind !== "signed-out") return false;
    watchAccount(account);
    return true;
  };
  const now = deps.now ?? (() => Date.now());
  const intervalMs = deps.intervalMs ?? defaultIntervalMs();
  const idleMs = deps.idleMs ?? DEFAULT_IDLE_MS;
  const settleTimeoutMs = deps.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
  const activeTtlMs = deps.activeTtlMs ?? DEFAULT_ACTIVE_TTL_MS;
  const modernModeTtlMs = deps.modernModeTtlMs ?? DEFAULT_MODERN_MODE_TTL_MS;
  const openTtlMs = deps.openTtlMs ?? DEFAULT_OPEN_TTL_MS;
  const activationThrottleMs = deps.activationThrottleMs ?? DEFAULT_ACTIVATION_THROTTLE_MS;
  const identityIntervalMs = deps.identityIntervalMs ?? DEFAULT_IDENTITY_INTERVAL_MS;
  const log = deps.log ?? ((message: string) => console.error(terminalSafe(message)));
  const prName = deps.prName ?? ((key: string) => key);

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 tracked PR poller records
  const tracked = new Map<string, TrackedPr>();

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller heat bookkeeping
  const openEntries = new Map<
    string,
    { ref: PrRef; lastListedAt: number; firstListedAt: number }
  >();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller heat bookkeeping
  const activeEntries = new Map<string, number>();
  let lastActiveParameterSeenAt: number | null = null;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller heat bookkeeping
  const lastActivationPollAt = new Map<string, number>();

  /** Bumped by a full reset (no selection) and by `stop`: every capture before it drops. */
  let base = 0;
  let stopped = false;
  const isDisposed = (): boolean => stopped;
  const baseController: CurrencyController = {
    get resetEpoch() {
      return base;
    },
    isDisposed,
  };
  /**
   * Each PR's epoch (by ref key), bumped by a reset that selects it. Why per PR rather than the
   * one poller-wide epoch: a reset must not drop another identity's reads (a default change
   * bumps only the PRs it owned; a per-PR forget only that PR). Cleared by a full reset, which
   * bumps `base` instead.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: per-PR poller reset epochs
  const prEpochs = new Map<string, number>();
  const epochController = (key: string): CurrencyController => ({
    get resetEpoch() {
      return prEpochs.get(key) ?? 0;
    },
  });
  const bumpEpoch = (key: string): void => {
    prEpochs.set(key, (prEpochs.get(key) ?? 0) + 1);
  };

  /** The base-only currency: a full reset or `stop`. */
  const baseCurrency = (): CurrencyCheck => captureCurrency(baseController);
  /** An account-level currency (batch flights): `base` and `account`'s generation. */
  const accountCurrencyOf: AccountCurrencyOf = (account) =>
    captureCurrency(baseController, account);
  /**
   * `ref`'s own currency as `account`, the account the caller has just looked up as serving it:
   * `base`, the PR's epoch and that account's generation. `check()` never looks the account up
   * again.
   */
  const currencyAs = (ref: PrRef, account: Account | null): CurrencyCheck => {
    const served = captureCurrency(baseController, account);
    const own = captureCurrency(epochController(legacyKey(ref)));
    return {
      resetEpoch: own.resetEpoch,
      accountGeneration: served.accountGeneration,
      check: () => served.check() && own.check(),
    };
  };
  /**
   * A PR's own currency, as the account serving it now. The account is looked up first: a
   * lookup that retires a context and so resets this PR bumps its epoch before it is read.
   */
  const currencyOf: CurrencyOf = (ref) => currencyAs(ref, accountOf(ref));
  /** A per-PR flight's deps: its currency is `ref`'s own. */
  const flightDepsOf = (ref: PrRef) => ({ capture: () => currencyOf(ref), isDisposed, now });

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller in-flight status flights
  const statusFlights = new Map<string, Flight<void>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller in-flight head fetches
  const headFlights = new Map<string, Flight<string>>();

  const store = createObservationStore({
    currencyAs,
    account: acct,
    principalAccountOf: accountOf,
    now,
    isMutating: (key) => (tracked.get(key)?.mutating ?? 0) > 0,
    getBaseline: (key) => tracked.get(key)?.baseline,
    onQueueSnapshot: (key, nextSnapshot) => {
      const state = tracked.get(key);
      if (state) state.queue = nextSnapshot;
    },
  });

  const hooks = createHookScheduler({
    onDiff: deps.onDiff,
    onHotTick: deps.onHotTick,
    log,
    prName,
  });

  const sweepHeat = (current: number): void => {
    for (const [key, entry] of openEntries) {
      if (current - entry.lastListedAt > openTtlMs) {
        openEntries.delete(key);
      }
    }
    for (const [key, at] of activeEntries) {
      if (current - at > activeTtlMs) {
        activeEntries.delete(key);
      }
    }
    if (
      lastActiveParameterSeenAt !== null &&
      current - lastActiveParameterSeenAt > modernModeTtlMs
    ) {
      lastActiveParameterSeenAt = null;
    }
  };

  const isHot = (ref: PrRef): boolean => {
    const key = legacyKey(ref);
    const current = now();
    sweepHeat(current);

    if (
      lastActiveParameterSeenAt !== null &&
      current - lastActiveParameterSeenAt <= modernModeTtlMs
    ) {
      const activeAt = activeEntries.get(key);
      return activeAt !== undefined && current - activeAt <= activeTtlMs;
    }

    const state = tracked.get(key);
    return state !== undefined && current - state.lastAccess < idleMs;
  };

  const isOpen = (ref: PrRef): boolean => {
    const key = legacyKey(ref);
    const current = now();
    sweepHeat(current);
    const entry = openEntries.get(key);
    return entry !== undefined && current - entry.lastListedAt <= openTtlMs;
  };

  const open = (): PrRef[] => {
    const current = now();
    sweepHeat(current);
    const list: PrRef[] = [];
    for (const entry of openEntries.values()) {
      if (current - entry.lastListedAt <= openTtlMs) {
        list.push(entry.ref);
      }
    }
    return list;
  };

  const watchedStates = (): TrackedPr[] => {
    const current = now();
    sweepHeat(current);
    const result: TrackedPr[] = [];
    for (const state of tracked.values()) {
      if (isHot(state.ref)) result.push(state);
    }
    return result;
  };

  const noteOpen = (refs: PrRef[]): void => {
    const timestamp = now();
    let hasNew = false;
    for (const ref of refs) {
      const key = legacyKey(ref);
      const existing = openEntries.get(key);
      if (existing) {
        existing.lastListedAt = timestamp;
      } else {
        openEntries.set(key, { ref, lastListedAt: timestamp, firstListedAt: timestamp });
        hasNew = true;
      }
    }
    sweepHeat(timestamp);
    if (hasNew) {
      identityTierMgr.rearmSchedule();
    }
  };

  const classifyMerge = (
    ref: PrRef,
    status: PrStatus | (PrIdentity<PrStackRead> & { headRefOid?: string }),
    events: PrActivityEvent[],
    own: OwnMergeState | null,
  ): MergeClassification => {
    const held: HeldTransition[] = [];
    let ownMergeDropped = false;

    for (const event of events) {
      if (event.type !== "state" || event.to !== "MERGED") {
        continue;
      }

      if (own === null) {
        if (deps.ownMergeState === undefined && deps.mergesInFlight?.has(legacyKey(ref))) {
          ownMergeDropped = true;
        } else {
          const statusForMerge =
            "lifecycle" in status && status.lifecycle ? status : store.statusRecord(ref)?.value;
          if (statusForMerge && store.isReleasedAsOwn(statusForMerge)) {
            ownMergeDropped = true;
          }
        }
      } else if (own.settled) {
        const statusForMerge =
          "lifecycle" in status && status.lifecycle ? status : store.statusRecord(ref)?.value;
        const statusCommit = comparableCommit(statusForMerge?.lifecycle?.merged?.commitOid);
        if (statusForMerge && statusCommit !== undefined) {
          if (isOwnMerge(statusForMerge, own.mergeCommitOid)) {
            ownMergeDropped = true;
          }
        } else {
          held.push({
            event,
            opId: own.opId,
            observedAt: event.at,
            state: "awaiting-evidence",
            expectedCommit: comparableCommit(own.mergeCommitOid) ?? null,
          });
        }
      } else {
        held.push({
          event,
          opId: own.opId,
          observedAt: event.at,
          state: "pending-operation",
        });
      }
    }

    return { held, ownMergeDropped };
  };

  const identityTierMgr = createIdentityTier({
    currencyOf,
    accountCurrencyOf,
    isDisposed,
    now,
    identityIntervalMs,
    accountOf,
    budgetOf,
    connectivity: deps.connectivity,
    fetchIdentitiesDetailed: deps.fetchIdentitiesDetailed,
    open,
    openEntries,
    skips,
    store,
    log,
    classifyMerge,
    ownMergeState: deps.ownMergeState,
  });

  const queueObserver = createQueueObserver({
    fetchQueueStatus: deps.fetchQueueStatus,
    queueBatchTimeoutMs: deps.queueBatchTimeoutMs,
    queueExists: deps.queueExists,
    log,
    currencyOf,
    baseCurrency,
    now,
    skips,
    watchedStates,
    store,
    getTracked: (key) => tracked.get(key),
  });

  /**
   * Forgets the account-scoped records of the PRs `owns` selects (by ref key) and bumps their
   * epochs, so only their reads in flight drop: `keys` names them (a forget), or else they are
   * the selected PRs among those the poller knows. Another PR's records stay: its next poll
   * compares with what it last saw, so a change already told is not told again. A batch flight
   * keeps running for its other PRs. Absent `owns`, a full reset: `base` moves, every flight
   * is cancelled and the queue batch is abandoned.
   */
  const cleanupAccountState = (
    err: Error,
    owns?: (key: string) => boolean,
    keys?: ReadonlySet<string>,
  ): void => {
    const selected = owns ?? (() => true);
    if (owns === undefined) {
      base++;
      prEpochs.clear();
      queueObserver.reset();
    } else {
      const known =
        keys ??
        new Set([
          ...tracked.keys(),
          ...openEntries.keys(),
          ...statusFlights.keys(),
          ...headFlights.keys(),
          ...prEpochs.keys(),
        ]);
      for (const key of known) if (owns(key)) bumpEpoch(key);
      // A queue batch with nothing left to apply is abandoned at once (always so with one
      // identity), so the next tick reads as the new account; a mixed batch keeps running.
      if (queueObserver.inFlight().every(owns)) queueObserver.reset();
    }
    store.clearAccountState(owns);
    // An account's reset (no `keys`) also cancels the batches it owned wholly; a per-PR forget
    // cancels none, so every `ensure` joined to a batch still resolves.
    identityTierMgr.clearAccountState(err, owns, keys === undefined);
    const cancelSelected = <T>(flights: Map<string, Flight<T>>): void => {
      for (const [key, flight] of flights) {
        if (!selected(key)) continue;
        flight.cancel(err);
        flights.delete(key);
      }
    };
    cancelSelected(statusFlights);
    cancelSelected(headFlights);
    hooks.clear(owns);
    for (const [key, state] of tracked) {
      if (!selected(key)) continue;
      state.queue = null;
      state.queueTarget = null;
      state.queueTargetFor = null;
      state.queueMutationsSeen = 0;
    }
  };

  const unregisterScoped = acct.registerScoped({
    name: "poller-records",
    // The default's change resets the PRs it owned; another identity's PRs keep their reads,
    // and the default's own captures drop by its generation as well as their epochs.
    reset: () => {
      cleanupAccountState(new AccountChangedError("account changed"), deps.ownedAtReset?.());
      identityTierMgr.rearmSchedule();
    },
  });

  const unbindAccountChange = acct.onChange(() => {
    identityTierMgr.rearmSchedule();
  });

  const pollOnce = async (
    ref: PrRef,
    key: string,
    force = false,
    awaitOnPoll = true,
  ): Promise<void> => {
    if (skips(ref)) return;
    const state = tracked.get(key);
    if (!state) return;
    if (!force && !isHot(ref)) return;

    const current = now();
    const existing = statusFlights.get(key);
    if (existing && current - existing.startedAt < intervalMs) {
      await existing.promise;
      return;
    }

    await startFlight(
      statusFlights,
      key,
      async (currency, isCurrentFlight) => {
        const handle = store.beginObservation(ref);
        const stillCurrent = (): boolean =>
          isCurrentFlight() && store.observationCurrent(handle, "status");
        try {
          const previous = store.statusRecord(ref)?.value ?? state.baseline;
          const fetched = await deps.fetchStatus(ref);

          if (!stillCurrent()) return;

          if (awaitOnPoll && deps.onPoll) {
            try {
              await deps.onPoll(ref, previous, fetched, stillCurrent);
            } catch {
              // Poller hook errors must never crash the poller
            }
          }

          if (!stillCurrent()) return;

          let heldTransitions: HeldTransition[] = [];
          let ownMergeDropped = false;
          const at = new Date(now()).toISOString();
          const baseline = store.eventBaseline(key);
          const baseForDiff = baseline ?? {
            headOid: previous.headOid,
            baseRefName: previous.baseRefName,
            prState: previous.prState,
            isDraft: previous.isDraft,
            stack: toStackSummary(previous.stack),
            updatedAt: previous.updatedAt,
          };
          const candidateShared = diffSharedFields(baseForDiff, fetched, at);
          const hasMergedTransition = candidateShared.some(
            (e) => e.type === "state" && e.to === "MERGED",
          );
          const resolvedOwn =
            hasMergedTransition && deps.ownMergeState
              ? await Promise.resolve(deps.ownMergeState(ref)).catch(() => null)
              : await Promise.resolve(null);
          const mergeResult = classifyMerge(ref, fetched, candidateShared, resolvedOwn);
          heldTransitions = mergeResult.held;
          ownMergeDropped = mergeResult.ownMergeDropped;

          if (!stillCurrent()) return;

          state.errored = false;
          state.checkedAt = now();
          state.markFetched();
          const committed = store.commit(handle, "status", fetched, {
            flightIsCurrent: stillCurrent,
            heldTransitions,
            ownMergeDropped,
          });
          if (committed) {
            const hadDiff = fetched.updatedAt !== previous.updatedAt;
            if ((hadDiff && deps.onDiff) || deps.onHotTick) {
              const hookCurrency = currencyOf(ref);
              hooks.schedule(ref, key, hadDiff, hookCurrency);
            }
          }

          if (!awaitOnPoll && deps.onPoll) {
            if (!stillCurrent()) return;
            try {
              await deps.onPoll(ref, previous, fetched, stillCurrent);
            } catch {
              // Poller hook errors must never crash the poller
            }
          }
        } catch (error) {
          if (stillCurrent()) {
            state.checkedAt = now();
            state.markFetched();
            // The serving identity changed mid-read (its fence): dropped, as the poller's own
            // currency drops the default's, never logged as a failure.
            if (!state.errored && !(error instanceof AccountChangedError)) {
              state.errored = true;
              const detail = error instanceof Error ? error.message : String(error);
              log(`purr: poll failed for ${prName(key)}: ${detail}`);
            }
          }
          throw error;
        }
      },
      flightDepsOf(ref),
    );
  };

  const noteActivity = (active: PrRef | null | undefined): void => {
    if (active === undefined) return;
    const current = now();
    lastActiveParameterSeenAt = current;
    if (active === null) return;

    const key = legacyKey(active);
    const wasHot = isHot(active);
    activeEntries.set(key, current);

    if (!wasHot && isHot(active) && tracked.has(key)) {
      const lastPoll = lastActivationPollAt.get(key) ?? -Infinity;
      if (current - lastPoll >= activationThrottleMs) {
        lastActivationPollAt.set(key, current);
        void pollOnce(active, key, true).catch(() => {});
        void identityTierMgr.tier.ensure([active], "activation").catch(() => {});
      }
    }
  };

  const seed = (
    ref: PrRef,
    key: string,
    baseline: PrStatus,
    existing: TrackedPr | undefined,
  ): void => {
    const timestamp = now();
    store.clearEventsAndBaseline(key);
    const handle = store.beginObservation(ref);
    store.commit(handle, "status", baseline);
    if (existing) clearInterval(existing.timer);
    const timer = setInterval(() => {
      void pollOnce(ref, key).catch(() => {});
    }, intervalMs);
    queueObserver.start(intervalMs);
    const { promise: fetched, resolve: markFetched } = Promise.withResolvers<void>();
    tracked.set(key, {
      ref,
      baseline,
      lastAccess: timestamp,
      checkedAt: timestamp,
      timer,
      errored: false,
      mutating: 0,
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
      const key = legacyKey(ref);
      const existing = tracked.get(key);
      const isFreshBaseline =
        !existing ||
        existing.baseline.headOid !== baseline.headOid ||
        existing.baseline.updatedAt !== baseline.updatedAt;
      if (!isFreshBaseline) {
        existing.lastAccess = now();
        return;
      }
      seed(ref, key, baseline, existing);
      tracked.get(key)?.markFetched();
    },

    touch: (ref, baseline) => {
      const key = legacyKey(ref);
      const existing = tracked.get(key);
      if (existing) {
        existing.lastAccess = now();
        return;
      }
      seed(ref, key, baseline, undefined);
      void pollOnce(ref, key, true, false).catch(() => {});
      queueObserver.triggerPromptQueue();
    },

    unwatchAccount: (account) => {
      watchedAccounts.get(account)?.();
      watchedAccounts.delete(account);
    },

    forgetAccountState: (refs) => {
      const keys = new Set(refs.map(legacyKey));
      cleanupAccountState(new AccountChangedError("account changed"), (key) => keys.has(key), keys);
    },

    skips,

    settled: (ref) => {
      if (skips(ref)) return Promise.resolve();
      const key = legacyKey(ref);
      const state = tracked.get(key);
      if (!state) return Promise.resolve();
      // A PR nothing has checked for an interval (a background tab is never
      // polled) gets a check now, so the first read after switching to it is
      // GitHub's answer. Measured from the last ATTEMPT: a check that failed
      // just now is not retried on every status read.
      const checked =
        now() - state.checkedAt < intervalMs
          ? state.fetched
          : pollOnce(ref, key, true).catch(() => {});
      return new Promise((resolve) => {
        const timer = setTimeout(resolve, settleTimeoutMs);
        timer.unref();
        void checked.then(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },

    pollNow: (ref) => pollOnce(ref, legacyKey(ref), true),

    beginOwnMutation: (ref) => {
      const key = legacyKey(ref);
      const state = tracked.get(key);
      if (!state) return;
      if (state.mutating === 0) {
        const currentRec = store.statusRecord(ref);
        const latestUpdatedAt = currentRec?.value.updatedAt ?? state.baseline.updatedAt;
        state.genericDriftBeforeMutation = latestUpdatedAt !== state.baseline.updatedAt;
      }
      state.mutating += 1;
      state.mutationsBegun += 1;
    },

    endOwnMutation: (ref) => {
      const key = legacyKey(ref);
      const state = tracked.get(key);
      if (!state || state.mutating === 0) return;
      state.mutating -= 1;
      if (state.mutating === 0) {
        const genericDriftBefore = state.genericDriftBeforeMutation ?? false;
        if (!genericDriftBefore) {
          const rec = store.statusRecord(ref);
          if (rec) {
            state.baseline = { ...state.baseline, updatedAt: rec.value.updatedAt };
          }
        }
        state.genericDriftBeforeMutation = undefined;
      }
    },

    acknowledgeOwnUpdate: async (
      handle: ObservationHandle,
      value: PrStatus,
      options?: { applyIf?: () => boolean },
    ): Promise<boolean> => {
      if (!handle || typeof handle !== "object" || !("currency" in handle)) {
        return false;
      }
      const fullStatus = value;
      const headProvided = fullStatus.headOid !== "";

      const key = legacyKey(handle.ref);
      const state = tracked.get(key);
      const genericDriftBefore = state?.genericDriftBeforeMutation ?? false;
      const at = new Date(now()).toISOString();
      const baseline = store.eventBaseline(key);
      const candidateEvents: PrActivityEvent[] = [];
      if (
        fullStatus.prState !== undefined &&
        (!baseline || fullStatus.prState !== baseline.prState)
      ) {
        candidateEvents.push({
          type: "state",
          at,
          from: baseline?.prState ?? "OPEN",
          to: fullStatus.prState,
        });
      }

      const hasMergedTransition = candidateEvents.some(
        (e) => e.type === "state" && e.to === "MERGED",
      );
      const own =
        hasMergedTransition && deps.ownMergeState
          ? await Promise.resolve(deps.ownMergeState(handle.ref)).catch(() => null)
          : null;

      if (options?.applyIf && !options.applyIf()) return false;

      const mergeResult = classifyMerge(handle.ref, fullStatus, candidateEvents, own);
      const heldTransitions = mergeResult.held;
      const ownMergeDropped = mergeResult.ownMergeDropped;

      const accepted = store.commit(handle, "status", fullStatus, {
        preserveEventBaselineUpdatedAt: genericDriftBefore,
        preserveBaselineHead: !headProvided,
        heldTransitions,
        ownMergeDropped,
        isAck: true,
      });

      if (accepted && state) {
        if (!genericDriftBefore) {
          state.baseline = { ...state.baseline, updatedAt: fullStatus.updatedAt };
        }
      }

      identityTierMgr.rearmSchedule();
      return accepted;
    },

    currentHeadOid: async (ref) => {
      const key = legacyKey(ref);
      const state = tracked.get(key);
      const currentRec = store.statusRecord(ref);
      if (skips(ref)) return currentRec?.value.headOid ?? state?.baseline.headOid ?? "";
      if (currentRec && now() - currentRec.observedAt < intervalMs) {
        return currentRec.value.headOid;
      }
      const existing = headFlights.get(key);
      if (existing) {
        return await existing.promise;
      }
      return await startFlight(
        headFlights,
        key,
        async (currency, isCurrentFlight) => {
          const handle = store.beginObservation(ref);
          const fetched = await deps.fetchStatus(ref);
          if (!currency.check()) {
            throw isDisposed()
              ? new DisposedError("poller disposed")
              : new AccountChangedError("account changed");
          }
          const committed = store.commit(handle, "status", fetched, {
            flightIsCurrent: isCurrentFlight,
          });
          if (state && committed) {
            state.errored = false;
          }
          return committed
            ? fetched.headOid
            : (store.statusRecord(ref)?.value.headOid ??
                state?.baseline.headOid ??
                fetched.headOid);
        },
        flightDepsOf(ref),
      );
    },

    status: (ref) => {
      const key = legacyKey(ref);
      const rec = store.statusRecord(ref);
      const state = tracked.get(key);
      if (!rec || !state)
        return { changed: false, headMoved: false, baseMoved: false, updatedAt: "" };
      const latest = rec.value;
      const headMoved = latest.headOid !== state.baseline.headOid;
      const baseMoved =
        latest.baseRefName !== undefined &&
        state.baseline.baseRefName !== undefined &&
        latest.baseRefName !== state.baseline.baseRefName;
      const genericChanged =
        state.mutating > 0
          ? (state.genericDriftBeforeMutation ?? false)
          : latest.updatedAt !== state.baseline.updatedAt;
      const changed = headMoved || baseMoved || genericChanged;
      return {
        changed,
        headMoved,
        baseMoved,
        updatedAt: latest.updatedAt,
        ...((state.queue !== null || state.queueTarget !== null) && {
          queueRevision: `${queueIdentity(state.queue)}|${String(state.queueTarget)}`,
          queueEstimateSeconds: state.queue?.queue?.estimatedTimeToMerge ?? null,
        }),
      };
    },

    checks: (ref) => {
      const rec = store.statusRecord(ref);
      const status = rec?.value;
      const ready = store.readyToMerge(ref);
      return {
        checks: status?.checks ?? EMPTY_CHECKS,
        ...(rec && { stamp: { epoch: rec.epoch, revision: rec.seq } }),
        ...(status && { headOid: status.headOid }),
        review: status?.review ?? EMPTY_REVIEW,
        lifecycle: status?.lifecycle ?? EMPTY_LIFECYCLE,
        ...(status?.prState !== undefined && { prState: status.prState }),
        ...(status?.isDraft !== undefined && { isDraft: status.isDraft }),
        ...(status?.assignees !== undefined && { assignees: status.assignees }),
        ...(status?.mergeStateStatus !== undefined && {
          mergeStateStatus: status.mergeStateStatus,
        }),
        ...(status?.mergeable !== undefined && { mergeable: status.mergeable }),
        ...(ready === true && { readyToMerge: true }),
      };
    },

    releaseMerged: store.releaseMerged,
    recordQueueTarget: queueObserver.recordQueueTarget,
    queueTarget: queueObserver.queueTarget,
    watched: () => watchedStates().map((state) => state.ref),
    activity: store.activity,
    noteOpen,
    noteActivity,
    isHot,
    isOpen,
    open,
    beginObservation: store.beginObservation,
    observe: store.observe,
    statusRecord: store.statusRecord,
    upstreamHead: (ref) => store.statusRecord(ref)?.value.headOid ?? null,
    identityRecord: store.identityRecord,
    identityTier: identityTierMgr.tier,

    stop: () => {
      stopped = true;
      unregisterScoped();
      for (const release of scopedAccounts.values()) release();
      scopedAccounts.clear();
      unbindAccountChange();
      for (const unwatch of watchedAccounts.values()) unwatch();
      watchedAccounts.clear();
      cleanupAccountState(new DisposedError("poller disposed"));
      queueObserver.stop();
      for (const state of tracked.values()) {
        clearInterval(state.timer);
      }
      tracked.clear();
      lastActivationPollAt.clear();
      lastActiveParameterSeenAt = null;
    },
  };
};
