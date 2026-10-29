import type { PrRefPayload } from "@purr/api-types";
import { dropAllLayers } from "./pendingReview.ts";
import { needAll } from "./reviewDemand.ts";

const canonicalKey = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;
type OwnerChangeListener = (pr: PrRefPayload, revision?: number) => void;
// oxlint-disable-next-line purr/no-adhoc-state -- per-PR owner epoch, not server data
const epochs = new Map<string, number>();
// oxlint-disable-next-line purr/no-adhoc-state -- owner-change subscriptions
const listeners = new Set<OwnerChangeListener>();

export const closeTabReviewOwners = (key: string): void => {
  epochs.delete(key.toLowerCase());
};

/** The highest owner-ledger epoch seen for this PR, or 0. */
export const epochOf = (pr: PrRefPayload): number => epochs.get(canonicalKey(pr)) ?? 0;

/** Records the ordered owner-ledger epoch, not a process stamp. */
export const seeEpoch = (
  pr: PrRefPayload,
  epoch: number,
  revision?: number,
): "lower" | "same" | "higher" => {
  const key = canonicalKey(pr),
    current = epochOf(pr);
  if (epoch < current) return "lower";
  if (epoch === current) {
    if (!epochs.has(key)) epochs.set(key, epoch);
    return "same";
  }
  epochs.set(key, epoch);
  for (const listener of listeners) listener(pr, revision);
  return "higher";
};

export const onOwnerChange = (listener: OwnerChangeListener): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const installOwnerListener = (): (() => void) =>
  onOwnerChange((pr, revision) => {
    dropAllLayers(pr);
    needAll(pr, revision ?? "fresh");
  });

export const resetReviewOwners = (): void => {
  epochs.clear();
  listeners.clear();
};
