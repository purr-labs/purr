import type { PrRef } from "@purr/github-refs";
import { randomInt } from "node:crypto";
import type { ReviewPayload } from "@purr/api-types";

import { legacyKey } from "./providers/github/prKeys.ts";

/** A process owns one epoch; revisions are independently allocated per PR and domain. */
export const processEpoch = randomInt(2 ** 48 - 1);
// oxlint-disable-next-line purr/no-adhoc-state -- registry: per-PR review revision counters for the process lifetime
const reviewRevisions = new Map<string, number>();
// oxlint-disable-next-line purr/no-adhoc-state -- registry: per-PR checks observation counters for the process lifetime
const checksRevisions = new Map<string, number>();
export const refKey = (ref: PrRef): string => legacyKey(ref);
const allocate = (map: Map<string, number>, ref: PrRef): number => {
  const key = refKey(ref);
  const revision = (map.get(key) ?? 0) + 1;
  map.set(key, revision);
  return revision;
};
export const nextReviewRevision = (ref: PrRef): number => allocate(reviewRevisions, ref);
export const nextChecksRevision = (ref: PrRef): number => allocate(checksRevisions, ref);
export const currentProcessReview = (payload: ReviewPayload): ReviewPayload => {
  if (!payload.stamp || payload.stamp.epoch === processEpoch) return payload;
  const { stamp: _stamp, ...unstamped } = payload;
  return unstamped;
};
