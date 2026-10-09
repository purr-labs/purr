import type { PrRefPayload } from "@purr/api-types";
import { dropAllLayers } from "./pendingReview.ts";
import { needAll } from "./reviewReads.ts";

const canonicalKey = ({ owner, repo, number }: PrRefPayload): string =>
  `${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`;

type OwnerChangeListener = (pr: PrRefPayload) => void;

const epochs = new Map<string, number>();
const listeners = new Set<OwnerChangeListener>();

/** The highest epoch seen for the PR, or 0. */
export const epochOf = (pr: PrRefPayload): number => epochs.get(canonicalKey(pr)) ?? 0;

/** Records an answer's epoch: "lower" (ignore it), "same", or "higher" (another owner: the caller resets). */
export const seeEpoch = (pr: PrRefPayload, epoch: number): "lower" | "same" | "higher" => {
  const key = canonicalKey(pr);
  const current = epochOf(pr);
  if (epoch < current) {
    return "lower";
  }
  if (epoch === current) {
    if (!epochs.has(key)) {
      epochs.set(key, epoch);
    }
    return "same";
  }
  // epoch > current
  epochs.set(key, epoch);
  for (const listener of listeners) {
    listener(pr);
  }
  return "higher";
};

export const onOwnerChange = (listener: OwnerChangeListener): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const installOwnerListener = (): (() => void) => {
  return onOwnerChange((pr) => {
    dropAllLayers(pr);
    needAll(pr, "fresh");
  });
};

export const resetReviewOwners = (): void => {
  epochs.clear();
  listeners.clear();
};
