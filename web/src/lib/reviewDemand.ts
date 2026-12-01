/* oxlint-disable eslint/no-restricted-properties, purr/query-definitions -- cache lifecycle coordination operates on query predicates, not query definitions */
import { replaceEqualDeep, type Query } from "@tanstack/react-query";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import type { PrRefPayload, SessionPayload, LedgerStamp } from "@purr/api-types";
import { defaultRefetchInterval } from "../queries/defineTypes.ts";
import { isArea, keyPr, keyScope, prKey, sessionKey } from "../queries/keys.ts";
import { queryClient } from "../queryClient.ts";
import { elsewhere } from "../queries/snapshot.ts";
import { includesLedgerRevision } from "./stamp.ts";
import { epochOf } from "./reviewOwners.ts";

export type EntryKey = { kind: "session" } | { kind: "range" | "marks"; scope: string };
export type Need = number | "fresh";
export interface ReviewReadDemand {
  generation: number;
  required?: LedgerStamp;
}
interface ReviewReadUi {
  sequence: number;
  demands: Readonly<Record<string, ReviewReadDemand>>;
  prefetched: Readonly<Record<string, string>>;
}
const GENERATION = Symbol("review read generation");
type ReadAnswer = { stamp?: LedgerStamp; complete?: boolean; [GENERATION]?: number };

const store = createStore<ReviewReadUi>(() => ({ sequence: 0, demands: {}, prefetched: {} }));

export const getReviewDemand = (pr: PrRefPayload): ReviewReadDemand | undefined =>
  store.getState().demands[prKey(pr)];
export const reviewGeneration = (pr: PrRefPayload): number => getReviewDemand(pr)?.generation ?? 0;
export const tagReviewAnswer = <T extends object>(answer: T, generation: number): T => {
  const tagged = { ...answer };
  Object.defineProperty(tagged, GENERATION, { value: generation });
  return tagged;
};

/** Preserve the captured generation while retaining TanStack's normal structural sharing. */
export const shareReviewAnswer = (previous: unknown, next: unknown): unknown => {
  if (next === null || typeof next !== "object") return replaceEqualDeep(previous, next);
  const shared = replaceEqualDeep(previous, next);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const before = previous as ReadAnswer | undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const after = next as ReadAnswer;
  const generation = after[GENERATION];
  if (shared === previous && before?.[GENERATION] === generation) return shared;
  const result = shared === previous ? { ...shared } : shared;
  if (generation !== undefined) Object.defineProperty(result, GENERATION, { value: generation });
  return result;
};

const meets = (
  data: ReadAnswer | undefined,
  generation: number,
  required?: LedgerStamp,
): boolean => {
  if (!data || data.complete === false || (data[GENERATION] ?? 0) < generation) return false;
  if (!required) return true;
  return includesLedgerRevision(data.stamp, required);
};

export const reviewReadInterval = (
  pr: PrRefPayload,
  query: Query<any, any, any, any>,
): number | false => {
  if (elsewhere(pr)) return false;
  const demand = getReviewDemand(pr);
  if (query.state.status === "error") return false;
  if (query.state.status !== "success") return defaultRefetchInterval(query);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  const data = query.state.data as ReadAnswer | undefined;
  return meets(data, demand?.generation ?? 0, demand?.required) ? false : 1_000;
};

const isReviewRead = (q: Query<any, any, any, any>, ref: PrRefPayload): boolean =>
  keyPr(q.queryKey) === prKey(ref) &&
  (isArea(q.queryKey, "session") || isArea(q.queryKey, "range") || isArea(q.queryKey, "marks"));

const raise = (pr: PrRefPayload, target: Need, epoch: number): boolean => {
  if (elsewhere(pr)) return false;
  const key = prKey(pr),
    currentEpoch =
      epochOf(pr) || queryClient.getQueryData<SessionPayload>(sessionKey(pr))?.stamp.epoch || 0;
  if (typeof target === "number" && epoch > 0 && currentEpoch > 0 && epoch < currentEpoch)
    return false;
  store.setState((state) => {
    const old = state.demands[key] ?? { generation: 0 };
    if (target === "fresh")
      return {
        sequence: state.sequence + 1,
        demands: { ...state.demands, [key]: { ...old, generation: state.sequence + 1 } },
      };
    const required = { epoch: epoch || currentEpoch, revision: target };
    const prior = old.required;
    const next = prior && includesLedgerRevision(prior, required) ? prior : required;
    return { demands: { ...state.demands, [key]: { ...old, required: next } } };
  });
  return true;
};
const invalidate = (pr: PrRefPayload, target?: EntryKey | "views"): void => {
  void queryClient.invalidateQueries({
    refetchType: "none",
    predicate: (q) => {
      if (!isReviewRead(q, pr)) return false;
      if (!target) return true;
      if (target === "views") return !isArea(q.queryKey, "session");
      return (
        isArea(q.queryKey, target.kind) &&
        (target.kind === "session" || keyScope(q.queryKey) === target.scope)
      );
    },
  });
};
const request = (
  pr: PrRefPayload,
  target: Need,
  epoch: number,
  entry?: EntryKey | "views",
): void => {
  if (!raise(pr, target, epoch)) return;
  invalidate(pr, target === "fresh" ? entry : undefined);
};
export const need = (pr: PrRefPayload, entry: EntryKey, target: Need, epoch?: number): void => {
  request(pr, target, epoch ?? epochOf(pr), entry);
};
export const needAll = (pr: PrRefPayload, target: Need, epoch?: number): void => {
  request(pr, target, epoch ?? epochOf(pr));
};
export const needViews = (pr: PrRefPayload, target: Need, epoch?: number): void => {
  request(pr, target, epoch ?? epochOf(pr), "views");
};
export const invalidateReviewViews = (pr: PrRefPayload): void => {
  void queryClient.invalidateQueries(
    {
      predicate: (q) => isReviewRead(q, pr) && !isArea(q.queryKey, "session"),
      refetchType: "active",
    },
    { cancelRefetch: false },
  );
};
export const getPrefetchedRangeScope = (pr: PrRefPayload): string | undefined =>
  store.getState().prefetched[prKey(pr)];
export const usePrefetchedRangeScope = (pr: PrRefPayload | null): string | undefined =>
  useStore(store, (state) => (pr ? state.prefetched[prKey(pr)] : undefined));
export const markPrefetchedRangeScope = (pr: PrRefPayload, scope: string | null): void => {
  const key = prKey(pr);
  store.setState((state) => {
    if (state.prefetched[key] === (scope ?? undefined)) return state;
    const next = { ...state.prefetched };
    if (scope === null) delete next[key];
    else next[key] = scope;
    return { prefetched: next };
  });
};
/**
 * An account reset of the PRs `owns` accepts (every PR by default): their
 * review reads need an answer read after it, and their prefetched range
 * scopes are forgotten. Other PRs' demands stand: a PR served by another
 * identity is untouched by a global change (spec §7).
 */
export const advanceReviewDemandOnAccountChange = (
  owns: (pr: string) => boolean = () => true,
): void => {
  const keys = new Set(Object.keys(store.getState().demands).filter(owns));
  for (const q of queryClient.getQueryCache().getAll()) {
    const key = keyPr(q.queryKey);
    if (
      key &&
      owns(key) &&
      (isArea(q.queryKey, "session") || isArea(q.queryKey, "range") || isArea(q.queryKey, "marks"))
    )
      keys.add(key);
  }
  store.setState((state) => {
    const next = { ...state.demands };
    let sequence = state.sequence;
    for (const key of keys) next[key] = { generation: ++sequence };
    const prefetched = Object.fromEntries(
      Object.entries(state.prefetched).filter(([key]) => !owns(key)),
    );
    return { sequence, demands: next, prefetched };
  });
  void queryClient.invalidateQueries({
    refetchType: "none",
    predicate: (q) => {
      const key = keyPr(q.queryKey);
      return (
        key !== null &&
        keys.has(key) &&
        (isArea(q.queryKey, "session") ||
          isArea(q.queryKey, "range") ||
          isArea(q.queryKey, "marks"))
      );
    },
  });
};

export const closeTabReviewDemand = (key: string): void => {
  store.setState((state) => {
    const demands = { ...state.demands },
      prefetched = { ...state.prefetched };
    delete demands[key];
    delete prefetched[key];
    return { demands, prefetched };
  });
};
/** Test isolation resets the UI demand slice. */
export const resetReviewDemandForTests = (): void => {
  store.setState({ sequence: 0, demands: {}, prefetched: {} });
};
