// web/src/lib/mergeOperations.ts — the one place a merge operation is settled on
// the client (§4.5 of the async-merge spec), for every op the client sees: the
// HTTP response, the `merge-operation` SSE event and the merge box read alike.

import { prApiPath, type MergeOperationView } from "@purr/api-types";

import { send } from "../api.ts";

import { browsePrefix, checksKey, mergeBoxKey, mergeOperationsKey, reviewKey } from "../queries.ts";
import { toast } from "../store.ts";
import { queryClient } from "../queryClient.ts";
import { mergeFailed, mergeQueueNotice, mergedToast } from "./mergeCopy.ts";

/** What settling an operation does, injectable for tests. */
export interface SettleDeps {
  /** Checks, timeline, dashboard and box for the op's PR (its locator). */
  invalidate: (locator: string) => void;
  /** The box only (pending revisions). */
  invalidateBox: (locator: string) => void;
  /** The merge records only, which purr reads from its own disk. */
  invalidateOperations: (locator: string) => void;
  toast: (op: MergeOperationView) => void;
  ack: (op: MergeOperationView) => Promise<void>;
}

/** Dismisses a settled operation at the revision this window saw (async-merge spec §3.6). */
export const acknowledgeMergeOperation = async (op: MergeOperationView): Promise<void> => {
  await send("POST", `${prApiPath(op)}/merge/ack`, {
    opId: op.opId,
    revision: op.revision,
  });
};

const defaultDeps = (): SettleDeps => ({
  invalidate: (ref) => {
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(ref) });
    void queryClient.invalidateQueries({ queryKey: mergeOperationsKey(ref) });
    void queryClient.invalidateQueries({ queryKey: checksKey(ref) });
    void queryClient.invalidateQueries({ queryKey: reviewKey(ref) });
    void queryClient.invalidateQueries({ queryKey: browsePrefix() });
  },
  invalidateBox: (ref) => {
    void queryClient.invalidateQueries({ queryKey: mergeBoxKey(ref) });
    void queryClient.invalidateQueries({ queryKey: mergeOperationsKey(ref) });
  },
  invalidateOperations: (ref) => {
    void queryClient.invalidateQueries({ queryKey: mergeOperationsKey(ref) });
  },
  toast: (op) => {
    if (op.state === "merged") {
      toast(
        mergedToast({
          number: op.number,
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

/**
 * What this window keeps of an operation is kept per PR: one record that names no server is shown
 * on the PR of each server it may be of, and each has to hear of it.
 */
const noticeOf = (op: MergeOperationView): string => JSON.stringify([op.locator, op.opId]);

interface MergeBookkeeping {
  submitted: Set<string>;
  // The rest by `noticeOf`.
  lastRevision: Map<string, string>;
  toasted: Set<string>;
  ackInFlight: Map<string, string>; // the revision being acknowledged
  ackSentFor: Map<string, string>; // the last revision the server accepted an ack for
  newerWhileAcking: Map<string, MergeOperationView>;
}

const b: MergeBookkeeping = {
  submitted: new Set(),
  lastRevision: new Map(),
  toasted: new Set(),
  ackInFlight: new Map(),
  ackSentFor: new Map(),
  newerWhileAcking: new Map(),
};

const DEFINITIVE = new Set(["merged", "enqueued", "failed"]);
const SETTLES = new Set(["merged", "enqueued", "failed", "outcome_unknown"]);

export const newClientToken = (): string => crypto.randomUUID();
export const rememberSubmitted = (token: string): void => {
  b.submitted.add(token);
};

const isSettleDeps = (opt: unknown): opt is SettleDeps =>
  typeof opt === "object" && opt !== null && "invalidate" in opt;

export const settleMergeOperation = (
  op: MergeOperationView,
  depsOrOptions?: SettleDeps | { deps?: SettleDeps },
): void => {
  const deps = isSettleDeps(depsOrOptions) ? depsOrOptions : (depsOrOptions?.deps ?? defaultDeps());

  if (op.serverUnknown) {
    // It says nothing about this PR, so nothing is asked of the PR's server because it is
    // there. A change to one already seen is its dismissal: the box may offer a merge again.
    const seen = b.lastRevision.get(noticeOf(op));
    if (seen === op.revision) return;
    b.lastRevision.set(noticeOf(op), op.revision);
    if (seen === undefined) deps.invalidateOperations(op.locator);
    else deps.invalidateBox(op.locator);
    return;
  }
  if (!SETTLES.has(op.state)) {
    deps.invalidateBox(op.locator);
    return;
  }
  if (b.lastRevision.get(noticeOf(op)) !== op.revision) {
    b.lastRevision.set(noticeOf(op), op.revision);
    deps.invalidate(op.locator);
  }
  if (
    DEFINITIVE.has(op.state) &&
    op.origin === "ours" &&
    b.submitted.has(op.clientToken) &&
    !b.toasted.has(noticeOf(op))
  ) {
    b.toasted.add(noticeOf(op));
    deps.toast(op);
  }
  // Confirmation is the server's own `acked` flag, never an HTTP success: a stale
  // revision's ack succeeds as a no-op, so a newer revision that arrived while it
  // was in flight is acknowledged next.
  if ((op.state === "merged" || op.state === "enqueued") && !op.acked) requestAck(op, deps);
};

const requestAck = (op: MergeOperationView, deps: SettleDeps): void => {
  const inFlight = b.ackInFlight.get(noticeOf(op));
  if (inFlight !== undefined) {
    if (inFlight !== op.revision) b.newerWhileAcking.set(noticeOf(op), op);
    return;
  }
  if (b.ackSentFor.get(noticeOf(op)) === op.revision) return;
  b.ackInFlight.set(noticeOf(op), op.revision);
  deps
    .ack(op)
    .then(
      () => {
        b.ackSentFor.set(noticeOf(op), op.revision);
      },
      () => {},
    )
    .finally(() => {
      b.ackInFlight.delete(noticeOf(op));
      const next = b.newerWhileAcking.get(noticeOf(op));
      b.newerWhileAcking.delete(noticeOf(op));
      if (next !== undefined && next.revision !== op.revision) requestAck(next, deps);
    });
};

export const resetMergeOperationsForTests = (): void => {
  b.submitted.clear();
  b.toasted.clear();
  b.lastRevision.clear();
  b.ackInFlight.clear();
  b.ackSentFor.clear();
  b.newerWhileAcking.clear();
};
