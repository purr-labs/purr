import type { PrRefPayload, LedgerStamp } from "@purr/api-types";
import { seeEpoch } from "./reviewOwners.ts";

export class SupersededAnswer extends Error {
  constructor(message = "review answer superseded by a higher epoch or newer revision") {
    super(message);
    this.name = "SupersededAnswer";
  }
}

export interface Stamped {
  stamp: LedgerStamp;
  complete?: boolean;
}

/** Whether `next` replaces `current` as the entry's snapshot (spec §3.2). */
export const adopts = (pr: PrRefPayload, current: Stamped | undefined, next: Stamped): boolean => {
  if (current?.stamp) {
    seeEpoch(pr, current.stamp.epoch);
  }
  const status = seeEpoch(pr, next.stamp.epoch);
  if (status === "lower") return false;
  if (status === "higher") return true;
  if (next.complete === false) return current === undefined;
  return (
    current === undefined ||
    current.stamp.epoch < next.stamp.epoch ||
    next.stamp.revision >= current.stamp.revision
  );
};
