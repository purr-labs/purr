import { nextChecksRevision, processEpoch } from "../processStamps.ts";
import type {
  PrActivityEvent,
  PrActivityPayload,
  PrIdentity,
  PrStackRead,
  PrStackSummaryRead,
} from "@purr/api-types";
import type { Account } from "../account/account.ts";
import type { CurrencyCheck } from "../cache.ts";
import {
  areLowerStackLayersReady,
  isSinglePrReadyToMerge,
  type LiveSiblingMergeFacts,
} from "../readyToMerge.ts";
import type { PrRef } from "../sessions.ts";
import {
  comparableCommit,
  diffSharedFields,
  diffStatusOnly,
  isOwnMerge,
  pruneEvents,
  toReleasedHeldEvent,
  toStackSummary,
  type EventBaseline,
} from "./events.ts";
import {
  HELD_MERGE_RELEASE_MS,
  type HeldTransition,
  type HeldTransitionEntry,
  type IdentityObservationValue,
  type IdentityRecord,
  type ObservationHandle,
  type ObservationOutcome,
  type ObservationTier,
  type Poller,
  type PrStatus,
  type QueueObservation,
  type StatusRecord,
} from "./types.ts";
import { githubChangeRef } from "../providers/dispatch.ts";
import { legacyKey } from "../providers/github/prKeys.ts";

export interface CommitExtras {
  flightIsCurrent?: () => boolean;
  heldTransitions?: HeldTransition[];
  ownMergeDropped?: boolean;
  preserveEventBaselineUpdatedAt?: boolean;
  preserveBaselineHead?: boolean;
  isAck?: boolean;
}

export interface ObservationStoreDeps {
  /**
   * A PR's own currency as `serving` (the account just looked up as serving it): each
   * observation handle carries it, so its principal and its generation are the same account's.
   */
  currencyAs: (ref: PrRef, serving: Account | null | undefined) => CurrencyCheck;
  /** The default account: its host names whose reviews are an observation's own. */
  account?: Account;
  /** The account serving a PR: its principal is who an observation's own reviews are. */
  principalAccountOf?: (ref: PrRef) => Account | null | undefined;
  now: () => number;
  isMutating: (key: string) => boolean;
  getBaseline: (key: string) => PrStatus | undefined;
  onQueueSnapshot?: (key: string, nextSnapshot: QueueObservation) => void;
}

export interface ObservationStore {
  beginObservation: (ref: PrRef) => ObservationHandle;
  ingest: (
    currency: CurrencyCheck,
    tier: "status" | "identity",
    ref: PrRef,
    seq: number,
    value: PrStatus | IdentityObservationValue | { inaccessible: true },
    principal?: { host: string; login: string } | null,
  ) => boolean;
  observationCurrent: (handle: ObservationHandle, tier: "status" | "identity") => boolean;
  commit: (
    handle: ObservationHandle,
    tier: "status" | "identity",
    value: PrStatus | IdentityObservationValue | { inaccessible: true },
    extras?: CommitExtras,
  ) => boolean;
  commitQueue: (
    currency: CurrencyCheck,
    key: string,
    queueEvents: PrActivityEvent[],
    nextSnapshot: QueueObservation,
  ) => boolean;
  observe: Poller["observe"];
  releaseHeld: (
    currency: CurrencyCheck,
    key: string,
    opId: string,
    mergeCommitOid: string | null,
  ) => void;
  releaseMerged: (ref: PrRef, opId: string, mergeCommitOid: string | null) => void;
  statusRecord: (ref: PrRef) => StatusRecord | null;
  identityRecord: (ref: PrRef) => IdentityRecord | null;
  readyToMerge: (ref: PrRef) => boolean | undefined;
  activity: (ref: PrRef) => PrActivityPayload<PrStackSummaryRead, PrStackRead>;
  eventBaseline: (key: string) => EventBaseline | undefined;
  isReleasedAsOwn: (status: PrStatus) => boolean;
  /** Forgets the account-scoped records of the PRs `owns` selects (by ref key); absent, of every PR. */
  clearAccountState: (owns?: (key: string) => boolean) => void;
  clearEventsAndBaseline: (key: string) => void;
}

export const createObservationStore = (deps: ObservationStoreDeps): ObservationStore => {
  const acct = deps.account;
  const now = deps.now;
  const epoch = processEpoch;

  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller status and identity records
  const statusRecords = new Map<string, StatusRecord>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller status and identity records
  const identityRecords = new Map<string, IdentityRecord>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller shared event baseline
  const eventBaselines = new Map<string, EventBaseline>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller per-PR event rings
  const eventsByPr = new Map<string, PrActivityEvent[]>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 poller held merge transitions
  const heldTransitionsByPr = new Map<string, HeldTransitionEntry[]>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 settled merge operations
  const released = new Map<string, { mergeCommitOid: string | null; at: number }>();
  // oxlint-disable-next-line purr/no-adhoc-state -- controller: PR 2 live queue/auto-merge snapshots
  const queueRecords = new Map<string, { observedAt: number; value: QueueObservation }>();

  const beginObservation = (ref: PrRef): ObservationHandle => {
    // A poller made without an account (a test's) counts as github.com's.
    const nextSeq = nextChecksRevision(githubChangeRef(acct?.host().host ?? "github.com", ref));
    const serving = deps.principalAccountOf ? deps.principalAccountOf(ref) : acct;
    const currency = deps.currencyAs(ref, serving);
    const curState = serving?.state();
    const principal =
      curState?.kind === "signed-in"
        ? { host: curState.principal.host, login: curState.principal.login }
        : null;
    return { epoch, seq: nextSeq, currency, ref, principal };
  };

  const ingest = (
    currency: CurrencyCheck,
    tier: "status" | "identity",
    ref: PrRef,
    seq: number,
    value: PrStatus | (PrIdentity<PrStackRead> & { headRefOid: string }) | { inaccessible: true },
    principal: { host: string; login: string } | null = null,
  ): boolean => {
    if (!currency.check()) return false;
    const key = legacyKey(ref);
    const current = now();
    if (tier === "status") {
      if (!("headOid" in value)) return false;
      const existing = statusRecords.get(key);
      if (existing && seq <= existing.seq) return false;
      statusRecords.set(key, { epoch, seq, observedAt: current, value, principal });
      return true;
    }
    if ("headOid" in value) return false;
    const existing = identityRecords.get(key);
    if (existing && seq <= existing.seq) return false;
    identityRecords.set(key, {
      seq,
      observedAt: current,
      value,
      principal,
    });
    return true;
  };

  const observationCurrent = (handle: ObservationHandle, tier: "status" | "identity"): boolean => {
    if (!handle.currency.check()) return false;
    const key = legacyKey(handle.ref);
    const rec = tier === "status" ? statusRecords.get(key) : identityRecords.get(key);
    return (rec?.seq ?? -Infinity) <= handle.seq;
  };

  const resolveHeldTransitions = (
    key: string,
    statusCommit: string | undefined,
    timestamp: number,
    isTimeout = false,
    ownMergeDropped = false,
  ): PrActivityEvent[] => {
    const heldEntries = heldTransitionsByPr.get(key);
    if (!heldEntries || heldEntries.length === 0) return [];

    const remainingHeld: HeldTransitionEntry[] = [];
    const resolvedToPublish: PrActivityEvent[] = [];
    for (const entry of heldEntries) {
      if (isTimeout) {
        clearTimeout(entry.timer);
        const expected = comparableCommit(
          entry.expectedCommit ?? released.get(entry.opId)?.mergeCommitOid,
        );
        if (statusCommit !== undefined && expected !== undefined && statusCommit === expected) {
          // Stored evidence confirms own merge: drop it as own.
        } else {
          // Mismatch or no evidence at all: timeout publishes!
          resolvedToPublish.push(toReleasedHeldEvent(entry, timestamp));
        }
        continue;
      }

      if (statusCommit !== undefined) {
        if (ownMergeDropped) {
          clearTimeout(entry.timer);
          continue;
        }
        if (entry.state === "awaiting-evidence" || released.has(entry.opId)) {
          clearTimeout(entry.timer);
          const expected = comparableCommit(
            entry.expectedCommit ?? released.get(entry.opId)?.mergeCommitOid,
          );
          if (expected !== undefined && statusCommit === expected) {
            // Confirmed own merge: drop it as own.
          } else {
            // Mismatched / external merge: publish held MERGED event.
            resolvedToPublish.push(toReleasedHeldEvent(entry, timestamp));
          }
        } else {
          remainingHeld.push(entry);
        }
      } else {
        remainingHeld.push(entry);
      }
    }
    heldTransitionsByPr.set(key, remainingHeld);
    return resolvedToPublish;
  };

  const releaseHeld = (
    currency: CurrencyCheck,
    key: string,
    opId: string,
    mergeCommitOid: string | null,
    isTimeout = false,
  ): void => {
    if (!currency.check()) return;
    const entries = heldTransitionsByPr.get(key);
    if (!entries || entries.length === 0) return;

    const currentStatus = statusRecords.get(key)?.value;
    const statusCommit = comparableCommit(currentStatus?.lifecycle?.merged?.commitOid);
    const ownCommit = comparableCommit(mergeCommitOid);

    if (isTimeout) {
      const timestamp = now();
      const published = resolveHeldTransitions(key, statusCommit, timestamp, true);
      if (published.length > 0) {
        const currentEvents = eventsByPr.get(key) ?? [];
        const updated = pruneEvents([...published, ...currentEvents], timestamp);
        eventsByPr.set(key, updated);
      }
      return;
    }

    const matching: HeldTransitionEntry[] = [];
    const remaining: HeldTransitionEntry[] = [];
    for (const entry of entries) {
      if (entry.opId === opId) {
        if (statusCommit === undefined && ownCommit !== undefined) {
          entry.state = "awaiting-evidence";
          entry.expectedCommit = ownCommit;
          remaining.push(entry);
          continue;
        }
        matching.push(entry);
      } else {
        remaining.push(entry);
      }
    }
    heldTransitionsByPr.set(key, remaining);

    const timestamp = now();
    for (const entry of matching) {
      clearTimeout(entry.timer);
      const expected =
        entry.expectedCommit !== undefined ? entry.expectedCommit : (ownCommit ?? null);
      const isOwn = statusCommit !== undefined && expected !== null && statusCommit === expected;

      if (!isOwn) {
        const heldEvent = toReleasedHeldEvent(entry, timestamp);
        const currentEvents = eventsByPr.get(key) ?? [];
        const updated = pruneEvents([heldEvent, ...currentEvents], timestamp);
        eventsByPr.set(key, updated);
      }
    }
  };

  const commit = (
    handle: ObservationHandle,
    tier: "status" | "identity",
    value: PrStatus | (PrIdentity<PrStackRead> & { headRefOid: string }) | { inaccessible: true },
    extras?: CommitExtras,
  ): boolean => {
    if (!observationCurrent(handle, tier)) return false;
    if (extras?.flightIsCurrent && !extras.flightIsCurrent()) return false;

    const key = legacyKey(handle.ref);
    const prevStatusRecord = statusRecords.get(key)?.value;

    if ("inaccessible" in value) {
      if (tier !== "identity") return false;
      return ingest(
        handle.currency,
        "identity",
        handle.ref,
        handle.seq,
        { inaccessible: true },
        handle.principal,
      );
    }

    const accepted = ingest(handle.currency, tier, handle.ref, handle.seq, value, handle.principal);
    if (!accepted) return false;

    const statusCommit =
      tier === "status" && "lifecycle" in value
        ? comparableCommit(value.lifecycle?.merged?.commitOid)
        : undefined;

    const timestamp = now();
    const resolvedHeldEvents = resolveHeldTransitions(
      key,
      statusCommit,
      timestamp,
      false,
      extras?.ownMergeDropped ?? false,
    );

    let baseline = eventBaselines.get(key);

    const obsHead = "headOid" in value ? value.headOid : (value.headRefOid ?? "");
    const obsBase = value.baseRefName;
    const obsState = "headOid" in value ? value.prState : value.state;
    const obsDraft = value.isDraft;
    const obsStack = toStackSummary(value.stack);
    const obsUpdatedAt = value.updatedAt;

    if (!baseline) {
      baseline = {
        seq: handle.seq,
        headOid: obsHead,
        baseRefName: obsBase,
        prState: obsState,
        isDraft: obsDraft,
        stack: obsStack,
        updatedAt: obsUpdatedAt ?? "",
      };
      eventBaselines.set(key, baseline);
      return true;
    }

    const at = new Date(now()).toISOString();
    let sharedEvents: PrActivityEvent[] = [];
    const sharedDiffAccepted = handle.seq > baseline.seq;
    const prevBaselineUpdatedAt = baseline.updatedAt;

    if (sharedDiffAccepted) {
      const diffHead = extras?.preserveBaselineHead ? baseline.headOid : obsHead;
      sharedEvents = diffSharedFields(
        baseline,
        {
          headOid: diffHead,
          baseRefName: obsBase,
          prState: obsState,
          isDraft: obsDraft,
          stack: obsStack,
          updatedAt: obsUpdatedAt,
        },
        at,
      );

      baseline.seq = handle.seq;
      if (!extras?.preserveBaselineHead) {
        baseline.headOid = obsHead;
      }
      if (obsBase !== undefined) baseline.baseRefName = obsBase;
      if (obsState !== undefined) baseline.prState = obsState;
      if (obsDraft !== undefined) baseline.isDraft = obsDraft;
      if (obsStack !== undefined) baseline.stack = obsStack;
      if (obsUpdatedAt !== undefined && !extras?.preserveEventBaselineUpdatedAt) {
        baseline.updatedAt = obsUpdatedAt;
      }
    }

    let statusOnlyEvents: PrActivityEvent[] = [];
    if (tier === "status" && "headOid" in value && prevStatusRecord) {
      statusOnlyEvents = diffStatusOnly(
        prevStatusRecord,
        value,
        at,
        handle.principal,
        acct?.host().host,
      );
    }

    const isMutating = deps.isMutating(key);
    const withholdGeneric = isMutating || (extras?.isAck ?? false);
    const typedObserved = sharedEvents.length > 0 || statusOnlyEvents.length > 0;
    const typedEvents = [...sharedEvents, ...statusOnlyEvents];
    if (
      !withholdGeneric &&
      sharedDiffAccepted &&
      !typedObserved &&
      obsUpdatedAt &&
      obsUpdatedAt !== prevBaselineUpdatedAt
    ) {
      typedEvents.push({ type: "activity", at });
    }

    let keptEvents = typedEvents;
    if (extras?.ownMergeDropped) {
      keptEvents = keptEvents.filter((e) => !(e.type === "state" && e.to === "MERGED"));
    }
    if (resolvedHeldEvents.length > 0) {
      keptEvents = [...resolvedHeldEvents, ...keptEvents];
    }

    if (extras?.heldTransitions && extras.heldTransitions.length > 0) {
      if (sharedDiffAccepted) {
        for (const h of extras.heldTransitions) {
          const currentHeld = heldTransitionsByPr.get(key) ?? [];
          const existing = currentHeld.find(
            (e) => e.event.type === "state" && e.event.to === "MERGED",
          );
          if (existing) {
            // An awaiting-lifecycle hold for a PR is unique:
            // a second undecided MERGED candidate for the same PR updates the
            // existing hold's evidence and expected commit; it never appends.
            const updatedExpected = comparableCommit(h.expectedCommit);
            if (updatedExpected !== undefined) {
              existing.expectedCommit = updatedExpected;
            } else if (h.expectedCommit === null) {
              existing.expectedCommit = null;
            }
            if (h.state) {
              existing.state = h.state;
            }
            if (h.opId) {
              existing.opId = h.opId;
            }
            continue;
          }
          const timer = setTimeout(() => {
            releaseHeld(handle.currency, key, h.opId, null, true);
          }, HELD_MERGE_RELEASE_MS);
          const entry: HeldTransitionEntry = {
            event: h.event,
            opId: h.opId,
            observedAt: h.observedAt,
            state: h.state ?? "awaiting-evidence",
            expectedCommit: h.expectedCommit,
            timer,
            currency: handle.currency,
          };
          currentHeld.push(entry);
          heldTransitionsByPr.set(key, currentHeld);
          const settled = released.get(h.opId);
          if (settled !== undefined) {
            releaseHeld(handle.currency, key, h.opId, settled.mergeCommitOid);
          }
        }
        keptEvents = keptEvents.filter(
          (e) =>
            !(
              e.type === "state" &&
              e.to === "MERGED" &&
              extras.heldTransitions!.some(
                (h) => h.event.type === "state" && h.event.to === "MERGED",
              )
            ),
        );
      } else {
        keptEvents = keptEvents.filter((e) => !(e.type === "state" && e.to === "MERGED"));
      }
    }

    if (keptEvents.length > 0) {
      const currentEvents = eventsByPr.get(key) ?? [];
      const updatedEvents = pruneEvents([...keptEvents, ...currentEvents], now());
      eventsByPr.set(key, updatedEvents);
    }

    return true;
  };

  const commitQueue = (
    currency: CurrencyCheck,
    key: string,
    queueEvents: PrActivityEvent[],
    nextSnapshot: QueueObservation,
  ): boolean => {
    if (!currency.check()) return false;
    queueRecords.set(key, { observedAt: now(), value: nextSnapshot });
    deps.onQueueSnapshot?.(key, nextSnapshot);
    if (queueEvents.length > 0) {
      const currentEvents = eventsByPr.get(key) ?? [];
      const updated = pruneEvents([...queueEvents, ...currentEvents], now());
      eventsByPr.set(key, updated);
    }
    return true;
  };

  const observe = ((
    handle: ObservationHandle,
    tier: ObservationTier,
    outcome: ObservationOutcome,
  ): void => {
    if (
      typeof handle !== "object" ||
      handle === null ||
      !("currency" in handle) ||
      !handle.currency
    ) {
      return;
    }

    if (outcome.kind === "ok") {
      commit(handle, tier, outcome.value);
    } else if (tier === "identity" && outcome.kind === "inaccessible") {
      commit(handle, "identity", { inaccessible: true });
    }
  }) as Poller["observe"];

  const releaseMerged = (ref: PrRef, opId: string, mergeCommitOid: string | null): void => {
    const current = now();
    released.set(opId, { mergeCommitOid, at: current });
    for (const [id, entry] of released) {
      if (current - entry.at > HELD_MERGE_RELEASE_MS) released.delete(id);
    }
    const key = legacyKey(ref);
    const entries = heldTransitionsByPr.get(key) ?? [];
    for (const entry of entries) {
      if (entry.opId === opId) {
        releaseHeld(entry.currency, key, opId, mergeCommitOid);
      }
    }
  };

  const statusSelfReady = (key: string, rec: StatusRecord): boolean => {
    const qRec = queueRecords.get(key);
    const status = rec.value;
    return isSinglePrReadyToMerge({
      state: status.prState ?? "OPEN",
      isDraft: Boolean(status.isDraft),
      inMergeQueue: qRec !== undefined ? qRec.value.queue !== null : status.inMergeQueue,
      autoMergeEnabled:
        qRec !== undefined ? qRec.value.autoMerge !== null : status.autoMergeEnabled,
      mergeStateStatus: status.mergeStateStatus,
      mergeable: status.mergeable,
      reviewDecision: status.review?.githubDecision ?? null,
      hasChangesRequestedReview: (status.review?.changesRequestedBy.length ?? 0) > 0,
      checks: status.checks?.overall ?? "none",
    });
  };

  const identitySelfReady = (key: string, rec: IdentityRecord): boolean => {
    if ("inaccessible" in rec.value || rec.value.selfReady !== true) return false;
    const qRec = queueRecords.get(key);
    if (qRec !== undefined && qRec.observedAt >= rec.observedAt) {
      if (qRec.value.queue !== null || qRec.value.autoMerge !== null) return false;
    }
    return true;
  };

  const lookupLiveSiblings = function* (
    ref: PrRef,
    ownerSeq: number,
    ownerObservedAt: number,
  ): Iterable<LiveSiblingMergeFacts> {
    const prefix = `${ref.owner.toLowerCase()}/${ref.repo.toLowerCase()}#`;
    const seen = new Set<string>();
    for (const k of statusRecords.keys()) {
      if (k.startsWith(prefix)) seen.add(k);
    }
    for (const k of identityRecords.keys()) {
      if (k.startsWith(prefix)) seen.add(k);
    }
    for (const k of seen) {
      const number = Number(k.slice(prefix.length));
      if (!Number.isFinite(number) || number === ref.number) continue;
      const sRec = statusRecords.get(k);
      const iRec = identityRecords.get(k);
      const sSeq = sRec?.seq ?? -1;
      const iSeq = iRec?.seq ?? -1;
      const qRec = queueRecords.get(k);

      if (iSeq > sSeq && iRec) {
        if ("inaccessible" in iRec.value) continue;
        const newerThanOwner =
          iRec.seq > ownerSeq || (qRec !== undefined && qRec.observedAt > ownerObservedAt);
        yield {
          number,
          stackNumber: iRec.value.stack?.number,
          position: iRec.value.stack?.position,
          state: iRec.value.state ?? "OPEN",
          selfReady: identitySelfReady(k, iRec),
          newerThanOwner,
        };
      } else if (sRec) {
        const newerThanOwner =
          sRec.seq > ownerSeq || (qRec !== undefined && qRec.observedAt > ownerObservedAt);
        yield {
          number,
          stackNumber: sRec.value.stack?.number,
          position: sRec.value.stack?.position,
          state: sRec.value.prState ?? "OPEN",
          selfReady: statusSelfReady(k, sRec),
          newerThanOwner,
        };
      }
    }
  };

  const readyToMerge = (ref: PrRef): boolean | undefined => {
    const key = legacyKey(ref);
    const sRec = statusRecords.get(key);
    if (!sRec) return undefined;
    if (!statusSelfReady(key, sRec)) return false;
    return areLowerStackLayersReady({
      stack: sRec.value.stack,
      stackLayers: sRec.value.stackLayers,
      baseRefName: sRec.value.baseRefName,
      siblings: lookupLiveSiblings(ref, sRec.seq, sRec.observedAt),
    });
  };

  const activity = (ref: PrRef): PrActivityPayload<PrStackSummaryRead, PrStackRead> => {
    const key = legacyKey(ref);
    const currentEvents = eventsByPr.get(key) ?? [];
    const events = pruneEvents(currentEvents, now());
    eventsByPr.set(key, events);
    const publicEvents = events.filter((e) => !("own" in e && e.own === true));

    const sRec = statusRecords.get(key);
    const iRec = identityRecords.get(key);
    const sSeq = sRec?.seq ?? -1;
    const iSeq = iRec?.seq ?? -1;

    if (iSeq > sSeq && iRec) {
      if ("inaccessible" in iRec.value) {
        return {
          headOid: "",
          updatedAt: "",
          checksOverall: "none",
          events: publicEvents,
          inaccessible: true,
        };
      }
      const id = iRec.value;
      const idReady =
        identitySelfReady(key, iRec) &&
        areLowerStackLayersReady({
          stack: id.stack,
          stackLayers: id.stackLayers,
          baseRefName: id.baseRefName,
          siblings: lookupLiveSiblings(ref, iRec.seq, iRec.observedAt),
        });
      return {
        headOid: id.headRefOid ?? "",
        updatedAt: id.updatedAt ?? "",
        checksOverall: "none",
        events: publicEvents,
        ...(id.state !== undefined && { prState: id.state }),
        ...(id.isDraft !== undefined && { isDraft: id.isDraft }),
        ...(id.title !== undefined && { title: id.title }),
        ...(id.stack !== undefined && { stack: id.stack }),
        ...(idReady && { readyToMerge: true }),
      };
    }

    if (sRec) {
      const s = sRec.value;
      const ready = readyToMerge(ref);
      return {
        updatedAt: s.updatedAt,
        headOid: s.headOid,
        checksOverall: s.checks?.overall ?? "none",
        events: publicEvents,
        ...(s.prState !== undefined && { prState: s.prState }),
        ...(s.isDraft !== undefined && { isDraft: s.isDraft }),
        ...(s.title !== undefined && { title: s.title }),
        ...(s.stack !== undefined && { stack: s.stack }),
        ...(ready === true && { readyToMerge: true }),
      };
    }

    return { updatedAt: "", headOid: "", checksOverall: "none", events: [] };
  };

  return {
    beginObservation,
    ingest,
    observationCurrent,
    commit,
    commitQueue,
    observe,
    releaseHeld,
    releaseMerged,
    statusRecord: (ref) => statusRecords.get(legacyKey(ref)) ?? null,
    identityRecord: (ref) => identityRecords.get(legacyKey(ref)) ?? null,
    readyToMerge,
    activity,
    eventBaseline: (key) => eventBaselines.get(key),
    isReleasedAsOwn: (status) => {
      for (const entry of released.values()) {
        if (isOwnMerge(status, entry.mergeCommitOid)) return true;
      }
      return false;
    },
    clearAccountState: (owns = () => true) => {
      for (const records of [
        statusRecords,
        identityRecords,
        queueRecords,
        eventBaselines,
        eventsByPr,
      ]) {
        for (const key of records.keys()) if (owns(key)) records.delete(key);
      }
      for (const [key, entries] of heldTransitionsByPr) {
        if (!owns(key)) continue;
        for (const entry of entries) clearTimeout(entry.timer);
        heldTransitionsByPr.delete(key);
      }
    },
    clearEventsAndBaseline: (key: string) => {
      eventBaselines.delete(key);
      eventsByPr.delete(key);
    },
  };
};
