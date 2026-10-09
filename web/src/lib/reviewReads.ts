import type { MarksPayload, PrRefPayload, RangeViewPayload, SessionPayload } from "@purr/api-types";
import { queryClient } from "../queryClient.ts";
import {
  marksKey,
  marksQueryOptions,
  prKey,
  rangeViewKey,
  rangeViewQuery,
  sessionKey,
  sessionQueryOptions,
} from "../queries.ts";
import { marksScopeOf } from "./pendingReview.ts";
import { epochOf } from "./reviewOwners.ts";
import { onTabClose, useUi } from "../store.ts";

import { parsePrRefKey } from "./prRef.ts";

export type EntryKey =
  | { kind: "session" }
  | { kind: "range"; scope: string }
  | { kind: "marks"; scope: string };

export type Need = number | "fresh";

export interface StoredNeed {
  epoch: number;
  target: Need;
  raisedAt: number;
}

interface EntryState {
  pr: PrRefPayload;
  entry: EntryKey;
  need: StoredNeed | null;
  firstUnmetTime: number | null;
  previousStart: number;
  failures: number;
  timer: ReturnType<typeof setTimeout> | null;
}

const BACKOFF = [1000, 2000, 5000, 10000, 30000];

const prKeyStr = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;

const entryKeyStr = (entry: EntryKey): string =>
  entry.kind === "session" ? "session" : `${entry.kind}:${entry.scope}`;

const fullKey = (pr: PrRefPayload, entry: EntryKey): string =>
  `${prKeyStr(pr)}|${entryKeyStr(entry)}`;

const isSamePr = (a: PrRefPayload, b: PrRefPayload): boolean =>
  a.owner.toLowerCase() === b.owner.toLowerCase() &&
  a.repo.toLowerCase() === b.repo.toLowerCase() &&
  a.number === b.number;

const entryStates = new Map<string, EntryState>();
const queueIdleSinceMap = new Map<string, number | null>();
const prefetchedScopes = new Map<string, string>();

export const markPrefetchedRangeScope = (pr: PrRefPayload, scope: string | null): void => {
  const key = prKeyStr(pr);
  const oldScope = prefetchedScopes.get(key);
  if (oldScope === scope) return;

  if (scope === null) {
    prefetchedScopes.delete(key);
  } else {
    prefetchedScopes.set(key, scope);
  }

  if (oldScope !== undefined && oldScope !== scope) {
    const oldState = entryStates.get(fullKey(pr, { kind: "range", scope: oldScope }));
    if (oldState?.timer && !isEntryShown(pr, { kind: "range", scope: oldScope })) {
      clearTimeout(oldState.timer);
      oldState.timer = null;
      void queryClient.invalidateQueries({
        queryKey: rangeViewKey(pr, oldScope),
        refetchType: "none",
      });
    }
  }

  if (scope !== null) {
    triggerReaderIfDue(pr, { kind: "range", scope });
  }
};

export const isEntryShown = (pr: PrRefPayload, entry: EntryKey): boolean => {
  const routed = useUi.getState().pr;
  if (!routed) return false;
  if (!isSamePr(routed, pr)) {
    return false;
  }

  if (entry.kind === "session") {
    return true;
  }

  if (entry.kind === "range") {
    const currentScope = useUi.getState().scope;
    if (entry.scope === currentScope) return true;
    const prefetched = prefetchedScopes.get(prKeyStr(pr));
    if (prefetched !== undefined && prefetched === entry.scope) return true;
    return false;
  }

  if (entry.kind === "marks") {
    const normScope = marksScopeOf(entry.scope);
    const qKey = marksKey(pr, normScope);
    const query = queryClient.getQueryCache().find({ queryKey: qKey });
    if (!query) return false;
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- inspects query observers to detect whether an enabled observer exists
    const observers = (query as unknown as { observers?: { options?: { enabled?: boolean } }[] })
      .observers;
    return observers?.some((o) => o.options?.enabled !== false) ?? false;
  }

  return false;
};

const getQueryKey = (pr: PrRefPayload, entry: EntryKey) => {
  if (entry.kind === "session") return sessionKey(pr);
  if (entry.kind === "range") return rangeViewKey(pr, entry.scope);
  return marksKey(pr, marksScopeOf(entry.scope));
};

const executeFetch = (pr: PrRefPayload, entry: EntryKey): Promise<unknown> => {
  if (entry.kind === "session") {
    return queryClient.fetchQuery({ ...sessionQueryOptions(pr), staleTime: 0 });
  }
  if (entry.kind === "range") {
    return queryClient.fetchQuery({ ...rangeViewQuery(pr, entry.scope), staleTime: 0 });
  }
  return queryClient.fetchQuery({ ...marksQueryOptions(pr, entry.scope), staleTime: 0 });
};

const getSnapshot = (
  pr: PrRefPayload,
  entry: EntryKey,
): { stamp?: { epoch: number; revision: number }; complete?: boolean } | undefined => {
  if (entry.kind === "session") {
    return queryClient.getQueryData<SessionPayload>(sessionKey(pr));
  }
  if (entry.kind === "range") {
    return queryClient.getQueryData<RangeViewPayload>(rangeViewKey(pr, entry.scope));
  }
  return queryClient.getQueryData<MarksPayload>(marksKey(pr, marksScopeOf(entry.scope)));
};

const reconcileNeedEpoch = (state: EntryState): void => {
  if (state.need === null) return;
  const currentEpoch = epochOf(state.pr);
  if (currentEpoch > 0) {
    if (state.need.epoch === 0) {
      state.need.epoch = currentEpoch;
    } else if (state.need.epoch !== currentEpoch && typeof state.need.target === "number") {
      state.need = { epoch: currentEpoch, target: "fresh", raisedAt: Date.now() };
    }
  }
};

const isNeedMet = (state: EntryState): boolean => {
  if (state.need === null) return true;
  const currentEpoch = epochOf(state.pr);
  if (state.need.epoch !== currentEpoch) return false;
  if (state.need.target === "fresh") return false;

  const snapshot = getSnapshot(state.pr, state.entry);
  if (!snapshot?.stamp) return false;
  if (snapshot.stamp.epoch !== currentEpoch) return false;
  if (snapshot.complete === false) return false;

  return snapshot.stamp.revision >= state.need.target;
};

const computeDelay = (state: EntryState): number => {
  const now = Date.now();
  if (state.failures > 0) {
    const backoffMs = BACKOFF[Math.min(state.failures - 1, BACKOFF.length - 1)]!;
    const dueTime = (state.previousStart || now) + backoffMs;
    return Math.max(0, dueTime - now);
  }

  const pKey = prKeyStr(state.pr);
  const idleSince = queueIdleSinceMap.get(pKey);
  const queueIdleTime = idleSince === null ? Infinity : (idleSince ?? now);

  const firstUnmet = state.firstUnmetTime ?? now;
  const deadline = firstUnmet + 1000;
  const idleDue = queueIdleTime + 500;

  const targetDue = Math.min(idleDue, deadline);
  const floorDue = state.previousStart > 0 ? state.previousStart + 1000 : targetDue;

  const dueTime = Math.max(floorDue, targetDue);
  return Math.max(0, dueTime - now);
};

const scheduleReader = (state: EntryState): void => {
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }

  reconcileNeedEpoch(state);
  if (isNeedMet(state)) {
    state.need = null;
    state.firstUnmetTime = null;
    return;
  }

  const delay = computeDelay(state);
  state.timer = setTimeout(() => {
    void executeReader(state);
  }, delay);
};

const executeReader = async (state: EntryState): Promise<void> => {
  state.timer = null;

  if (!isEntryShown(state.pr, state.entry)) {
    const qKey = getQueryKey(state.pr, state.entry);
    void queryClient.invalidateQueries({ queryKey: qKey, refetchType: "none" });
    return;
  }

  reconcileNeedEpoch(state);
  if (isNeedMet(state)) {
    state.need = null;
    state.firstUnmetTime = null;
    return;
  }

  const qKey = getQueryKey(state.pr, state.entry);
  const queryState = queryClient.getQueryState(qKey);
  const joinedInFlight = queryState?.fetchStatus === "fetching";

  const start = Date.now();
  let succeeded = false;
  let isComplete = false;

  try {
    const res = await executeFetch(state.pr, state.entry);
    succeeded = true;
    if (!joinedInFlight) {
      state.previousStart = start;
    }
    isComplete =
      typeof res === "object" && res !== null && "complete" in res ? res.complete !== false : true;
    if (isComplete) {
      if (state.need?.target === "fresh") {
        if (!joinedInFlight && start >= state.need.raisedAt) {
          state.need = null;
          state.firstUnmetTime = null;
        }
      } else {
        reconcileNeedEpoch(state);
        if (isNeedMet(state)) {
          state.need = null;
          state.firstUnmetTime = null;
        }
      }
    }
  } catch {
    if (!joinedInFlight) {
      state.previousStart = start;
    }
    state.failures++;
  }

  if (succeeded) {
    if (state.need === null) {
      state.failures = 0;
      return;
    }
    if (isComplete && state.need.target === "fresh") {
      state.failures = 0;
    } else {
      state.failures++;
    }
  }

  scheduleReader(state);
};

const triggerReaderIfDue = (pr: PrRefPayload, entry: EntryKey): void => {
  const key = fullKey(pr, entry);
  const state = entryStates.get(key);
  if (state && state.need !== null && isEntryShown(pr, entry)) {
    scheduleReader(state);
  }
};

export const need = (
  pr: PrRefPayload,
  entry: EntryKey,
  target: Need,
  epoch: number = epochOf(pr),
): void => {
  const currentEpoch = epochOf(pr);
  const now = Date.now();
  let effectiveEpoch = epoch;
  let effectiveTarget = target;
  if (
    currentEpoch > 0 &&
    effectiveEpoch > 0 &&
    effectiveEpoch !== currentEpoch &&
    typeof effectiveTarget === "number"
  ) {
    effectiveTarget = "fresh";
    effectiveEpoch = currentEpoch;
  }
  const key = fullKey(pr, entry);
  let state = entryStates.get(key);
  if (!state) {
    state = {
      pr,
      entry,
      need: null,
      firstUnmetTime: null,
      previousStart: 0,
      failures: 0,
      timer: null,
    };
    entryStates.set(key, state);
  }

  if (
    currentEpoch > 0 &&
    state.need !== null &&
    state.need.epoch > 0 &&
    state.need.epoch !== currentEpoch &&
    typeof state.need.target === "number"
  ) {
    state.need = { epoch: currentEpoch, target: "fresh", raisedAt: now };
  }

  if (state.need === null) {
    state.need = { epoch: effectiveEpoch, target: effectiveTarget, raisedAt: now };
    state.firstUnmetTime = now;
  } else if (effectiveTarget === "fresh") {
    state.need = { epoch: currentEpoch, target: "fresh", raisedAt: now };
    state.firstUnmetTime ??= now;
  } else if (typeof state.need.target === "number") {
    state.need = {
      epoch: currentEpoch,
      target: Math.max(state.need.target, effectiveTarget),
      raisedAt: state.need.raisedAt,
    };
  }

  if (!isEntryShown(pr, entry)) {
    const qKey = getQueryKey(pr, entry);
    void queryClient.invalidateQueries({ queryKey: qKey, refetchType: "none" });
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
    return;
  }

  scheduleReader(state);
};

export const needViews = (pr: PrRefPayload, target: Need, epoch?: number): void => {
  const pKey = prKey(pr);
  const queries = queryClient.getQueryCache().findAll({ predicate: (q) => q.queryKey[1] === pKey });

  const seen = new Set<string>();
  for (const q of queries) {
    const kind = q.queryKey[0];
    const scope = q.queryKey[2];
    if (kind === "range" && typeof scope === "string") {
      if (!seen.has(`range:${scope}`)) {
        seen.add(`range:${scope}`);
        need(pr, { kind: "range", scope }, target, epoch);
      }
    } else if (kind === "marks" && typeof scope === "string") {
      if (!seen.has(`marks:${scope}`)) {
        seen.add(`marks:${scope}`);
        need(pr, { kind: "marks", scope }, target, epoch);
      }
    }
  }
};

export const needAll = (pr: PrRefPayload, target: Need, epoch?: number): void => {
  need(pr, { kind: "session" }, target, epoch);
  needViews(pr, target, epoch);
};

export const queueActivity = (pr: PrRefPayload, isBusy?: boolean): void => {
  const key = prKeyStr(pr);
  const now = Date.now();
  if (isBusy === true) {
    queueIdleSinceMap.set(key, null);
  } else {
    queueIdleSinceMap.set(key, now);
  }

  for (const state of entryStates.values()) {
    if (prKeyStr(state.pr) === key && state.need !== null && isEntryShown(state.pr, state.entry)) {
      scheduleReader(state);
    }
  }
};

export const stopReads = (pr: PrRefPayload): void => {
  const pKey = prKeyStr(pr);
  for (const [k, state] of entryStates.entries()) {
    if (prKeyStr(state.pr) === pKey) {
      if (state.timer) {
        clearTimeout(state.timer);
        state.timer = null;
      }
      entryStates.delete(k);
    }
  }

  prefetchedScopes.delete(pKey);
  queueIdleSinceMap.delete(pKey);

  void queryClient.invalidateQueries({ queryKey: sessionKey(pr), refetchType: "none" });
  void queryClient.invalidateQueries({ queryKey: ["range", prKey(pr)], refetchType: "none" });
  void queryClient.invalidateQueries({ queryKey: ["marks", prKey(pr)], refetchType: "none" });
};

export const resetReviewReads = (): void => {
  for (const state of entryStates.values()) {
    if (state.timer) {
      clearTimeout(state.timer);
      state.timer = null;
    }
  }
  entryStates.clear();
  queueIdleSinceMap.clear();
  prefetchedScopes.clear();
};

useUi.subscribe((state, prevState) => {
  if (state.pr !== prevState.pr || state.scope !== prevState.scope) {
    if (state.pr) {
      for (const entryState of entryStates.values()) {
        if (
          isSamePr(entryState.pr, state.pr) &&
          entryState.need !== null &&
          isEntryShown(entryState.pr, entryState.entry)
        ) {
          scheduleReader(entryState);
        }
      }
    }
  }
});

onTabClose(stopReads);

queryClient.getQueryCache().subscribe((event) => {
  if (event.type === "observerAdded") {
    const qKey = event.query.queryKey;
    if (qKey[0] === "marks" && typeof qKey[1] === "string" && typeof qKey[2] === "string") {
      const pr = parsePrRefKey(qKey[1]);
      if (pr) {
        triggerReaderIfDue(pr, { kind: "marks", scope: qKey[2] });
      }
    }
  }
});
