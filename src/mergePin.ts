// The one confirmation-pin derivation (async-merge spec §3.3): the action, the
// head, where it lands, whether a queue is in the way, which layers ride along,
// and what blocks it. The gate recomputes it from its own fresh reads and refuses
// on any difference, so a changed blocker clears a consent given for another.

import { createHash } from "node:crypto";

import type {
  MergeBlockedReason,
  MergeBoxPayload,
  MergeGate,
  MergeStartAction,
} from "@purr/api-types";

export interface PinInput {
  action: MergeStartAction;
  headOid: string;
  effectiveTarget: string;
  queuePresent: boolean;
  mergeSet: [number, string][];
  gate: MergeGate;
  blockedKind: MergeBlockedReason["kind"] | null;
}

export const mergeActionPin = (input: PinInput): string =>
  createHash("sha256")
    .update(
      JSON.stringify([
        input.action,
        input.headOid,
        input.effectiveTarget,
        input.queuePresent,
        input.mergeSet,
        input.gate,
        input.blockedKind,
      ]),
    )
    .digest("hex");

export const pinInputFor = (
  action: MergeStartAction,
  box: Pick<MergeBoxPayload, "headRefOid" | "queueTarget" | "stack" | "gate" | "blocked">,
  effectiveTarget: string,
): PinInput => ({
  action,
  headOid: box.headRefOid,
  effectiveTarget,
  queuePresent: box.queueTarget,
  mergeSet: (box.stack?.mergeSet ?? []).map((layer) => [layer.number, layer.headOid]),
  gate: box.gate,
  blockedKind: box.blocked?.kind ?? null,
});
