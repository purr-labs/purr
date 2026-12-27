import { randomInt } from "node:crypto";
import type { ReviewPayload } from "@purr/api-types";

import { changeKey, type ChangeKey, type ChangeRef } from "./providers/dispatch.ts";

/** A process owns one epoch; revisions are independently allocated per PR and domain. */
export const processEpoch = randomInt(2 ** 48 - 1);
// oxlint-disable-next-line purr/no-adhoc-state -- registry: per-PR review revision counters for the process lifetime
const reviewRevisions = new Map<ChangeKey, number>();
// oxlint-disable-next-line purr/no-adhoc-state -- registry: per-PR checks observation counters for the process lifetime
const checksRevisions = new Map<ChangeKey, number>();
const allocate = (map: Map<ChangeKey, number>, key: ChangeKey): number => {
  const revision = (map.get(key) ?? 0) + 1;
  map.set(key, revision);
  return revision;
};
/** The review engine's next revision for `change`, counted per change (`changeKey`). */
export const nextReviewRevision = (change: ChangeRef): number =>
  allocate(reviewRevisions, changeKey(change));
/** The poller's next checks revision for `change`, counted per change (`changeKey`). */
export const nextChecksRevision = (change: ChangeRef): number =>
  allocate(checksRevisions, changeKey(change));
export const currentProcessReview = (payload: ReviewPayload): ReviewPayload => {
  if (!payload.stamp || payload.stamp.epoch === processEpoch) return payload;
  const { stamp: _stamp, ...unstamped } = payload;
  return unstamped;
};
