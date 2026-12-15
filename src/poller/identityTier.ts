import type { PrActivityEvent, PrIdentity, PrStackRead } from "@purr/api-types";
import { AccountChangedError, type Account } from "../account/account.ts";
import { DisposedError, type CurrencyCheck } from "../cache.ts";
import { RateLimitedError, type DetailedIdentitiesResult } from "../github.ts";
import type { Connectivity } from "../connectivity.ts";
import type { PrRef } from "../sessions.ts";
import { diffSharedFields } from "./events.ts";
import { startFlight, type Flight } from "./flights.ts";
import type { ObservationStore } from "./store.ts";
import {
  toTierAttemptRecord,
  type AccountCurrencyOf,
  type CurrencyOf,
  type HeldTransition,
  type IdentityAttemptOutcome,
  type IdentityTier,
  type MergeClassification,
  type ObservationHandle,
  type OwnMergeState,
  type PollerBudget,
  type PrStatus,
  type TierAttemptRecord,
} from "./types.ts";
import { legacyKey } from "../providers/github/prKeys.ts";

export interface IdentityTierDeps {
  /** A PR's own currency: its attempts are recorded only while it checks. */
  currencyOf: CurrencyOf;
  /** A batch flight's currency: the base and the group account's generation. */
  accountCurrencyOf: AccountCurrencyOf;
  isDisposed: () => boolean;
  now: () => number;
  identityIntervalMs: number;
  /** The account serving `ref` (undefined: no account at all), whose PRs are read in one group. */
  accountOf: (ref: PrRef) => Account | null | undefined;
  /** The budget of the identity serving `ref`. */
  budgetOf: (ref: PrRef) => PollerBudget | undefined;
  connectivity?: Pick<Connectivity, "isOnline">;
  fetchIdentitiesDetailed?: (
    refs: readonly PrRef[],
    account?: Account | null,
  ) => Promise<DetailedIdentitiesResult>;
  open: () => PrRef[];
  openEntries: Map<string, { ref: PrRef; lastListedAt: number; firstListedAt: number }>;
  /** `ref` is skipped this tick: no account serves it, or that account is signed out. */
  skips: (ref: PrRef) => boolean;
  store: ObservationStore;
  log: (message: string) => void;
  classifyMerge?: (
    ref: PrRef,
    status: PrStatus | (PrIdentity<PrStackRead> & { headRefOid?: string }),
    events: PrActivityEvent[],
    own: OwnMergeState | null,
  ) => MergeClassification;
  ownMergeState?: (ref: PrRef) => OwnMergeState | null | Promise<OwnMergeState | null>;
}

export interface IdentityTierManager {
  tier: IdentityTier;
  rearmSchedule: () => void;
  /**
   * Forgets the attempts and in-flight entries of the PRs `owns` selects (by ref key): a
   * batch flight keeps running for its other PRs (the forgotten PRs' results drop by their own
   * currency). With `cancelOwned` (an account's reset, never a per-PR forget), a batch whose
   * every PR is selected is cancelled at once, as its account's change always did. Absent
   * `owns`, everything: every flight is cancelled and the schedule stops.
   */
  clearAccountState: (err: Error, owns?: (key: string) => boolean, cancelOwned?: boolean) => void;
  identityDueAt: (ref: PrRef, current: number) => number;
}

export const createIdentityTier = (deps: IdentityTierDeps): IdentityTierManager => {
  const now = deps.now;
  const identityIntervalMs = deps.identityIntervalMs;
  const store = deps.store;

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller identity tier attempts and in-flight batches
  const tierAttempts = new Map<string, TierAttemptRecord>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller identity tier attempts and in-flight batches
  const identityFlights = new Map<string, Flight<void>>();
  /**
   * One-PR batch flights a per-PR forget took out of `identityFlights`: still running (or
   * waiting for their turn), so a full reset or `stop` still cancels them, and an `ensure`
   * joined to one settles.
   */
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: forgotten one-PR batch flights, cancelled by a full reset
  const forgottenFlights = new Set<Flight<void>>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller identity tier flight start sequences
  const flightInvalidationSeqs = new WeakMap<Promise<void>, number>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller identity tier refresh invalidations
  const invalidatedAt = new Map<string, number>();
  let invalidationSeq = 0;
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller scheduled dispatch timers
  const scheduledTimers = new Set<ReturnType<typeof setTimeout>>();

  let identityScheduleTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAttemptClock = 0;

  const recordAttempt = (
    currency: CurrencyCheck,
    ref: PrRef,
    outcome: IdentityAttemptOutcome,
  ): boolean => {
    if (!currency.check()) return false;
    const key = legacyKey(ref);
    const current = outcome.at ?? Math.max(now(), lastAttemptClock + 1);
    lastAttemptClock = current;
    tierAttempts.set(key, toTierAttemptRecord(tierAttempts.get(key), outcome, current));
    return true;
  };

  const ingestAttempt = (handle: ObservationHandle, outcome: IdentityAttemptOutcome): boolean => {
    if (!store.observationCurrent(handle, "identity")) return false;
    return recordAttempt(handle.currency, handle.ref, outcome);
  };

  const identityDueAt = (ref: PrRef, current: number): number => {
    const key = legacyKey(ref);
    const attempt = tierAttempts.get(key);
    if (attempt?.nextAttemptAt !== null && attempt?.nextAttemptAt !== undefined) {
      return attempt.nextAttemptAt;
    }
    const record = store.identityRecord(ref);
    if (record) {
      return record.observedAt + identityIntervalMs;
    }
    const firstListedAt = deps.openEntries.get(key)?.firstListedAt;
    return firstListedAt !== undefined ? firstListedAt + identityIntervalMs : current;
  };

  const rearmSchedule = (): void => {
    if (deps.isDisposed() || !deps.fetchIdentitiesDetailed) {
      if (identityScheduleTimer !== null) {
        clearTimeout(identityScheduleTimer);
        identityScheduleTimer = null;
      }
      return;
    }

    const allOpen = deps.open();
    const openRefs = allOpen.filter((ref) => !deps.skips(ref));
    if (openRefs.length === 0) {
      if (identityScheduleTimer !== null) {
        clearTimeout(identityScheduleTimer);
        identityScheduleTimer = null;
      }
      return;
    }

    const current = now();
    let minDue = Infinity;

    for (const ref of openRefs) {
      const dueAt = identityDueAt(ref, current);
      if (dueAt < minDue) {
        minDue = dueAt;
      }
    }
    // A PR skipped now (its own identity signed out) is looked at again within an interval.
    if (openRefs.length < allOpen.length) minDue = Math.min(minDue, current + identityIntervalMs);

    if (!Number.isFinite(minDue)) {
      if (identityScheduleTimer !== null) {
        clearTimeout(identityScheduleTimer);
        identityScheduleTimer = null;
      }
      return;
    }

    const delay = Math.max(0, minDue - current);
    if (identityScheduleTimer !== null) {
      clearTimeout(identityScheduleTimer);
    }

    identityScheduleTimer = setTimeout(() => {
      identityScheduleTimer = null;
      // Disposal only: each PR's attempts and results are gated by its own currency.
      void (async () => {
        try {
          if (deps.isDisposed()) return;
          const nowMs = now();
          const dueRefs = deps.open().filter((ref) => nowMs >= identityDueAt(ref, nowMs));

          if (dueRefs.length > 0) {
            await ensure(dueRefs, "scheduled");
          }
          if (!deps.isDisposed()) {
            rearmSchedule();
          }
        } catch (error) {
          if (error instanceof AccountChangedError || error instanceof DisposedError) {
            return;
          }
          deps.log(
            `purr: identity schedule failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      })();
    }, delay);
  };

  const ensure = async (
    refs: readonly PrRef[],
    reason: "scheduled" | "route" | "activation" | "refresh",
  ): Promise<void> => {
    const current = now();
    const joinedPromises: Promise<void>[] = [];
    const staleJoinedPromises: Promise<void>[] = [];
    const recheckAfterJoin: PrRef[] = [];
    const dueRefs: PrRef[] = [];

    for (const ref of refs) {
      const key = legacyKey(ref);
      const inFlight = identityFlights.get(key);
      if (inFlight) {
        const refInvalidatedSeq = invalidatedAt.get(key) ?? 0;
        const flightSeq = flightInvalidationSeqs.get(inFlight.promise) ?? 0;
        if (reason === "refresh" && refInvalidatedSeq > flightSeq) {
          // A refresh invalidation arrived after this flight started; wait for it to
          // settle, then re-fetch so the pre-invalidation response cannot swallow it.
          staleJoinedPromises.push(inFlight.promise);
          recheckAfterJoin.push(ref);
        } else {
          joinedPromises.push(inFlight.promise);
        }
        continue;
      }

      const attempt = tierAttempts.get(key);
      const isOkCooldown =
        attempt?.lastAttempt?.kind === "ok" || attempt?.lastAttempt?.kind === "not-found";
      if (
        attempt?.nextAttemptAt !== null &&
        attempt?.nextAttemptAt !== undefined &&
        current < attempt.nextAttemptAt &&
        !(reason === "refresh" && isOkCooldown)
      ) {
        continue;
      }

      if (reason === "route" || reason === "activation") {
        const existing = store.identityRecord(ref);
        if (existing && current - existing.observedAt < 5 * 60 * 1000) {
          continue;
        }
      }

      dueRefs.push(ref);
    }

    if (deps.isDisposed()) {
      return;
    }

    // A PR whose own identity is signed out (or that no account serves) is skipped: its
    // attempts are forgotten. Another identity's state never skips it.
    const readable: PrRef[] = [];
    for (const ref of dueRefs) {
      if (!deps.skips(ref)) {
        readable.push(ref);
        continue;
      }
      tierAttempts.set(legacyKey(ref), {
        consecutiveErrors: 0,
        nextAttemptAt: null,
        lastAttempt: null,
      });
    }
    if (readable.length === 0 && dueRefs.length > 0) {
      rearmSchedule();
      await Promise.all([...joinedPromises, ...staleJoinedPromises]);
      if (recheckAfterJoin.length > 0 && !deps.isDisposed()) {
        await ensure(recheckAfterJoin, "refresh");
      }
      return;
    }

    if (deps.connectivity && !deps.connectivity.isOnline()) {
      const preflightAttemptAt = Math.max(now(), lastAttemptClock + 1);
      lastAttemptClock = preflightAttemptAt;
      for (const ref of readable) {
        recordAttempt(deps.currencyOf(ref), ref, {
          kind: "offline",
          remaining: deps.budgetOf(ref)?.snapshot("graphql").remaining ?? null,
          at: preflightAttemptAt,
        });
      }
      rearmSchedule();
      await Promise.all([...joinedPromises, ...staleJoinedPromises]);
      return;
    }

    if (!deps.fetchIdentitiesDetailed || readable.length === 0) {
      await Promise.all([...joinedPromises, ...staleJoinedPromises]);
      if (recheckAfterJoin.length > 0 && !deps.isDisposed()) {
        await ensure(recheckAfterJoin, "refresh");
      }
      return;
    }

    // One group per serving account, each read in its own batches as that account.
    const groups = new Map<Account | null | undefined, PrRef[]>();
    for (const ref of readable) {
      const account = deps.accountOf(ref);
      const group = groups.get(account);
      if (group) group.push(ref);
      else groups.set(account, [ref]);
    }
    const BATCH_SIZE = 50;
    // A scheduled group of several batches spreads them over the interval, as each identity
    // spends its own budget.
    const batches = [...groups].flatMap(([account, group]) => {
      const count = Math.ceil(group.length / BATCH_SIZE);
      return Array.from({ length: count }, (_, i) => ({
        account,
        planned: group.slice(i * BATCH_SIZE, (i + 1) * BATCH_SIZE),
        delayMs:
          reason === "scheduled" && count > 1 ? Math.floor((i * identityIntervalMs) / count) : 0,
      }));
    });
    const batchPromises: Promise<void>[] = [];

    for (const { account, planned, delayMs } of batches) {
      const budget = deps.budgetOf(planned[0]!);

      const flightInvalidationSeq = invalidationSeq;
      const batchKey = planned.map(legacyKey).join(",");
      // Each PR's own currency at planning: one forgotten while the batch waits is left out.
      const plannedCurrency = new Map(planned.map((ref) => [legacyKey(ref), deps.currencyOf(ref)]));
      const stillPlanned = (ref: PrRef): boolean =>
        plannedCurrency.get(legacyKey(ref))?.check() ?? false;
      const batchPromise = startFlight(
        identityFlights,
        batchKey,
        async (flightCurrency) => {
          let scheduledTimer: ReturnType<typeof setTimeout> | null = null;
          try {
            if (delayMs > 0) {
              await new Promise<void>((r) => {
                const timer = setTimeout(() => {
                  scheduledTimers.delete(timer);
                  r();
                }, delayMs);
                scheduledTimers.add(timer);
                scheduledTimer = timer;
              });
              if (!flightCurrency.check()) return;
            }

            // A PR whose serving account changed since the batch was planned (a rebind) is
            // left to the next tick: it must not be read as this group's identity. One forgotten
            // since is left out too.
            const batch = planned.filter(
              (ref) => deps.accountOf(ref) === account && stillPlanned(ref),
            );
            if (batch.length === 0 || deps.skips(batch[0]!)) return;

            let attemptRemaining = budget?.snapshot("graphql").remaining ?? null;

            if (deps.connectivity && !deps.connectivity.isOnline()) {
              const batchAttemptAt = Math.max(now(), lastAttemptClock + 1);
              lastAttemptClock = batchAttemptAt;
              for (const ref of batch) {
                recordAttempt(plannedCurrency.get(legacyKey(ref))!, ref, {
                  kind: "offline",
                  remaining: attemptRemaining,
                  at: batchAttemptAt,
                });
              }
              return;
            }

            if (budget) {
              attemptRemaining = budget.snapshot("graphql").remaining ?? null;
              const reservation = budget.reserveFor("graphql", 1);
              if (!reservation.ok) {
                const kind = reservation.reason === "rate-limited" ? "rate-limited" : "budget";
                const resetAtMs = reservation.resetAt ? Date.parse(reservation.resetAt) : NaN;
                const nextAttemptAt =
                  Number.isFinite(resetAtMs) && resetAtMs > now() ? resetAtMs : now() + 30 * 1000;
                const batchAttemptAt = Math.max(now(), lastAttemptClock + 1);
                lastAttemptClock = batchAttemptAt;
                for (const ref of batch) {
                  recordAttempt(plannedCurrency.get(legacyKey(ref))!, ref, {
                    kind,
                    resetAtMs: nextAttemptAt,
                    resetAt: reservation.resetAt ?? undefined,
                    remaining: attemptRemaining,
                    at: batchAttemptAt,
                  });
                }
                return;
              }
            }

            const handles = new Map<string, ObservationHandle>();
            for (const ref of batch) {
              handles.set(legacyKey(ref), store.beginObservation(ref));
            }

            let result: DetailedIdentitiesResult;
            try {
              result = await deps.fetchIdentitiesDetailed!(batch, account);
            } catch (error) {
              // The serving identity changed mid-read (its fence): dropped, as the poller's
              // own currency drops the default's, never counted as a failed attempt.
              if (error instanceof AccountChangedError) return;
              const batchAttemptAt = Math.max(now(), lastAttemptClock + 1);
              lastAttemptClock = batchAttemptAt;
              if (error instanceof RateLimitedError) {
                const resetAtMs = error.resetAt ? Date.parse(error.resetAt) : NaN;
                const nextAttemptAt =
                  Number.isFinite(resetAtMs) && resetAtMs > now() ? resetAtMs : now() + 60 * 1000;
                const rateLimitRemaining = budget?.snapshot("graphql").remaining ?? null;
                const rateLimitResetAt =
                  error.resetAt ?? budget?.snapshot("graphql").resetAt ?? undefined;
                for (const ref of batch) {
                  const handle = handles.get(legacyKey(ref))!;
                  ingestAttempt(handle, {
                    kind: "rate-limited",
                    resetAtMs: nextAttemptAt,
                    resetAt: rateLimitResetAt,
                    remaining: rateLimitRemaining,
                    at: batchAttemptAt,
                  });
                }
              } else if (deps.connectivity && !deps.connectivity.isOnline()) {
                const offlineRemaining = budget?.snapshot("graphql").remaining ?? null;
                for (const ref of batch) {
                  const handle = handles.get(legacyKey(ref))!;
                  ingestAttempt(handle, {
                    kind: "offline",
                    remaining: offlineRemaining,
                    at: batchAttemptAt,
                  });
                }
              } else {
                const message = error instanceof Error ? error.message : String(error);
                const errorRemaining = budget?.snapshot("graphql").remaining ?? null;
                for (const ref of batch) {
                  const handle = handles.get(legacyKey(ref))!;
                  ingestAttempt(handle, {
                    kind: "error",
                    message,
                    remaining: errorRemaining,
                    at: batchAttemptAt,
                  });
                }
              }
              return;
            }

            if (!flightCurrency.check()) return;

            attemptRemaining = budget?.snapshot("graphql").remaining ?? null;
            const postCallRemaining =
              result.remaining ?? budget?.snapshot("graphql").remaining ?? attemptRemaining;
            const postCallResetAt = result.resetAt;
            const batchAttemptAt = Math.max(now(), lastAttemptClock + 1);
            lastAttemptClock = batchAttemptAt;

            for (const ref of batch) {
              const key = legacyKey(ref);
              const handle = handles.get(key)!;
              const outcome = result.byKey[key];
              if (!outcome || outcome.kind === "error") {
                ingestAttempt(handle, {
                  kind: "error",
                  message: result.errorMessage,
                  remaining: postCallRemaining,
                  resetAt: postCallResetAt,
                  at: batchAttemptAt,
                });
              } else if (outcome.kind === "not-found") {
                const committed = store.commit(handle, "identity", { inaccessible: true });
                if (committed && (invalidatedAt.get(key) ?? 0) <= flightInvalidationSeq) {
                  invalidatedAt.delete(key);
                }
                ingestAttempt(handle, {
                  kind: "not-found",
                  remaining: postCallRemaining,
                  resetAt: postCallResetAt,
                  at: batchAttemptAt,
                });
              } else if (outcome.kind === "ok") {
                let heldTransitions: HeldTransition[] = [];
                let ownMergeDropped = false;
                const at = new Date(now()).toISOString();
                const baseline = store.eventBaseline(key);
                if (baseline) {
                  const candidateShared = diffSharedFields(
                    baseline,
                    {
                      headOid: outcome.identity.headRefOid,
                      prState: outcome.identity.state,
                      updatedAt: outcome.identity.updatedAt,
                    },
                    at,
                  );
                  const hasMergedTransition = candidateShared.some(
                    (e) => e.type === "state" && e.from === "OPEN" && e.to === "MERGED",
                  );
                  if (hasMergedTransition && deps.classifyMerge) {
                    const resolvedOwn = deps.ownMergeState
                      ? await Promise.resolve(deps.ownMergeState(ref)).catch(() => null)
                      : null;
                    const mergeResult = deps.classifyMerge(
                      ref,
                      outcome.identity,
                      candidateShared,
                      resolvedOwn,
                    );
                    heldTransitions = mergeResult.held;
                    ownMergeDropped = mergeResult.ownMergeDropped;
                  }
                }

                if (!flightCurrency.check()) return;

                // The handle carries this PR's own currency: `commit` checks it.
                const committed = store.commit(handle, "identity", outcome.identity, {
                  heldTransitions,
                  ownMergeDropped,
                });
                if (committed && (invalidatedAt.get(key) ?? 0) <= flightInvalidationSeq) {
                  invalidatedAt.delete(key);
                }
                ingestAttempt(handle, {
                  kind: "ok",
                  remaining: postCallRemaining,
                  resetAt: postCallResetAt,
                  at: batchAttemptAt,
                });
              }
            }
          } finally {
            if (scheduledTimer !== null) scheduledTimers.delete(scheduledTimer);
            rearmSchedule();
          }
        },
        // Account-level: forgetting one PR must not drop the other PRs' results. Each PR's
        // result is gated by its own handle (`store.beginObservation` captures its currency).
        { capture: () => deps.accountCurrencyOf(account), isDisposed: deps.isDisposed, now },
      );

      flightInvalidationSeqs.set(batchPromise, flightInvalidationSeq);
      // Store flight per individual ref so concurrent ensure([ref]) joins it
      for (const ref of planned) {
        const existing = identityFlights.get(legacyKey(ref));
        if (!existing) {
          identityFlights.set(legacyKey(ref), {
            promise: batchPromise,
            cancel: () => {},
            startedAt: current,
          });
        }
      }
      void batchPromise
        .finally(() => {
          for (const ref of planned) {
            if (identityFlights.get(legacyKey(ref))?.promise === batchPromise) {
              identityFlights.delete(legacyKey(ref));
            }
          }
        })
        .catch(() => {});

      batchPromises.push(batchPromise);
    }

    await Promise.all([...joinedPromises, ...staleJoinedPromises, ...batchPromises]);
    if (recheckAfterJoin.length > 0 && !deps.isDisposed()) {
      await ensure(recheckAfterJoin, "refresh");
    }
    rearmSchedule();
  };

  const identityTier: IdentityTier = {
    nextAttemptAt: (ref) => tierAttempts.get(legacyKey(ref))?.nextAttemptAt ?? null,
    lastAttempt: (ref) => tierAttempts.get(legacyKey(ref))?.lastAttempt ?? null,
    reading: (ref) => identityFlights.has(legacyKey(ref)),
    invalidate: (ref) => {
      invalidatedAt.set(legacyKey(ref), ++invalidationSeq);
    },
    isStale: (ref) => invalidatedAt.has(legacyKey(ref)),
    ensure,
  };

  return {
    tier: identityTier,
    rearmSchedule,
    clearAccountState: (err: Error, owns?: (key: string) => boolean, cancelOwned = false) => {
      if (owns !== undefined) {
        for (const key of tierAttempts.keys()) if (owns(key)) tierAttempts.delete(key);
        for (const key of invalidatedAt.keys()) if (owns(key)) invalidatedAt.delete(key);
        if (cancelOwned) {
          // Cancel any batch whose still-active (non-forgotten) PRs are all selected: a batch
          // that started with `[A, B]` where `A` was already forgotten (`identityFlights.get(A)`
          // removed) still cancels when `B`'s identity resets; one with a remaining unselected PR
          // stays running for that PR. Check multi-PR batch keys first because single-ref entries
          // carry wrapper flights whose `cancel` is a no-op; the batch entry holds the real cancel.
          for (const [key, flight] of identityFlights) {
            if (!key.includes(",")) continue;
            const refs = key.split(",");
            const remaining = refs.filter(
              (r) => identityFlights.get(r)?.promise === flight.promise,
            );
            if (remaining.length === 0 ? !refs.every(owns) : !remaining.every(owns)) continue;
            flight.cancel(err);
            identityFlights.delete(key);
            for (const r of remaining) identityFlights.delete(r);
            forgottenFlights.delete(flight);
          }
          for (const [key, flight] of identityFlights) {
            if (key.includes(",") || !owns(key)) continue;
            flight.cancel(err);
            identityFlights.delete(key);
            forgottenFlights.delete(flight);
          }
        }
        // A batch's flight is keyed by its refs joined, and each ref's entry joins it. Only the
        // ref's own entry goes (a one-PR batch's is its flight): the batch keeps running for
        // its other PRs, and every `ensure` joined to it still resolves.
        for (const [key, flight] of identityFlights) {
          if (key.includes(",") || !owns(key)) continue;
          identityFlights.delete(key);
          forgottenFlights.add(flight);
          void flight.promise.finally(() => forgottenFlights.delete(flight)).catch(() => {});
        }
        return;
      }
      tierAttempts.clear();
      invalidatedAt.clear();
      for (const flight of [...identityFlights.values(), ...forgottenFlights]) flight.cancel(err);
      identityFlights.clear();
      forgottenFlights.clear();
      if (identityScheduleTimer !== null) {
        clearTimeout(identityScheduleTimer);
        identityScheduleTimer = null;
      }
      for (const timer of scheduledTimers) clearTimeout(timer);
      scheduledTimers.clear();
    },
    identityDueAt,
  };
};
