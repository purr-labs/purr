// web/src/lib/mergeOperations.ts — the one place a merge operation is settled on
// the client (§4.5 of the async-merge spec), for every op the client sees: the
// HTTP response, the `merge-operation` SSE event and the merge box read alike.

import type { MergeOperationView, PrRefPayload } from "@purr/api-types";

import { send } from "../api.ts";
import { checksKey, mergeBoxKey, mergeOperationsKey, reviewKey } from "../queries.ts";
import { queryClient } from "../queryClient.ts";
import { toast } from "../store.ts";
import { mergeFailed, mergeQueueNotice, mergedToast } from "./mergeCopy.ts";

/** What settling an operation does, injectable for tests. */
export interface SettleDeps {
  /** Checks, timeline, dashboard and box for the op's PR. */
  invalidate: (prKey: string) => void;
  /** The box only (pending revisions). */
  invalidateBox: (prKey: string) => void;
  toast: (op: MergeOperationView) => void;
  ack: (op: MergeOperationView) => Promise<void>;
}

/** `owner/repo#n` back into the client's PR ref. */
const refOf = (prKey: string): PrRefPayload | null => {
  const match = /^([^/]+)\/([^#]+)#(\d+)$/.exec(prKey);
  return match ? { owner: match[1]!, repo: match[2]!, number: Number(match[3]) } : null;
};

/** Dismisses a settled operation at the revision this window saw (async-merge spec §3.6). */
export const acknowledgeMergeOperation = async (op: MergeOperationView): Promise<void> => {
  const ref = refOf(op.prKey);
  if (ref === null) return;
  await send("POST", `/api/pr/${ref.owner}/${ref.repo}/${ref.number}/merge/ack`, {
    opId: op.opId,
    revision: op.revision,
  });
};

const defaultDeps = (): SettleDeps => ({
  invalidate: (prKey) => {
    const ref = refOf(prKey);
    if (ref === null) return;
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(ref) });
    void queryClient.invalidateQueries({ queryKey: mergeOperationsKey(ref) });
    void queryClient.invalidateQueries({ queryKey: checksKey(ref) });
    void queryClient.invalidateQueries({ queryKey: reviewKey(ref) });
    void queryClient.invalidateQueries({ queryKey: ["pr-browse"] });
  },
  invalidateBox: (prKey) => {
    const ref = refOf(prKey);
    if (ref !== null) {
      void queryClient.invalidateQueries({ queryKey: mergeBoxKey(ref) });
      void queryClient.invalidateQueries({ queryKey: mergeOperationsKey(ref) });
    }
  },
  toast: (op) => {
    const ref = refOf(op.prKey);
    if (ref === null) return;
    if (op.state === "merged") {
      toast(
        mergedToast({
          number: ref.number,
          // The op's own target, resolved by the server at submission: an
          // SSE-first settle must not fall back to a stale layer base (§3.1).
          baseRefName: op.target,
          mergeCommitOid: op.result?.mergeCommitOid ?? null,
        }),
      );
    } else if (op.state === "enqueued") {
      toast(mergeQueueNotice(op.target));
    } else if (op.state === "failed") {
      toast(mergeFailed(op.result?.message ?? "GitHub did not say why", op.result?.code));
    }
  },
  ack: acknowledgeMergeOperation,
});

const submitted = new Set<string>();
const lastRevision = new Map<string, string>();
const toasted = new Set<string>();
const ackInFlight = new Map<string, string>(); // opId → revision being acknowledged
const ackSentFor = new Map<string, string>(); // opId → last revision the server accepted an ack for
const newerWhileAcking = new Map<string, MergeOperationView>();
const DEFINITIVE = new Set(["merged", "enqueued", "failed"]);
const SETTLES = new Set(["merged", "enqueued", "failed", "outcome_unknown"]);

export const newClientToken = (): string => crypto.randomUUID();
export const rememberSubmitted = (token: string): void => {
  submitted.add(token);
};

export const settleMergeOperation = (
  op: MergeOperationView,
  deps: SettleDeps = defaultDeps(),
): void => {
  if (!SETTLES.has(op.state)) {
    deps.invalidateBox(op.prKey);
    return;
  }
  if (lastRevision.get(op.opId) !== op.revision) {
    lastRevision.set(op.opId, op.revision);
    deps.invalidate(op.prKey);
  }
  if (
    DEFINITIVE.has(op.state) &&
    op.origin === "ours" &&
    submitted.has(op.clientToken) &&
    !toasted.has(op.opId)
  ) {
    toasted.add(op.opId);
    deps.toast(op);
  }
  // Confirmation is the server's own `acked` flag, never an HTTP success: a stale
  // revision's ack succeeds as a no-op, so a newer revision that arrived while it
  // was in flight is acknowledged next.
  if ((op.state === "merged" || op.state === "enqueued") && !op.acked) requestAck(op, deps);
};

const requestAck = (op: MergeOperationView, deps: SettleDeps): void => {
  const inFlight = ackInFlight.get(op.opId);
  if (inFlight !== undefined) {
    if (inFlight !== op.revision) newerWhileAcking.set(op.opId, op);
    return;
  }
  if (ackSentFor.get(op.opId) === op.revision) return;
  ackInFlight.set(op.opId, op.revision);
  deps
    .ack(op)
    .then(
      () => {
        ackSentFor.set(op.opId, op.revision);
      },
      () => {},
    )
    .finally(() => {
      ackInFlight.delete(op.opId);
      const next = newerWhileAcking.get(op.opId);
      newerWhileAcking.delete(op.opId);
      if (next !== undefined && next.revision !== op.revision) requestAck(next, deps);
    });
};

export const resetMergeOperationsForTests = (): void => {
  for (const set of [submitted, toasted]) set.clear();
  for (const map of [lastRevision, ackInFlight, ackSentFor, newerWhileAcking]) map.clear();
};
